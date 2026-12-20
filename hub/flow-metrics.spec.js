import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { collect } from './flow-metrics.js';

test('private stage samples retry on rejection and only healthy claims ping the heartbeat', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'flow-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, '.config/beads-hub');
  await mkdir(dir, { recursive: true });
  const settings = {
    ingest: 'https://logs.example/',
    token: 'source',
    heartbeat: 'https://heartbeat.example/'
  };
  await writeFile(join(dir, 'flow-metrics.json'), JSON.stringify(settings));
  await writeFile(join(dir, 'gateway-token'), 'gateway');
  const now = Date.parse('2026-12-01T10:02:00Z');
  const closed = {
    id: 'private',
    status: 'closed',
    created_at: '2026-12-01T10:00:00Z',
    closed_at: new Date(now).toISOString(),
    metadata: { claimed_via: { at: '2026-12-01T10:01:00Z' } }
  };
  const flow = join(home, '.local/state/beads-hub/flow');
  await mkdir(flow, { recursive: true });
  const merge = {
    stage: 'dispatch_to_merge',
    dispatch_cycles: 2,
    duration_seconds: 45,
    dt: closed.closed_at
  };
  await writeFile(join(flow, 'event.json'), JSON.stringify(merge));
  let stuck = true,
    reject = true,
    pings = 0;
  /** @type {number[]} */
  const counts = [];
  /** @type {typeof fetch} */
  const send = async (url, init) => {
    if (url === settings.heartbeat) {
      pings++;
      return new Response();
    }
    if (url === settings.ingest) {
      assert.equal(
        new Headers(init?.headers).get('authorization'),
        'Bearer source'
      );
      const body = String(init?.body);
      assert.ok(!body.includes('private'));
      const [sample, ...events] = JSON.parse(body);
      counts.push(sample.count);
      assert.deepEqual(
        events,
        stuck
          ? [
              {
                stage: 'created_to_claim',
                duration_seconds: 60,
                dt: closed.metadata.claimed_via.at.replace('Z', '.000Z')
              },
              {
                stage: 'claim_to_close',
                duration_seconds: 60,
                dt: closed.closed_at
              },
              {
                stage: 'gate_wait',
                duration_seconds: 120,
                dt: closed.closed_at
              },
              merge
            ]
          : []
      );
      return new Response(null, { status: reject ? 503 : 200 });
    }
    const u = new URL(String(url));
    assert.equal(u.hostname, '127.0.0.1');
    assert.equal(
      new Headers(init?.headers).get('authorization'),
      'Bearer gateway'
    );
    if (u.searchParams.has('all'))
      return Response.json({
        items: [
          { ...closed, issue_type: u.searchParams.get('type') ?? 'task' }
        ],
        has_more: false
      });
    if (!u.searchParams.has('cursor'))
      return Response.json({ items: [], has_more: true, next_cursor: 'next' });
    return Response.json({
      items: [
        {
          id: 'private',
          status: 'in_progress',
          assignee: 'private',
          lease_expires_at: stuck ? null : new Date(now + 600000).toISOString()
        }
      ],
      has_more: false
    });
  };
  await assert.rejects(collect(home, send, now), /503/);
  reject = false;
  await collect(home, send, now);
  assert.equal(pings, 0);
  stuck = false;
  await collect(home, send, now + 300000);
  assert.equal(pings, 1);
  assert.deepEqual(counts, [1, 1, 0]);
});
