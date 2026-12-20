import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { deliver, inbox } from './reminders.js';

test('inbox delivery survives retries, respects cancellation and rechecks the schedule', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'reminders-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(
    join(directory, 'channels.json'),
    '{"decisions":["telegram"]}'
  );
  await writeFile(
    join(directory, 'telegram.env'),
    'TELEGRAM_BOT_TOKEN=123456:test-token-not-real-aaaaaaaa\nTELEGRAM_CHAT_ID=1001'
  );
  /** @type {unknown[]} */
  const posts = [];
  /** @type {typeof fetch} */
  const send = async (url, init) => {
    assert.ok(String(url).endsWith('/sendMessage'));
    posts.push(JSON.parse(String(init?.body)));
    return Response.json({ ok: true, result: { message_id: 1 } });
  };
  const push = { directory, stateDir: directory, send };
  const at = '2027-02-01T10:00:00Z';
  const row = {
    id: 'garden-1',
    title: 'Collect seeds',
    revision: 'r1',
    status: 'open',
    metadata: /** @type {Record<string,string>} */ ({ dibs_remind_at: at })
  };
  let writes = 0,
    offline = true;
  const scheduled = structuredClone(row);
  /** @type {import('./spaces.js').Space} */
  const space = {
    name: 'garden',
    tools: ['list_items'],
    gateway: async (_, actor, { path, method, params, body }) => {
      if (path === '/issues')
        return {
          items:
            params?.has_metadata_key === 'dibs_remind_at'
              ? [scheduled]
              : row.metadata.dibs_reminded_at
                ? [row]
                : []
        };
      if (method === 'GET') return row;
      if (offline) throw new Error('offline');
      const data = JSON.parse(JSON.stringify(body));
      assert.equal(data.expected_version, row.revision);
      assert.equal(data.actor, actor);
      assert.deepEqual(data.patch.metadata.unset, ['dibs_remind_at']);
      row.metadata = data.patch.metadata.set;
      writes++;
      return {};
    }
  };
  const now = Date.parse(at);
  await deliver(space, now - 1, push);
  await assert.rejects(deliver(space, now, push), /delivery failed/);
  assert.deepEqual(await inbox([space]), []);
  offline = false;
  row.metadata.dibs_remind_at = '2027-02-02T10:00:00Z';
  await deliver(space, now, push);
  delete row.metadata.dibs_remind_at;
  await deliver(space, now, push);
  assert.equal(writes, 0);
  assert.deepEqual(posts, []);
  row.metadata.dibs_remind_at = at;
  await deliver(space, now, push);
  await deliver(space, now + 1000, push);
  assert.equal(writes, 1);
  assert.deepEqual(posts, [
    { chat_id: '1001', text: 'A reminder is due. Check your Dibs inbox.' }
  ]);
  assert.deepEqual(await inbox([space]), [
    '2027-02-01T10:00:00.000Z · garden · Collect seeds'
  ]);
});
