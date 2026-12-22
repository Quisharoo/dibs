import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { enrollment } from './enroll.js';
import { LOOPBACK, createGatewayApp, createGatewayServer } from './http.js';
import { signIns } from './people.js';
import { approvalSteps } from './public.js';

/** @import { TestContext } from 'node:test' */
/** @import { Express } from 'express' */

const host = 'hub.example.test';
const origin = 'https://' + host + ':10000';
const authority = host + ':10000';
const key = 'example-owner-key-'.padEnd(64, '0');
const digest = createHash('sha256').update(key).digest('hex');
const owner = 'operator@example.test';

/**
 * @param {TestContext} t
 * @param {Express} app
 */
async function start(t, app) {
  const server = createGatewayServer(app).listen(0, LOOPBACK);
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object');
  return address.port;
}

/**
 * @param {number} port
 * @param {string} path
 * @param {{method?: string, headers?: Record<string,string>, body?: string}} [options]
 * @returns {Promise<{status: number|undefined, headers: import('node:http').IncomingHttpHeaders, body: string}>}
 */
function call(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    request({ host: LOOPBACK, port, path, method, headers }, (res) => {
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

/** @param {TestContext} t
 * @param {unknown} [team] */
async function ownerKeyHub(t, team) {
  const directory = await mkdtemp(join(tmpdir(), 'owner-key-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'cli.json'), '{}');
  if (team)
    await writeFile(join(directory, 'people.json'), JSON.stringify(team));
  const clock = { time: 0 };
  const privateApp = createGatewayApp();
  privateApp.locals.coreVersion = '1.4.0';
  const enroll = enrollment(
    privateApp,
    directory,
    'workspace',
    { host, approval: 'owner-key', owner_key_sha256: digest },
    () => clock.time
  );
  const gateway = await start(t, enroll);
  const port = await start(t, privateApp);
  const queued = await fetch('http://' + LOOPBACK + ':' + gateway + '/enroll', {
    method: 'POST',
    headers: { 'X-Beads-Client': 'desk' },
    body: 'a'.repeat(64)
  });
  const link = new URL(await queued.text());
  assert.equal(link.origin, origin);
  /**
   * @param {string} given
   * @param {Record<string,string>} [headers]
   */
  const signIn = (given, headers = {}) =>
    call(port, '/admin/login', {
      method: 'POST',
      headers: {
        'X-Forwarded-Host': authority,
        Origin: origin,
        'Content-Type': 'application/x-www-form-urlencoded',
        ...headers
      },
      body: new URLSearchParams({ key: given, next: link.pathname }).toString()
    });
  return {
    port,
    path: link.pathname,
    signIn,
    clock,
    approval: enroll.approval
  };
}

test('owner-key approval refuses requests without the owner key', async (t) => {
  const { port, path, signIn } = await ownerKeyHub(t);
  const forwarded = { 'X-Forwarded-Host': authority, Origin: origin };

  const anonymous = await call(port, path, { headers: forwarded });
  assert.equal(anonymous.status, 303);
  assert.equal(
    anonymous.headers.location,
    '/admin/login?next=' + encodeURIComponent(path)
  );
  for (const route of [path, '/admin'])
    assert.equal(
      (
        await call(port, route, {
          method: 'POST',
          headers: forwarded,
          body:
            route === '/admin'
              ? 'action=answer&id=hub-g1&pick=accept'
              : 'work=context'
        })
      ).status,
      403,
      'An owner-key hub must refuse a POST to ' + route + ' without a session'
    );

  // The proxy may forward a client's Tailscale header; it must count for nothing.
  const spoofed = await call(port, path, {
    headers: { ...forwarded, 'Tailscale-User-Login': owner }
  });
  assert.equal(
    spoofed.status,
    303,
    'Owner-key approval must ignore Tailscale-User-Login (decision 0007)'
  );

  const forged = await call(port, '/admin', {
    headers: {
      ...forwarded,
      Cookie: '__Host-beads-admin=99999999999999.' + 'A'.repeat(43)
    }
  });
  assert.equal(forged.status, 303, 'A forged session cookie must not sign in');

  const wrong = await signIn('not-the-key');
  assert.equal(wrong.status, 403);
  assert.equal(wrong.headers['set-cookie'], undefined);

  assert.equal(
    (await signIn(key, { Origin: 'https://other.example.test' })).status,
    403,
    'Sign-in must refuse a cross-origin form post'
  );
  assert.equal(
    (await signIn(key, { 'X-Forwarded-Host': 'other.example.test:10000' }))
      .status,
    403
  );
});

test('owner-key approval signs the owner in for a bounded session', async (t) => {
  const { port, path, signIn, clock } = await ownerKeyHub(t);
  const form = await call(port, '/admin/login?next=' + path, {
    headers: { 'X-Forwarded-Host': authority }
  });
  assert.equal(form.status, 200);
  assert.match(form.body, /type="password"/);

  const ok = await signIn(key);
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.location, path);
  const [cookie] = ok.headers['set-cookie'] ?? [];
  assert.match(cookie, /^__Host-beads-admin=/);
  assert.match(cookie, /; Secure; HttpOnly; SameSite=Strict/);
  const session = {
    Cookie: cookie.split(';')[0],
    'X-Forwarded-Host': authority
  };

  const page = await call(port, path, { headers: session });
  assert.equal(page.status, 200);
  assert.match(page.body, /<title>Connect desk · Dibs<\/title>/);
  assert.match(page.body, /<h1>desk<\/h1>/);
  assert.equal((await call(port, '/admin', { headers: session })).status, 200);
  assert.equal(
    (
      await call(port, path, {
        method: 'POST',
        headers: { ...session, Origin: 'https://other.example.test' },
        body: 'work=context'
      })
    ).status,
    403,
    'A signed-in owner still needs a same-origin form post'
  );

  clock.time = 12 * 3600000;
  assert.equal(
    (await call(port, '/admin', { headers: session })).status,
    303,
    'An expired session must sign the owner out'
  );
});

test('owner-key sign-in stops guessing from one address', async (t) => {
  const { signIn } = await ownerKeyHub(t);
  for (let n = 0; n < 5; n++) assert.equal((await signIn('guess')).status, 403);
  const blocked = await signIn(key);
  assert.equal(
    blocked.status,
    429,
    'Five wrong keys in a minute must block even the right key from that address'
  );
  assert.equal(blocked.headers['set-cookie'], undefined);
});

test('enrollment config without a valid owner proof is refused', () => {
  const app = createGatewayApp();
  for (const config of [
    { host, approval: 'owner-key' },
    { host, approval: 'owner-key', owner_key_sha256: 'short' },
    { host, approval: 'password', owner_key_sha256: digest },
    { host }
  ])
    assert.throws(() => enrollment(app, tmpdir(), 'workspace', config));
});

test('Tailscale approval keeps no owner-key sign-in route', async (t) => {
  const app = createGatewayApp();
  enrollment(app, tmpdir(), 'workspace', { host, owner });
  const port = await start(t, app);
  const login = await call(port, '/admin/login', {
    method: 'POST',
    headers: { 'X-Forwarded-Host': authority, Origin: origin },
    body: 'key=' + key
  });
  assert.equal(login.status, 404);
  assert.equal(
    (await call(port, '/admin', { headers: { 'X-Forwarded-Host': authority } }))
      .status,
    403,
    'Tailscale approval must keep refusing /admin off the private socket'
  );
});

const TAILSCALE_LINE =
  'Owner approval and existing private clients: $host:10000 on Tailscale.';

/**
 * Serves the installer and the connector page wording for one enroll.json.
 *
 * @param {TestContext} t
 * @param {unknown} config
 */
async function frontDoor(t, config) {
  const directory = await mkdtemp(join(tmpdir(), 'front-door-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const enroll = enrollment(createGatewayApp(), directory, 'workspace', config);
  const port = await start(t, enroll);
  const portable = (await call(port, '/install/v2')).body;
  const dry = spawnSync('bash', ['-c', portable, 'install', '--dry-run'], {
    env: { ...process.env, HOME: directory, BEADS_HUB_HOST: host },
    encoding: 'utf8'
  });
  assert.equal(dry.status, 0, dry.stderr);
  return {
    installers: [(await call(port, '/install')).body, portable],
    output: dry.stdout + dry.stderr,
    page: approvalSteps(enroll.approval.ownerKey)
  };
}

test('an owner-key hub never tells the user to use Tailscale', async (t) => {
  const { installers, output, page } = await frontDoor(t, {
    host,
    approval: 'owner-key',
    owner_key_sha256: digest
  });
  for (const text of [...installers, output, page.open, page.here])
    assert.doesNotMatch(
      text,
      /Tailscale/,
      'Owner-key hubs name their own front door, not Tailscale (decision 0007)'
    );
  assert.match(
    output,
    new RegExp(
      'Owner approval and existing private clients: ' + host + ':10000\\.'
    )
  );
});

test('a Tailscale hub keeps its Tailscale wording', async (t) => {
  const { installers, output, page } = await frontDoor(t, { host, owner });
  for (const installer of installers)
    assert(installer.includes(TAILSCALE_LINE));
  assert(output.includes(TAILSCALE_LINE.replace('$host', host)));
  assert.deepEqual(page, {
    open: 'Keep this tab open. On the owner’s phone, turn on Tailscale and open the Dibs alert or the private admin bookmark.',
    here: 'If this is the owner’s Tailscale device'
  });
});

test('named sessions require two distinct people approving identical connector tools', async (t) => {
  const other = 'second-example-key';
  const { port, signIn, approval } = await ownerKeyHub(t, {
    owner: { name: 'alex' },
    members: [
      {
        name: 'sam',
        key_sha256: createHash('sha256').update(other).digest('hex')
      }
    ],
    approvals_required: 2
  });
  const digest = 'b'.repeat(64);
  const url = approval.start(LOOPBACK, digest, 'work');
  assert(url);
  const path = new URL(url).pathname;
  /** @param {string} password */
  const session = async (password) => {
    const login = await signIn(password);
    assert.equal(login.status, 303);
    return {
      Cookie: String(login.headers['set-cookie']?.[0]).split(';')[0],
      'X-Forwarded-Host': authority,
      Origin: origin
    };
  };
  const alex = await session(key);
  const sam = await session(other);
  assert.equal(
    (
      await call(port, '/admin', {
        method: 'POST',
        headers: sam,
        body: 'action=release&confirm=yes'
      })
    ).status,
    403
  );
  assert.match(
    (await call(port, '/admin', { headers: sam })).body,
    /Signed in as sam/
  );
  assert.equal(
    (await call(port, '/admin/passkey', { headers: sam })).status,
    403
  );
  assert.equal(
    (
      await call(port, path, {
        headers: { ...sam, Cookie: sam.Cookie.replace('.sam.', '.alex.') }
      })
    ).status,
    303
  );
  /** @param {typeof sam} headers
   * @param {string} [tool] */
  const vote = async (headers, tool = 'list') =>
    (await call(port, path, { headers, method: 'POST', body: 'work=' + tool }))
      .status;
  assert.equal(await vote(sam), 202);
  assert.equal(await vote(await session(other)), 409);
  assert.equal(await vote(alex, 'show'), 409);
  assert.deepEqual(approval.consume(digest), { url });
  assert.match(
    (await call(port, path, { headers: alex })).body,
    /First approval by sam/
  );
  assert.equal(await vote(alex), 200);
  const grant = approval.consume(digest);
  assert(grant && 'actor' in grant);
  assert.match(grant.actor, /^oauth-sam\.alex-/);
  assert.deepEqual(grant.tools, ['work/list']);
});

test('a member can approve their own connector under the default rule', async (t) => {
  const personal = 'personal-example-key';
  const { port, signIn, approval } = await ownerKeyHub(t, {
    owner: { name: 'alex' },
    members: [
      {
        name: 'sam',
        key_sha256: createHash('sha256').update(personal).digest('hex')
      }
    ]
  });
  const url = approval.start(LOOPBACK, 'c'.repeat(64), 'work');
  assert(url);
  const login = await signIn(personal);
  const response = await call(port, new URL(url).pathname, {
    method: 'POST',
    headers: {
      Cookie: String(login.headers['set-cookie']?.[0]).split(';')[0],
      'X-Forwarded-Host': authority,
      Origin: origin
    },
    body: 'work=list'
  });
  assert.equal(response.status, 200);
  const grant = approval.consume('c'.repeat(64));
  assert(grant && 'actor' in grant);
  assert.match(grant.actor, /^oauth-sam-/);
});

test('two people cannot share a sign-in', () => {
  const team = {
    approvals_required: /** @type {const} */ (1),
    owner: { name: 'alex' },
    members: [{ name: 'sam', tailscale: 'sam@example.test' }]
  };
  assert.equal(
    signIns(team, { owner: 'alex@example.test' }).get('sam@example.test'),
    'sam'
  );
  assert.throws(() => signIns(team, { owner: 'sam@example.test' }), /distinct/);
});
