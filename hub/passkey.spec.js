import assert from 'node:assert/strict';
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign
} from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inviteScriptHash } from './admin.js';
import { enrollment, listenPrivate } from './enroll.js';
import { LOOPBACK, createGatewayApp, createGatewayServer } from './http.js';
import { decodeCbor } from './passkey.js';

/** @import { TestContext } from 'node:test' */
/** @import { Express } from 'express' */
/** @import { KeyObject } from 'node:crypto' */

const host = 'hub.example.test';
const origin = 'https://' + host + ':10000';
const authority = host + ':10000';
const key = 'example-owner-key-'.padEnd(64, '0');
const digest = createHash('sha256').update(key).digest('hex');
const owner = 'operator@example.test';

/**
 * Minimal CBOR encoder for the software authenticator.
 *
 * @param {unknown} value
 * @returns {Buffer}
 */
function cbor(value) {
  /**
   * @param {number} major
   * @param {number} n
   */
  const head = (major, n) => {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 256) return Buffer.from([(major << 5) | 24, n]);
    const b = Buffer.alloc(3);
    b[0] = (major << 5) | 25;
    b.writeUInt16BE(n, 1);
    return b;
  };
  if (typeof value === 'number')
    return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (Buffer.isBuffer(value))
    return Buffer.concat([head(2, value.length), value]);
  if (typeof value === 'string') {
    const bytes = Buffer.from(value);
    return Buffer.concat([head(3, bytes.length), bytes]);
  }
  if (value instanceof Map)
    return Buffer.concat([
      head(5, value.size),
      ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)])
    ]);
  throw new Error('unsupported');
}

/**
 * A software passkey: P-256 (or Ed25519) key pair, id and counter.
 *
 * @param {'ec'|'ed25519'} [type]
 */
function authenticator(type = 'ec') {
  const pair =
    type === 'ec'
      ? generateKeyPairSync('ec', { namedCurve: 'P-256' })
      : generateKeyPairSync('ed25519');
  const jwk = pair.publicKey.export({ format: 'jwk' });
  const x = Buffer.from(/** @type {string} */ (jwk.x), 'base64url');
  const cose =
    type === 'ec'
      ? new Map(
          /** @type {[number, unknown][]} */ ([
            [1, 2],
            [3, -7],
            [-1, 1],
            [-2, x],
            [-3, Buffer.from(/** @type {string} */ (jwk.y), 'base64url')]
          ])
        )
      : new Map(
          /** @type {[number, unknown][]} */ ([
            [1, 1],
            [3, -8],
            [-1, 6],
            [-2, x]
          ])
        );
  return {
    id: randomBytes(32),
    type,
    privateKey: pair.privateKey,
    cose: cbor(cose)
  };
}

/**
 * @param {{rpId?: string, flags?: number, counter?: number}} options
 */
function authData({ rpId = host, flags = 0x01, counter = 0 }) {
  const count = Buffer.alloc(4);
  count.writeUInt32BE(counter);
  return Buffer.concat([
    createHash('sha256').update(rpId).digest(),
    Buffer.from([flags]),
    count
  ]);
}

/**
 * @param {{type: string, challenge: string, origin?: string}} data
 */
function clientData({ type, challenge, origin: from = origin }) {
  return Buffer.from(JSON.stringify({ type, challenge, origin: from }));
}

/**
 * @param {ReturnType<typeof authenticator>} passkey
 * @param {string} challenge
 */
function attest(passkey, challenge) {
  const length = Buffer.alloc(2);
  length.writeUInt16BE(passkey.id.length);
  const data = Buffer.concat([
    authData({ flags: 0x41 }),
    Buffer.alloc(16),
    length,
    passkey.id,
    passkey.cose
  ]);
  return {
    id: passkey.id.toString('base64url'),
    clientDataJSON: clientData({
      type: 'webauthn.create',
      challenge
    }).toString('base64url'),
    attestationObject: cbor(
      new Map(
        /** @type {[string, unknown][]} */ ([
          ['fmt', 'none'],
          ['attStmt', new Map()],
          ['authData', data]
        ])
      )
    ).toString('base64url')
  };
}

/**
 * @param {ReturnType<typeof authenticator>} passkey
 * @param {string} challenge
 * @param {{rpId?: string, flags?: number, counter?: number, origin?: string, type?: string, signer?: KeyObject, id?: Buffer}} [options]
 */
function assertWith(passkey, challenge, options = {}) {
  const data = authData(options);
  const client = clientData({
    type: options.type ?? 'webauthn.get',
    challenge,
    origin: options.origin
  });
  const signed = Buffer.concat([
    data,
    createHash('sha256').update(client).digest()
  ]);
  const signer = options.signer ?? passkey.privateKey;
  const signature =
    passkey.type === 'ec'
      ? sign('sha256', signed, { key: signer, dsaEncoding: 'der' })
      : sign(null, signed, signer);
  return {
    id: (options.id ?? passkey.id).toString('base64url'),
    clientDataJSON: client.toString('base64url'),
    authenticatorData: data.toString('base64url'),
    signature: signature.toString('base64url'),
    next: '/admin'
  };
}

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
 * @param {{port?: number, socketPath?: string}} target
 * @param {string} path
 * @param {{method?: string, headers?: Record<string,string>, body?: string}} [options]
 * @returns {Promise<{status: number|undefined, headers: import('node:http').IncomingHttpHeaders, body: string}>}
 */
function call(target, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    request({ host: LOOPBACK, ...target, path, method, headers }, (res) => {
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

/** @param {TestContext} t */
async function hub(t) {
  const directory = await mkdtemp(join(tmpdir(), 'passkey-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'cli.json'), '{}');
  const clock = { time: 1000 };
  const privateApp = createGatewayApp();
  privateApp.locals.coreVersion = '1.4.0';
  enrollment(
    privateApp,
    directory,
    'workspace',
    { host, approval: 'owner-key', owner_key_sha256: digest },
    () => clock.time
  );
  const port = await start(t, privateApp);
  const base = { 'X-Forwarded-Host': authority, Origin: origin };
  /**
   * @param {string} path
   * @param {unknown} body
   * @param {Record<string,string>} [headers]
   */
  const post = (path, body, headers = {}) =>
    call({ port }, path, {
      method: 'POST',
      headers: { ...base, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body)
    });
  const keyLogin = await call({ port }, '/admin/login', {
    method: 'POST',
    headers: { ...base, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'key=' + key
  });
  const keySession = {
    Cookie: (keyLogin.headers['set-cookie'] ?? [''])[0].split(';')[0]
  };
  assert.equal(keyLogin.status, 303, 'Owner-key login must still work');
  /** @param {ReturnType<typeof authenticator>} passkey */
  async function register(passkey) {
    const options = await post('/admin/passkey/challenge', {}, keySession);
    assert.equal(options.status, 200, options.body);
    const { challenge, rp } = JSON.parse(options.body);
    assert.deepEqual(rp, { id: host, name: 'Dibs' });
    return post(
      '/admin/passkey/register',
      attest(passkey, challenge),
      keySession
    );
  }
  async function loginChallenge() {
    const reply = await post('/admin/login/challenge', {});
    assert.equal(reply.status, 200);
    const options = JSON.parse(reply.body);
    assert.equal(options.rpId, host);
    return /** @type {string} */ (options.challenge);
  }
  /**
   * Posts an assertion that must be refused, then waits out the per-address
   * limit so later cases are not blocked by it.
   *
   * @param {unknown} body
   * @param {string} message
   * @param {RegExp} reason - Proves the intended check refused it.
   */
  async function refused(body, message, reason) {
    const reply = await post('/admin/login/passkey', body);
    assert.equal(reply.status, 403, message + ': ' + reply.body);
    assert.match(reply.body, reason, message);
    assert.equal(reply.headers['set-cookie'], undefined, message);
    clock.time += 61000;
  }
  return {
    port,
    directory,
    clock,
    base,
    post,
    keySession,
    register,
    loginChallenge,
    refused
  };
}

test('a registered passkey signs the owner in', async (t) => {
  const { port, directory, base, post, register, loginChallenge } =
    await hub(t);
  const passkey = authenticator();
  const added = await register(passkey);
  assert.equal(added.status, 200, added.body);

  const file = join(directory, 'passkeys.json');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const stored = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(stored.credentials.length, 1);
  assert.equal(stored.credentials[0].id, passkey.id.toString('base64url'));

  const login = await call({ port }, '/admin/login', { headers: base });
  assert.match(login.body, /Sign in with a passkey/);
  assert.match(
    String(login.headers['content-security-policy']),
    /script-src 'sha256-[A-Za-z0-9+/=]+'; connect-src 'self'/
  );

  const ok = await post(
    '/admin/login/passkey',
    assertWith(passkey, await loginChallenge(), { counter: 1 })
  );
  assert.equal(ok.status, 200, ok.body);
  assert.deepEqual(JSON.parse(ok.body), { next: '/admin' });
  const [cookie] = ok.headers['set-cookie'] ?? [];
  assert.match(cookie, /^__Host-beads-admin=[0-9]+\.passkey\./);
  assert.match(cookie, /; Secure; HttpOnly; SameSite=Strict/);
  const session = { Cookie: cookie.split(';')[0], ...base };
  const admin = await call({ port }, '/admin', { headers: session });
  assert.equal(admin.status, 200);
  assert.match(admin.body, /href="\/admin\/passkey"/);

  // A passkey session cannot add or remove passkeys.
  const options = await post('/admin/passkey/challenge', {}, session);
  assert.equal(
    options.status,
    403,
    'Only an owner-key session may register passkeys'
  );
  assert.equal(
    (await post('/admin/passkey/challenge', {})).status,
    403,
    'Registration needs a session'
  );

  const ed = authenticator('ed25519');
  assert.equal((await register(ed)).status, 200);
  assert.equal(
    (await post('/admin/login/passkey', assertWith(ed, await loginChallenge())))
      .status,
    200,
    'Ed25519 passkeys sign in too'
  );
});

test('sign out all devices invalidates both kinds of owner session', async (t) => {
  const { port, base, post, keySession, register, loginChallenge } =
    await hub(t);
  const passkey = authenticator();
  assert.equal((await register(passkey)).status, 200);
  /** @param {number} counter */
  async function login(counter) {
    const reply = await post(
      '/admin/login/passkey',
      assertWith(passkey, await loginChallenge(), { counter })
    );
    assert.equal(reply.status, 200);
    return { Cookie: (reply.headers['set-cookie'] ?? [''])[0].split(';')[0] };
  }
  const session = await login(1);
  /** @param {Record<string,string>} headers */
  const admin = (headers) =>
    call({ port }, '/admin', { headers: { ...base, ...headers } });
  /** @param {Record<string,string>} headers */
  const logout = (headers) =>
    call({ port }, '/admin', {
      method: 'POST',
      headers: {
        ...base,
        'Content-Type': 'application/x-www-form-urlencoded',
        ...headers
      },
      body: 'action=sign-out-all'
    });
  assert.equal((await logout({})).status, 403);
  assert.equal(
    (await logout({ ...session, Origin: 'https://other.invalid' })).status,
    403
  );
  assert.match((await admin(session)).body, /Sign out all devices/);
  assert.equal((await admin(keySession)).status, 200);
  const reply = await logout(session);
  assert.equal(reply.status, 303);
  assert.equal(reply.headers.location, '/admin/login');
  assert.match((reply.headers['set-cookie'] ?? [''])[0], /Max-Age=0/);
  for (const old of [keySession, session]) {
    assert.equal((await admin(old)).status, 303);
    assert.equal((await logout(old)).status, 403);
  }
  assert.equal((await admin(await login(2))).status, 200);
});

test('passkey sign-in refuses bad assertions', async (t) => {
  const { clock, post, register, loginChallenge, refused } = await hub(t);
  const passkey = authenticator();
  assert.equal((await register(passkey)).status, 200);

  await refused(
    assertWith(passkey, await loginChallenge(), {
      counter: 1,
      signer: authenticator().privateKey
    }),
    'Wrong key',
    /signature/
  );

  const reused = assertWith(passkey, await loginChallenge(), { counter: 1 });
  assert.equal((await post('/admin/login/passkey', reused)).status, 200);
  await refused(
    reused,
    'Replayed challenge',
    /Challenge expired or already used/
  );

  const late = await loginChallenge();
  clock.time += 120001;
  await refused(
    assertWith(passkey, late, { counter: 10 }),
    'Expired challenge',
    /Challenge expired or already used/
  );

  await refused(
    assertWith(passkey, await loginChallenge(), {
      counter: 11,
      origin: 'https://other.example.test:10000'
    }),
    'Cross-origin clientDataJSON',
    /Wrong origin/
  );
  await refused(
    assertWith(passkey, await loginChallenge(), {
      counter: 11,
      origin: 'https://' + host
    }),
    'Origin without the approval port',
    /Wrong origin/
  );
  const wrongHeader = await post(
    '/admin/login/passkey',
    assertWith(passkey, await loginChallenge(), { counter: 11 }),
    { Origin: 'https://other.example.test' }
  );
  assert.equal(wrongHeader.status, 403, 'Cross-origin request');

  await refused(
    assertWith(passkey, await loginChallenge(), {
      counter: 11,
      rpId: 'other.example.test'
    }),
    'Wrong rpId',
    /relying party/
  );
  await refused(
    assertWith(passkey, await loginChallenge(), { counter: 11, flags: 0 }),
    'No user presence',
    /presence/
  );
  await refused(
    assertWith(passkey, await loginChallenge(), {
      counter: 11,
      type: 'webauthn.create'
    }),
    'Wrong ceremony type',
    /ceremony type/
  );
  await refused(
    assertWith(passkey, await loginChallenge(), {
      counter: 11,
      id: randomBytes(32)
    }),
    'Unknown credential',
    /Unknown passkey/
  );

  // The counter last accepted was 1.
  await refused(
    assertWith(passkey, await loginChallenge(), { counter: 1 }),
    'Repeated counter',
    /counter/
  );
  await refused(
    assertWith(passkey, await loginChallenge(), { counter: 0 }),
    'Counter reset to zero',
    /counter/
  );
  assert.equal(
    (
      await post(
        '/admin/login/passkey',
        assertWith(passkey, await loginChallenge(), { counter: 2 })
      )
    ).status,
    200,
    'A higher counter signs in'
  );
});

test('passkey registration checks its ceremony and removal works', async (t) => {
  const { port, base, post, keySession, register, loginChallenge } =
    await hub(t);
  const passkey = authenticator();
  // A sign-in challenge cannot register a passkey.
  const stolen = await post(
    '/admin/passkey/register',
    attest(passkey, await loginChallenge()),
    keySession
  );
  assert.equal(stolen.status, 400);
  assert.equal((await register(passkey)).status, 200);
  assert.equal(
    (await register(passkey)).status,
    400,
    'A passkey registers once'
  );

  const page = await call({ port }, '/admin/passkey', {
    headers: { ...base, ...keySession }
  });
  assert.equal(page.status, 200);
  const id = passkey.id.toString('base64url');
  assert(page.body.includes(id));
  const removed = await call({ port }, '/admin/passkey', {
    method: 'POST',
    headers: {
      ...base,
      ...keySession,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: new URLSearchParams({ action: 'revoke', id }).toString()
  });
  assert.equal(removed.status, 303);
  assert.equal(
    (
      await post(
        '/admin/login/passkey',
        assertWith(passkey, await loginChallenge(), { counter: 1 })
      )
    ).status,
    403,
    'A removed passkey no longer signs in'
  );
});

test('CBOR decoding refuses what WebAuthn does not need', () => {
  assert.deepEqual(decodeCbor(Buffer.from([0x82, 0x01, 0x20])).value, [1, -1]);
  for (const bytes of [
    [0x9f], // indefinite array
    [0xc0, 0x00], // tag
    [0xfb, 0, 0, 0, 0, 0, 0, 0, 0], // float
    [0x42, 0x01], // truncated bytes
    [0xa2, 0x01, 0x01, 0x01, 0x02] // duplicate key
  ])
    assert.throws(() => decodeCbor(Buffer.from(bytes)));
});

test('Tailscale approval has no passkey routes or script', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'passkey-ts-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'cli.json'), '{}');
  const app = createGatewayApp();
  enrollment(app, directory, 'workspace', { host, owner });
  const socket = await listenPrivate(app, directory);
  if (!socket.listening) await once(socket, 'listening');
  t.after(() => {
    socket.close();
    socket.closeAllConnections();
  });
  const socketPath = join(directory, 'serve.sock');
  const headers = {
    'X-Forwarded-Host': authority,
    Origin: origin,
    'Tailscale-User-Login': owner
  };
  for (const path of [
    '/admin/login/challenge',
    '/admin/login/passkey',
    '/admin/passkey',
    '/admin/passkey/challenge'
  ])
    assert.equal(
      (await call({ socketPath }, path, { method: 'POST', headers })).status,
      404,
      'Tailscale hubs keep no passkey route: ' + path
    );
  const admin = await call({ socketPath }, '/admin', { headers });
  assert.equal(admin.status, 200);
  assert.match(
    admin.body,
    /^<!doctype html>.*<h1>Requests<\/h1>.*<h2>Invite an agent<\/h2>/s
  );
  assert.doesNotMatch(admin.body, /passkey/i);
  // The only script is the invite copy button, which makes no requests.
  const csp = String(admin.headers['content-security-policy']);
  assert.match(csp, /script-src 'sha256-[^']+';/);
  assert.ok(csp.includes(`script-src 'sha256-${inviteScriptHash}';`));
  assert.doesNotMatch(csp, /connect-src/);
});
