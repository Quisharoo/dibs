import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { administration } from './admin.js';
import { clientsBehind, recordClient } from './clients.js';

const current = 'a'.repeat(64);
const older = 'b'.repeat(64);

test('lists registered machines whose last reported client is not the hub’s (hub-jsx3.15)', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'hub-clients-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(
    join(directory, 'cli.json'),
    JSON.stringify({ pro: {}, air: {}, hel: {} })
  );
  const now = Date.parse('2026-12-14T17:00:00Z');
  await recordClient(directory, 'pro', current, now);
  await recordClient(directory, 'air', older, now);
  // Junk never reaches the file.
  await recordClient(directory, 'hel', '../etc', now);
  await recordClient(directory, 'hel', undefined, now);
  assert.deepEqual(await clientsBehind(directory, current), [
    { actor: 'air', seen: '2026-12-14T17:00:00.000Z' },
    { actor: 'hel', seen: undefined }
  ]);
  // A rollback makes the machines on the newer client the ones behind.
  assert.deepEqual(
    (await clientsBehind(directory, older)).map((m) => m.actor),
    ['pro', 'hel']
  );
  // Repeated reports of the same release do not rewrite the file each time.
  const before = await readFile(
    join(directory, 'client-versions.json'),
    'utf8'
  );
  await recordClient(directory, 'pro', current, now + 60_000);
  assert.equal(
    await readFile(join(directory, 'client-versions.json'), 'utf8'),
    before
  );
  await recordClient(directory, 'air', current, now + 60_000);
  assert.deepEqual(
    (await clientsBehind(directory, current)).map((m) => m.actor),
    ['hel']
  );
});

test('machines reporting at once are all recorded, also after a failed write', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'hub-clients-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const failed = recordClient(join(directory, 'missing'), 'pro', current);
  const names = ['pro', 'air', 'hel', 'a-much-longer-machine-name'];
  const reports = names.map((name) => recordClient(directory, name, current));
  await assert.rejects(failed);
  await Promise.all(reports);
  assert.deepEqual(
    Object.keys(
      JSON.parse(
        await readFile(join(directory, 'client-versions.json'), 'utf8')
      )
    ),
    names
  );
});

test('the admin page lists machines behind, escaped', async () => {
  /** @param {Parameters<typeof administration>[5]} behind */
  async function page(behind) {
    let body = '';
    const res = {
      locals: {},
      type() {
        return this;
      },
      send(/** @type {string} */ value) {
        body = value;
      }
    };
    await administration(
      '/nonexistent',
      {},
      () => [],
      () => false,
      async () => [],
      behind
    ).handle(/** @type {any} */ ({ method: 'GET' }), /** @type {any} */ (res));
    return body;
  }
  assert.match(
    await page(async () => [
      { actor: '<air>', seen: '2026-12-14T17:00:00.000Z' },
      { actor: 'hel' }
    ]),
    /Machines behind.*&lt;air&gt;.*last reported <time datetime="2026-12-14T17:00:00\.000Z">14 Dec 2026, 17:00 UTC<\/time>.*hel.*not reported yet/s
  );
  assert.match(await page(async () => []), /All machines current/);
  assert.match(
    await page(() => Promise.reject(new Error('down'))),
    /Could not read client versions/
  );
});
