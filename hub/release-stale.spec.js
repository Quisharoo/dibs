import assert from 'node:assert/strict';
import { test } from 'node:test';
import { releaseStale } from './release-stale.js';

/** @param {Partial<import('./claims.js').Claim>} c */
const claim = (c) => ({
  id: 'hub-1',
  title: '',
  status: 'open',
  holder: 'pro/codex/671beb9b69f9',
  started: '',
  updated: '2026-12-20T19:00:00Z',
  dispatched: false,
  ...c
});

test('releases only open, unleased claims held by a session', async () => {
  const claims = [
    claim({ id: 'stale' }),
    claim({ id: 'leased', expires: '2026-12-20T19:05:00Z' }),
    claim({ id: 'working', status: 'in_progress' }),
    claim({ id: 'assigned', holder: 'pro' }),
    claim({ id: 'person', holder: 'colm' }),
    claim({ id: 'moved' })
  ];
  /** @type {unknown[][]} */
  const calls = [];
  const released = await releaseStale('/cfg', {
    list: async () => claims,
    release: async (...args) => {
      calls.push(args);
      return /** @type {any} */ (args[2]).id === 'moved' ? 'moved' : 'released';
    }
  });
  assert.deepEqual(released, ['stale']);
  assert.deepEqual(
    calls.map((c) => /** @type {any} */ (c[2]).id),
    ['stale', 'moved']
  );
  assert.equal(calls[0][5], 'hub reclaim');
  assert.equal(calls[0][6], 'hub-reaper', 'never counted as the owner');
  assert.deepEqual(
    /** @type {any} */ (calls[0][2]).holder,
    'pro/codex/671beb9b69f9'
  );
});
