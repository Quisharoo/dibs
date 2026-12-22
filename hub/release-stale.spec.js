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

test('releases every holder on a task that is not in progress', async () => {
  const claims = [
    claim({ id: 'stale' }),
    claim({ id: 'working', status: 'in_progress' }),
    claim({ id: 'machine', holder: 'pro' }),
    claim({ id: 'blocked', status: 'blocked' }),
    claim({ id: 'deferred', status: 'deferred' }),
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
  assert.deepEqual(released, ['stale', 'machine', 'blocked', 'deferred']);
  assert.deepEqual(
    calls.map((c) => /** @type {any} */ (c[2]).id),
    ['stale', 'machine', 'blocked', 'deferred', 'moved']
  );
  assert.equal(calls[0][5], 'hub reclaim');
  assert.equal(calls[0][6], 'hub-reaper', 'never counted as the owner');
  assert.deepEqual(
    /** @type {any} */ (calls[0][2]).holder,
    'pro/codex/671beb9b69f9'
  );
});
