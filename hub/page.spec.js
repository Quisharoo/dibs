import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inviteScriptHash } from './admin.js';
import { approvedPage, stoppedPage } from './approval-page.js';
import { cliReadTools, cliTools } from './cli.js';
import { assertInlineAllowed } from './csp-fixture.js';
import { enrollment, listenPrivate } from './enroll.js';
import { LOOPBACK, createGatewayApp, createGatewayServer } from './http.js';
import { styleHash } from './page.js';
import { passkeyScriptHash } from './passkey.js';

/** @import { TestContext } from 'node:test' */

const host = 'hub.example.test';
const origin = 'https://' + host + ':10000';
const authority = host + ':10000';
const key = 'example-owner-key-'.padEnd(64, '0');
const style = `default-src 'none'; style-src 'sha256-${styleHash}'; `;
const CSP = {
  plain: style + `frame-ancestors 'none'; form-action 'self'`,
  invite:
    style +
    `script-src 'sha256-${inviteScriptHash}'; frame-ancestors 'none'; form-action 'self'`,
  passkey:
    style +
    `script-src 'sha256-${passkeyScriptHash}'; connect-src 'self'; frame-ancestors 'none'; form-action 'self'`
};

/**
 * @typedef {{status:number|undefined,headers:import('node:http').IncomingHttpHeaders,body:string}} Reply
 * @param {import('node:http').RequestOptions} target
 * @param {string} path
 * @param {{method?:string,headers?:Record<string,string>,body?:string}} [options]
 * @returns {Promise<Reply>}
 */
function call(target, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    request({ ...target, path, method, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (chunk) => (text += chunk));
      res.on('end', () =>
        resolve({ status: res.statusCode, headers: res.headers, body: text })
      );
    })
      .on('error', reject)
      .end(body);
  });
}

/**
 * @param {TestContext} t
 * @param {import('express').Express} app
 */
async function listen(t, app) {
  const server = createGatewayServer(app).listen(0, LOOPBACK);
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object');
  return { host: LOOPBACK, port: address.port };
}

/**
 * An owner-key hub with a signed-in session and one pending machine.
 *
 * @param {TestContext} t
 */
async function ownerKeyHub(t) {
  const directory = await mkdtemp(join(tmpdir(), 'page-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(
    join(directory, 'cli.json'),
    JSON.stringify({ desk: { sha256: 'b'.repeat(64), tools: ['context'] } })
  );
  const privateApp = createGatewayApp();
  privateApp.locals.coreVersion = '1.4.0';
  const enroll = enrollment(privateApp, directory, 'workspace', {
    host,
    approval: 'owner-key',
    owner_key_sha256: createHash('sha256').update(key).digest('hex')
  });
  const gateway = await listen(t, enroll);
  const owner = await listen(t, privateApp);
  const digest = randomBytes(32).toString('hex');
  const queued = await call(gateway, '/enroll', {
    method: 'POST',
    headers: { 'X-Beads-Client': 'laptop-01' },
    body: digest
  });
  const path = new URL(queued.body).pathname;
  const signIn = await call(owner, '/admin/login', {
    method: 'POST',
    headers: { 'X-Forwarded-Host': authority, Origin: origin },
    body: new URLSearchParams({ key, next: '/admin' }).toString()
  });
  const [cookie] = signIn.headers['set-cookie'] ?? [];
  const session = {
    Cookie: cookie.split(';')[0],
    'X-Forwarded-Host': authority
  };
  return { owner, path, digest, session };
}

/** @param {Reply} reply */
const csp = (reply) => String(reply.headers['content-security-policy']);

test('each owner page sends exactly its policy and runs only hashed code', async (t) => {
  const { owner, path, session } = await ownerKeyHub(t);
  const pages = [
    ['/admin/login', {}, CSP.passkey, 1],
    ['/admin/passkey', session, CSP.passkey, 1],
    ['/admin', session, CSP.invite, 1],
    ['/admin/telegram', session, CSP.plain, 0],
    [path, session, CSP.plain, 0]
  ];
  for (const [page, headers, policy, scripts] of pages) {
    const reply = await call(owner, String(page), {
      headers: { 'X-Forwarded-Host': authority, ...Object(headers) }
    });
    assert.equal(reply.status, 200, String(page));
    assert.match(String(reply.headers['content-type']), /^text\/html/);
    assert.equal(csp(reply), policy, String(page));
    assert.equal(assertInlineAllowed(reply.body, csp(reply)).length, scripts);
    assert.match(reply.body, /<meta name="viewport"/);
  }
});

test('the approve page keeps the fields the approval reads, and deny posts to /admin', async (t) => {
  const { owner, path, digest, session } = await ownerKeyHub(t);
  const id = path.split('/').pop();
  const page = await call(owner, path, { headers: session });
  const form = page.body.slice(
    page.body.indexOf('<form method="post">'),
    page.body.indexOf('</form>')
  );
  const boxes = [
    ...form.matchAll(
      /<input type="checkbox" name="([^"]+)" value="([^"]+)"( checked)?>/g
    )
  ];
  assert.deepEqual(
    boxes.map((m) => m[1]),
    cliTools.map(() => 'work')
  );
  assert.deepEqual(
    boxes.map((m) => m[2]).sort(),
    [...cliTools].sort(),
    'every CLI tool is offered once'
  );
  assert.ok(
    boxes.every((m) => m[3]),
    'machines default to every tool'
  );
  assert.equal((form.match(/<input/g) ?? []).length, cliTools.length);
  assert.match(form, /<button class="go block">Approve<\/button>/);
  assert.match(
    form,
    /<button class="btn block" name="access" value="view">Approve view only<\/button>/
  );
  assert.match(
    form,
    /<button class="textbtn" form="deny" name="action" value="deny">Deny request<\/button>/
  );
  assert.ok(
    page.body.includes(
      `<form id="deny" method="post" action="/admin"><input type="hidden" name="id" value="${id}"></form>`
    )
  );
  // Read and write sections split on the CLI's own GET routes.
  const view = page.body.slice(
    page.body.indexOf('<h2>Can view</h2>'),
    page.body.indexOf('<h2>Can change')
  );
  for (const tool of cliTools)
    assert.equal(
      view.includes(`value="${tool}"`),
      cliReadTools.includes(tool),
      tool
    );
  // The code shows grouped, reads and copies as one string, and keeps the
  // warning to approve only requests the owner started.
  assert.ok(page.body.includes(`<strong>${digest.slice(0, 12)}</strong>`));
  assert.match(page.body, /Approve only if you started this request\./);

  const post = (/** @type {string} */ at, /** @type {string} */ body) =>
    call(owner, at, {
      method: 'POST',
      headers: { ...session, Origin: origin },
      body
    });
  const empty = await post(path, '');
  assert.equal(empty.status, 400);
  assert.match(empty.body, /Select at least one tool\./);
  assert.ok(empty.body.includes(`href="${path}"`));
  assert.equal(csp(empty), CSP.plain);

  const admin = await call(owner, '/admin', { headers: session });
  assert.ok(
    admin.body.includes(
      `<form method="post"><input type="hidden" name="id" value="${id}"><button class="textbtn small" name="action" value="deny">Deny</button></form>`
    )
  );
  for (const field of [
    '<input type="hidden" name="kind" value="cli">',
    '<input type="hidden" name="actor" value="desk">',
    '<input type="checkbox" required name="confirm" value="yes">',
    'name="action" value="revoke"'
  ])
    assert.ok(admin.body.includes(field), field);
  assert.match(admin.body, /name="version" value="[a-f0-9]{64}"/);

  assert.equal((await post('/admin', `id=${id}&action=deny`)).status, 303);
  const ended = await call(owner, path, { headers: session });
  assert.equal(ended.status, 410);
  assert.match(String(ended.headers['content-type']), /^text\/html/);
  assert.match(ended.body, /This link has ended/);
  assert.equal(csp(ended), CSP.plain);
});

test('the approval confirmation is a page with next steps and a way back', async (t) => {
  const read = (/** @type {string} */ tool) => cliReadTools.includes(tool);
  const entry = {
    actor: 'laptop-01',
    kind: 'machine',
    source: '127.0.0.1',
    created: 0,
    digest: 'c'.repeat(64)
  };
  const page = approvedPage({
    entry,
    grants: { work: cliTools },
    read,
    nav: { passkeys: false }
  });
  assert.match(page, /^<!doctype html>/);
  assert.match(page, /<title>Approved laptop-01 · Dibs<\/title>/);
  assert.match(page, /<h1>laptop-01 is approved<\/h1>/);
  assert.ok(
    page.includes(
      `${cliTools.length} tools: ${cliReadTools.length} view, ${cliTools.length - cliReadTools.length} change`
    )
  );
  assert.match(page, /What happens next/);
  assert.match(page, /still waiting, it finishes by itself/);
  assert.match(
    page,
    /--no-wait<\/code>\), run the finish command it printed on laptop-01, or the install again/
  );
  assert.match(
    page,
    /<a class="btn go block" href="\/admin">Back to requests<\/a>/
  );
  assertInlineAllowed(page, CSP.plain);

  const app = approvedPage({
    entry: {
      ...entry,
      kind: 'oauth',
      actor: 'oauth-' + 'd'.repeat(24),
      space: 'work'
    },
    grants: { work: ['list', 'create'] },
    read: (tool) => tool === 'list',
    nav: { passkeys: false }
  });
  assert.match(app, /Go back to the app that asked/);
  assert.match(app, /work · 2 tools: 1 view, 1 change/);
  assert.doesNotMatch(app, /oauth-d/, 'the random app id is not a name');

  assert.match(
    stoppedPage({ heading: 'x<y', text: 'a&b', nav: { passkeys: false } }),
    /<h1>x&lt;y<\/h1><p>a&amp;b<\/p>/
  );

  // Through the gateway, where register.sh can take its lock.
  if (spawnSync('flock', ['--version']).status !== 0) return;
  const { owner, path, session } = await ownerKeyHub(t);
  const done = await call(owner, path, {
    method: 'POST',
    headers: { ...session, Origin: origin },
    body: 'work=context&work=issues.update'
  });
  assert.equal(done.status, 200, done.body);
  assert.match(String(done.headers['content-type']), /^text\/html/);
  assert.match(done.body, /<h1>laptop-01 is approved<\/h1>/);
  assert.match(done.body, /2 tools: 1 view, 1 change/);
  assert.equal(csp(done), CSP.plain);

  // The view-only button drops every change tool, ticked or not.
  const second = await ownerKeyHub(t);
  const viewOnly = await call(second.owner, second.path, {
    method: 'POST',
    headers: { ...second.session, Origin: origin },
    body: 'work=context&work=issues.update&access=view'
  });
  assert.equal(viewOnly.status, 200, viewOnly.body);
  assert.match(viewOnly.body, /1 tool: 1 view, 0 change/);
});

test('Tailscale owner pages carry no passkey link or script', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'page-ts-'));
  const privateApp = createGatewayApp();
  const enroll = enrollment(privateApp, directory, 'workspace', {
    host,
    owner: 'owner'
  });
  const gateway = await listen(t, enroll);
  const socket = await listenPrivate(privateApp, directory);
  await once(socket, 'listening');
  t.after(async () => {
    socket.close();
    await rm(directory, { recursive: true, force: true });
  });
  const queued = await call(gateway, '/enroll', {
    method: 'POST',
    headers: { 'X-Beads-Client': 'laptop-01' },
    body: randomBytes(32).toString('hex')
  });
  const target = { socketPath: join(directory, 'serve.sock') };
  const headers = {
    'X-Forwarded-Host': authority,
    'Tailscale-User-Login': 'owner'
  };
  const admin = await call(target, '/admin', { headers });
  const approve = await call(target, new URL(queued.body).pathname, {
    headers
  });
  assert.equal(csp(admin), CSP.invite);
  assert.equal(csp(approve), CSP.plain);
  for (const page of [admin, approve]) {
    assert.equal(page.status, 200);
    assert.doesNotMatch(page.body, /passkey/i);
    assertInlineAllowed(page.body, csp(page));
  }
  assert.doesNotMatch(approve.body, /<script/);
});
