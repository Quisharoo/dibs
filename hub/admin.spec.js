import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { agentInvite, inviteScript, inviteScriptHash } from './admin.js';
import { enrollment, listenPrivate } from './enroll.js';
import { LOOPBACK, createGatewayApp, createGatewayServer } from './http.js';

test('owner can deny pending requests and revoke only the reviewed registry version', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'admin-'));
  const file = join(dir, 'cli.json');
  const hash = randomBytes(32).toString('hex');
  const grant = JSON.stringify({ desk: { sha256: hash, tools: ['context'] } });
  await writeFile(file, grant);
  const privateApp = createGatewayApp();
  const host = 'hub.example.test';
  const origin = 'https://' + host + ':10000';
  const app = enrollment(privateApp, dir, 'fixture', { host, owner: 'owner' });
  const server = createGatewayServer(app).listen(0, LOOPBACK);
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  const base = 'http://' + LOOPBACK + ':' + addr.port;
  const socket = await listenPrivate(privateApp, dir);
  await once(socket, 'listening');
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    socket.close();
    await rm(dir, { recursive: true, force: true });
  });
  function visit(body = '', owner = 'owner', from = origin) {
    return new Promise((resolve, reject) => {
      request(
        {
          socketPath: join(dir, 'serve.sock'),
          path: '/admin',
          method: body ? 'POST' : 'GET',
          headers: {
            'X-Forwarded-Host': host + ':10000',
            'Tailscale-User-Login': owner,
            Origin: from
          }
        },
        (res) => {
          let content = '';
          res.on('data', (chunk) => {
            content += chunk;
          });
          res.on('end', () => resolve({ status: res.statusCode, content }));
        }
      )
        .on('error', reject)
        .end(body);
    });
  }
  assert.equal((await fetch(base + '/admin')).status, 404);
  assert.equal((await visit('', 'stranger')).status, 403);
  assert.equal((await visit('action=deny', 'owner', 'null')).status, 403);
  const digest = randomBytes(32).toString('hex');
  const link = await (
    await fetch(base + '/enroll', { method: 'POST', body: digest })
  ).text();
  const id = new URL(link).pathname.split('/').pop();
  const page = await visit();
  assert.equal(page.status, 200);
  assert(page.content.includes(digest.slice(0, 12)));
  assert(page.content.includes('desk'));
  assert(!page.content.includes(hash));
  assert(!page.content.includes(digest));
  assert.equal((await visit('action=deny&id=' + id)).status, 303);
  assert.equal((await visit('action=deny&id=' + id)).status, 410);
  const version = /name="version" value="([a-f0-9]+)"/.exec(page.content)?.[1];
  assert(version);
  const body = 'action=revoke&actor=desk&kind=cli&version=' + version;
  assert.equal((await visit(body)).status, 400);
  await writeFile(file, grant + '\n');
  assert.equal((await visit(body + '&confirm=yes')).status, 409);
  if (spawnSync('flock', ['--version']).status === 0) {
    await writeFile(file, grant);
    assert.equal((await visit(body + '&confirm=yes')).status, 303);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {});
  }
});

test('the owner page copies an agent invite that grants nothing by itself', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'invite-'));
  const registered = randomBytes(32).toString('hex');
  await writeFile(
    join(dir, 'cli.json'),
    JSON.stringify({ desk: { sha256: registered, tools: ['context'] } })
  );
  const privateApp = createGatewayApp();
  privateApp.locals.coreVersion = '1.4.0';
  const host = 'hub.owner.test';
  const owner = 'operator@example.test';
  const origin = 'https://' + host + ':10000';
  const app = enrollment(privateApp, dir, 'fixture', { host, owner });
  const server = createGatewayServer(app).listen(0, LOOPBACK);
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  const gateway = 'http://' + LOOPBACK + ':' + addr.port;
  const socket = await listenPrivate(privateApp, dir);
  await once(socket, 'listening');
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    socket.close();
    await rm(dir, { recursive: true, force: true });
  });
  /**
   * The owner's signed-in Tailscale browser, through Serve.
   *
   * @param {string} path
   * @param {string} [body]
   * @param {string} [login]
   * @returns {Promise<{status:number|undefined,csp:string,content:string}>}
   */
  function visit(path, body = '', login = owner) {
    return new Promise((resolve, reject) => {
      request(
        {
          socketPath: join(dir, 'serve.sock'),
          path,
          method: body ? 'POST' : 'GET',
          headers: {
            'X-Forwarded-Host': host + ':10000',
            'Tailscale-User-Login': login,
            Origin: origin
          }
        },
        (res) => {
          let content = '';
          res.on('data', (chunk) => {
            content += chunk;
          });
          res.on('end', () =>
            resolve({
              status: res.statusCode,
              csp: String(res.headers['content-security-policy']),
              content
            })
          );
        }
      )
        .on('error', reject)
        .end(body);
    });
  }
  const page = await visit('/admin');
  assert.equal(page.status, 200);
  assert.match(
    page.content,
    /<button id="invite-copy" type="button">Copy invite for an agent<\/button>/
  );
  // The copy script runs only because the page's CSP names its hash.
  assert.ok(page.content.includes('<script>' + inviteScript + '</script>'));
  assert.equal(
    createHash('sha256').update(inviteScript).digest('base64'),
    inviteScriptHash
  );
  assert.ok(page.csp.includes(`script-src 'sha256-${inviteScriptHash}';`));
  assert.ok(!page.csp.includes('connect-src'));
  const shown = /<p class="ask" id="invite">([^<]*)<\/p>/.exec(
    page.content
  )?.[1];
  assert(shown);
  const invite = shown
    .replaceAll('&quot;', '"')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
  assert.equal(invite, agentInvite(host));
  assert.ok(invite.includes('https://hub.owner.test/join'));
  assert.ok(invite.includes('`dibs ready --limit 1`'));
  assert.match(invite, /approve/);
  // No secret material: no key, digest, token, approval link or owner login.
  assert.doesNotMatch(invite, /[a-f0-9]{12,}/i);
  assert.doesNotMatch(
    invite,
    /token=|Bearer|BEADS_CLOUD_TOKEN|:10000|approve\//
  );
  assert.ok(!invite.includes(owner) && !invite.includes(registered));
  assert.ok(!page.content.includes(registered));

  assert.ok(!page.content.includes('id="connector"'));
  app.admin.attach({ list: () => [], revoke: () => false });
  const connected = await visit('/admin');
  assert.ok(
    connected.content.includes('id="connector">https://hub.owner.test/mcp</p>')
  );
  assert.ok(
    connected.content.indexOf('Connect a workspace') <
      connected.content.indexOf('Invite an agent')
  );
  assert.equal((await visit('/admin', '', 'stranger')).status, 403);

  // Following the invite from a clean machine: the link serves the guide for
  // this hub, the first install only queues a request, and the new key has
  // no access until the owner approves it on their own device.
  const link = new URL(/https:\/\/\S+\/join/.exec(invite)?.[0] ?? '');
  assert.equal(link.host, host);
  const guide = await (await fetch(gateway + link.pathname)).text();
  assert.ok(guide.includes('export BEADS_HUB_HOST=' + host));
  assert.ok(guide.includes('install --no-wait'));
  const key = randomBytes(32).toString('hex');
  const digest = createHash('sha256').update(key).digest('hex');
  const queued = await fetch(gateway + '/enroll', {
    method: 'POST',
    headers: { 'X-Beads-Kind': 'machine', 'X-Beads-Client': 'web-agent' },
    body: digest
  });
  assert.equal(queued.status, 200);
  const approval = new URL(await queued.text());
  assert.equal(approval.origin, origin);
  const headers = { Authorization: 'Bearer ' + key };
  assert.equal((await fetch(gateway + '/identity', { headers })).status, 401);
  const waiting = await fetch(gateway + '/enroll/status', {
    method: 'POST',
    body: digest
  });
  assert.equal(waiting.status, 202);
  assert.equal((await visit(approval.pathname, '', 'stranger')).status, 403);
  const consent = await visit(approval.pathname);
  assert.equal(consent.status, 200);
  assert.ok(consent.content.includes(digest.slice(0, 12)));
  // Pages other than /admin still run no script.
  assert.ok(!consent.csp.includes('script-src'));
  if (spawnSync('flock', ['--version']).status === 0) {
    const approved = await visit(approval.pathname, 'work=context');
    assert.equal(approved.status, 200, approved.content);
    assert.equal((await fetch(gateway + '/identity', { headers })).status, 200);
  }
});

test('the invite names a private CA without carrying it', () => {
  const invite = agentInvite('hub.owner.lan', true);
  assert.ok(invite.includes('https://hub.owner.lan/join'));
  assert.match(invite, /curl --cacert <CA file>/);
  assert.ok(!invite.includes('BEGIN CERTIFICATE'));
  assert.doesNotMatch(invite, /[a-f0-9]{12,}/i);
  assert.ok(!agentInvite('hub.owner.lan').includes('cacert'));
});
