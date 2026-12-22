import assert from 'node:assert/strict';
import { test } from 'node:test';
import { activity } from './activity.js';
import { EXAMPLES } from './human-gate.js';

test('one activity read uses the same expiry boundary for every holder and exposes only gate headlines', async () => {
  const now = Date.parse('2026-12-22T19:55:00Z');
  const claims = Array.from({ length: 16 }, (_, i) => ({
    id: 'task-' + i,
    status: 'in_progress',
    assignee: 'agent-' + (i % 9),
    lease_expires_at: new Date(now + (i < 13 ? 1000 : 0)).toISOString(),
    started_at: new Date(now - 7200000).toISOString(),
    heartbeat_at: new Date(now - 1000).toISOString(),
    updated_at: new Date(now - 3600000).toISOString()
  }));
  const gates = Array.from({ length: 8 }, (_, i) => ({
    id: 'gate-' + i,
    status: 'open',
    await_type: 'human',
    title: 'Gate: human',
    description:
      'Ad-hoc gate blocking task-' +
      i +
      '\n\nReason: ' +
      JSON.stringify(EXAMPLES[i < 6 ? 0 : 1])
  }));
  let calls = 0;
  const report = await activity(
    async (path, params) => {
      calls++;
      assert.equal(params.limit, 100);
      assert.equal(params.brief, params.type === 'gate' ? undefined : 'true');
      if (path === '/ready') return { items: [{ id: 'next', status: 'open' }] };
      if (params.type === 'gate')
        return { items: [...gates, { ...gates[0], await_type: 'timer' }] };
      assert.deepEqual(params.status, ['in_progress', 'blocked']);
      return {
        items: [
          ...claims,
          { id: 'unknown', status: 'in_progress' },
          { id: 'paused', status: 'blocked' }
        ]
      };
    },
    true,
    () => now
  );
  assert.equal(calls, 3);
  assert.equal(report.as_of, new Date(now).toISOString());
  assert.deepEqual(report.work.counts, {
    current: 13,
    holders: 9,
    expired: 3,
    unleased: 1,
    blocked: 1
  });
  assert.deepEqual(report.work.holders?.['agent-0'], ['task-0', 'task-9']);
  assert.equal(report.work.current?.[0].started_at, claims[0].started_at);
  assert.equal(report.work.current?.[0].updated_at, claims[0].updated_at);
  assert.equal(report.work.current?.[0].heartbeat_at, claims[0].heartbeat_at);
  assert.deepEqual(
    report.ready.items?.map((i) => i.id),
    ['next']
  );
  assert.equal(report.inbox.count, 8);
  assert.deepEqual(
    report.inbox.items,
    gates.map(({ id }, i) => ({
      id,
      blocks: 'task-' + i,
      kind: i < 6 ? 'decision' : 'task',
      headline: i < 6 ? EXAMPLES[0].question : EXAMPLES[1].what
    }))
  );
});

test('legacy gates retain a useful title or plain reason without displaying malformed JSON', async () => {
  const report = await activity(
    async (_, params) => ({
      items: params.type
        ? [
            { id: 'a', title: 'Confirm schedule', description: '{broken' },
            {
              id: 'b',
              title: 'Gate: human',
              description:
                'Ad-hoc gate blocking task-1\n\nReason: Check the venue'
            },
            { id: 'c', description: '{"incomplete"' }
          ].map((item) => ({ ...item, status: 'open', await_type: 'human' }))
        : []
    }),
    false
  );
  assert.deepEqual(
    report.inbox.items?.map((i) => i.headline),
    ['Confirm schedule', 'Check the venue', 'Review gate details']
  );
  assert.equal(report.inbox.items?.[1].blocks, 'task-1');
});

test('partial reads distinguish unavailable, denied, empty and truncated results', async () => {
  const report = await activity(async (path, params) => {
    assert.equal(path, '/issues');
    if (params.type) throw new Error('private upstream detail');
    return { items: [], has_more: true };
  }, false);
  assert.equal(report.work.truncated, true);
  assert.deepEqual(report.inbox, { unavailable: 'read_failed' });
  assert.deepEqual(report.ready, { unavailable: 'not_granted' });
  const other = await activity(
    async (path, params) =>
      path === '/ready'
        ? {
            items: Array.from({ length: 101 }, (_, i) => ({
              id: String(i),
              status: 'open'
            }))
          }
        : params.type
          ? { items: [] }
          : {
              items: [
                { id: 'a', status: 'in_progress', lease_expires_at: 'invalid' }
              ]
            },
    true
  );
  assert.equal(other.work.unavailable, 'read_failed');
  assert.equal(other.ready.truncated, true);
  assert.equal(other.ready.count, 100);
  assert.equal(other.inbox.count, 0);
});
