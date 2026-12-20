import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { authenticate, createAutomationApp } from './automation.js';
import { createFileCache, readTokenFile } from './cache.js';
import { createGatewayServer } from './http.js';
import { loadPolicy } from './policy.js';

/** @param {string} value */
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

test('createFileCache parses once across repeated reads and invalidates on edit, rename, and delete', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dibs-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'data.json');
  let parses = 0;
  const cache = createFileCache((text) => {
    parses += 1;
    return JSON.parse(text);
  });
  t.after(() => cache.clear());

  await writeFile(file, JSON.stringify({ v: 1 }));
  assert.deepEqual(await cache.get(file), { v: 1 });
  assert.deepEqual(await cache.get(file), { v: 1 });
  assert.deepEqual(await cache.get(file), { v: 1 });
  assert.equal(parses, 1);

  // Rapid same-length in-place overwrite must invalidate immediately.
  await writeFile(file, JSON.stringify({ v: 2 }));
  assert.deepEqual(await cache.get(file), { v: 2 });
  assert.equal(parses, 2);

  // Atomic rename with different inode must invalidate immediately.
  const staged = join(dir, 'data.json.tmp');
  await writeFile(staged, JSON.stringify({ v: 3 }));
  await rename(staged, file);
  assert.deepEqual(await cache.get(file), { v: 3 });
  assert.equal(parses, 3);

  // Deletion must evict and throw ENOENT.
  await rm(file);
  await assert.rejects(() => cache.get(file), { code: 'ENOENT' });
});

test('authenticate serves O(1) indexed lookups and immediately reflects revocations and rotations', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dibs-auth-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'cli.json');

  const active = 'a'.repeat(64);
  const rotated = 'b'.repeat(64);
  /** @type {Record<string, unknown>} */
  const registry = {};
  for (let i = 0; i < 100; i++) {
    registry[`agent-${i}`] = {
      sha256: sha256(`agent-token-${i}-`.padEnd(64, '0')),
      tools: ['ready.list']
    };
  }
  registry.target = {
    sha256: sha256(active),
    previous_sha256: sha256(rotated),
    tools: ['ready.list', 'issues.claim']
  };
  await writeFile(file, JSON.stringify(registry));

  const hit = await authenticate(file, active, true);
  assert.equal(hit?.actor, 'target');
  const prev = await authenticate(file, rotated, true);
  assert.equal(prev?.actor, 'target');
  assert.equal(await authenticate(file, rotated, false), undefined);

  // Revoking removes access on the very next call.
  delete registry.target;
  await writeFile(file, JSON.stringify(registry));
  assert.equal(await authenticate(file, active, true), undefined);
  assert.equal(await authenticate(file, rotated, true), undefined);
});

test('loadPolicy and readTokenFile cache in memory and reload immediately on change or deletion', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dibs-policy-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const policyFile = join(dir, 'policy.json');
  const tokenFile = join(dir, 'gateway-token');

  assert.equal((await loadPolicy(policyFile)).require_acceptance, false);
  await writeFile(policyFile, JSON.stringify({ require_acceptance: true }));
  assert.equal((await loadPolicy(policyFile)).require_acceptance, true);
  await writeFile(policyFile, JSON.stringify({ require_acceptance: false }));
  assert.equal((await loadPolicy(policyFile)).require_acceptance, false);
  await rm(policyFile);
  assert.equal((await loadPolicy(policyFile)).require_acceptance, false);

  await writeFile(tokenFile, 'token-one\n');
  assert.equal(await readTokenFile(tokenFile), 'token-one');
  await writeFile(tokenFile, 'token-two\n');
  assert.equal(await readTokenFile(tokenFile), 'token-two');
});

test('MCP endpoint handles sequential and concurrent requests cleanly with pooled servers', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dibs-mcp-pool-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const registryFile = join(dir, 'automation.json');
  const token = 'm'.repeat(64);
  await writeFile(
    registryFile,
    JSON.stringify({
      claude: { sha256: sha256(token), tools: ['ready', 'list'] }
    })
  );

  let calls = 0;
  /** @type {import('./tools.js').Gateway} */
  const gateway = async (name, actor) => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return { items: [{ id: `hub-${calls}`, actor, name }] };
  };

  const app = createAutomationApp(gateway, registryFile);
  const server = createGatewayServer(app).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}/mcp`;

  /** @param {number} id */
  const callReady = (id) =>
    fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'ready', arguments: {} }
      })
    }).then((res) => res.json());

  // Sequential reuse
  const first = await callReady(1);
  const second = await callReady(2);
  assert.equal(first.error, undefined);
  assert.equal(second.error, undefined);
  assert.equal(first.result.isError, undefined);
  assert.equal(second.result.isError, undefined);

  // Concurrent requests must not collide on transports
  const concurrent = await Promise.all([
    callReady(3),
    callReady(4),
    callReady(5),
    callReady(6)
  ]);
  for (const reply of concurrent) {
    assert.equal(reply.error, undefined);
    assert.equal(reply.result.isError, undefined);
  }
  assert.equal(calls, 6);
});

test('cached session access expires at the deadline without a registry edit', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dibs-expiry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'cli.json');
  const key = 'temporary'.repeat(8);
  const entry = {
    kind: 'session',
    session_sha256: sha256(key),
    tools: ['context'],
    expires_at: 1000
  };
  await writeFile(file, JSON.stringify({ temporary: entry }));
  const clock = t.mock.method(Date, 'now', () => 999);
  assert.equal((await authenticate(file, key, true))?.actor, 'temporary');
  clock.mock.mockImplementation(() => 1000);
  assert.equal(await authenticate(file, key, true), undefined);
  assert.equal(await authenticate(file, key), undefined);
});
