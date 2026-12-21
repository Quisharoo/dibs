import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deliver, inbox } from './reminders.js';

test('inbox delivery survives retries, respects cancellation and rechecks the schedule', async () => {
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
  await deliver(space, now - 1);
  await assert.rejects(deliver(space, now), /delivery failed/);
  assert.deepEqual(await inbox([space]), []);
  offline = false;
  row.metadata.dibs_remind_at = '2027-02-02T10:00:00Z';
  await deliver(space, now);
  delete row.metadata.dibs_remind_at;
  await deliver(space, now);
  assert.equal(writes, 0);
  row.metadata.dibs_remind_at = at;
  await deliver(space, now);
  await deliver(space, now + 1000);
  assert.equal(writes, 1);
  assert.deepEqual(await inbox([space]), [
    '2027-02-01T10:00:00.000Z · garden · Collect seeds'
  ]);
});
