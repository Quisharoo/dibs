import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { cloudReader } from './cloud-read.js';
import { LOOPBACK, createGatewayServer } from './http.js';

test('cloud agents can read only the operator assignment with a current workspace identity', async (t) => {
  const rule = {
    issuer: 'https://issuer.example.test',
    subject: 'workspace-123',
    claims: { tenant: 'trusted' },
    origin: 'https://tasks.example.test',
    jwks: 'https://issuer.example.test/keys',
    task: 'hub-test'
  };
  let raw = JSON.stringify(rule);
  const now = Math.floor(Date.now() / 1000);
  const pair = await generateKeyPair('ES256');
  const other = await generateKeyPair('ES256');
  const jwk = await exportJWK(pair.publicKey);
  const aud = rule.origin + '/v1/task';
  /** @param {Record<string,unknown>} [patch] */
  const sign = (patch = {}, key = pair.privateKey) =>
    new SignJWT({
      iss: rule.issuer,
      sub: rule.subject,
      aud,
      iat: now,
      exp: now + 240,
      jti: 'run1',
      tenant: 'trusted',
      ...patch
    })
      .setProtectedHeader({ alg: 'ES256' })
      .sign(key);
  const task = { id: rule.task, title: 'Review changes', status: 'open' };
  let calls = 0;
  let withdraw = false;
  let wrong = false;
  const app = cloudReader(
    async (name, actor, request) => {
      calls++;
      assert.equal(name, 'show');
      assert.match(actor, /^cloud-[a-f0-9]{24}$/);
      assert.equal(request.path, '/issues/' + task.id);
      if (withdraw) raw = '';
      return {
        issue: { ...task, id: wrong ? 'other' : task.id, notes: 'private' },
        comments: ['private']
      };
    },
    async () => raw,
    (url) => {
      assert.equal(url.href, rule.jwks);
      return createLocalJWKSet({ keys: [jwk] });
    }
  );
  const server = createGatewayServer(app).listen(0, LOOPBACK);
  t.after(() => {
    server.close();
  });
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const base = 'http://' + LOOPBACK + ':' + address.port;
  const read = (token = '', path = '/v1/task', body = '') =>
    fetch(base + path, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token },
      body
    });
  const valid = await sign();
  for (const token of [
    '',
    await sign({}, other.privateKey),
    ...(await Promise.all(
      [
        { iss: 'wrong' },
        { sub: 'wrong' },
        { tenant: 'other' },
        { aud: 'wrong' },
        { aud: [aud, 'other'] },
        { iat: now - 600, exp: now - 300 },
        { iat: now + 50 },
        { exp: now + 600 },
        { exp: undefined },
        { jti: undefined }
      ].map((patch) => sign(patch))
    ))
  ]) {
    assert([401, 403].includes((await read(token)).status));
  }
  assert.equal((await read(valid, '/v1/task?id=other')).status, 401);
  assert.equal((await read(valid, '/v1/task', '{}')).status, 401);
  assert.equal((await read(valid, '/admin')).status, 404);
  assert.equal(calls, 0);
  const response = await read(valid);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const result = await response.json();
  assert.deepEqual(result, { actor: result.actor, task });
  const next = await (await read(await sign({ jti: 'run2' }))).json();
  assert.notEqual(result.actor, next.actor);
  wrong = true;
  assert.equal((await read(valid)).status, 502);
  wrong = false;
  withdraw = true;
  assert.equal((await read(valid)).status, 403);
  assert.equal((await read(valid)).status, 503);
  assert.equal(calls, 4);
});
