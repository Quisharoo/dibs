import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveWithCore } from './inbox.js';

test('resolveWithCore resolves gates directly against local core without spawning bdh', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dibs-inbox-core-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'gateway-token'), 'secret-core-token\n');

  /** @type {Array<{method: string, path: string, body: unknown}>} */
  const calls = [];
  /** @type {Record<string, Object>} */
  const issues = {
    'hub-g1': {
      id: 'hub-g1',
      dependents: [
        { id: 'hub-t1', dependency_type: 'blocks' },
        { id: 'hub-t2', dependency_type: 'blocks' },
        { id: 'hub-ref', dependency_type: 'discovered-from' }
      ]
    },
    'hub-t1': { id: 'hub-t1', notes: 'prior note' },
    'hub-t2': {
      id: 'hub-t2',
      notes: '',
      metadata: { inbox_follow_up: 'external' }
    }
  };

  /** @type {typeof fetch} */
  const send = async (url, init) => {
    const method = init?.method ?? 'GET';
    const path = String(url).replace('http://127.0.0.1:18131/v0/beads', '');
    assert.equal(
      /** @type {Record<string, string> | undefined} */ (init?.headers)
        ?.Authorization,
      'Bearer secret-core-token'
    );
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    // The core's fence: replacing notes someone left is refused.
    const target = /** @type {{notes?: string}|undefined} */ (
      issues[path.slice('/issues/'.length)]
    );
    if (method === 'PATCH' && body?.patch?.notes && target?.notes)
      return Response.json(
        { code: 'notes_overwrite_refused' },
        { status: 409 }
      );
    if (method === 'GET') {
      const id = path.slice('/issues/'.length).split('?')[0];
      const row = issues[id];
      if (!row) return new Response('not found', { status: 404 });
      return Response.json(row);
    }
    return Response.json({ ok: true });
  };

  await resolveWithCore(
    { directory: dir, send },
    'hub-g1',
    'Owner chose: Proceed',
    'Closed 2026-12-19T11:00:00Z. Check https://example.test/1'
  );

  const writes = calls.filter((c) => c.method !== 'GET');
  assert.deepEqual(writes, [
    {
      method: 'PATCH',
      path: '/issues/hub-t1',
      body: {
        actor: 'inbox',
        patch: {
          add_labels: ['dispatch'],
          append_notes: 'Inbox hub-g1: Owner chose: Proceed'
        }
      }
    },
    {
      method: 'PATCH',
      path: '/issues/hub-t2',
      body: {
        actor: 'inbox',
        patch: {
          append_notes:
            'Inbox hub-g1: Closed 2026-12-19T11:00:00Z. Check https://example.test/1'
        }
      }
    },
    {
      method: 'POST',
      path: '/issues/hub-g1:close',
      body: {
        actor: 'inbox',
        reason: 'Closed 2026-12-19T11:00:00Z. Check https://example.test/1'
      }
    }
  ]);
});

test('resolveWithCore closes blocked tasks on superseded/wont_do outcome and aborts before writes if a task is missing', async () => {
  /** @type {Array<{method: string, path: string, body: unknown}>} */
  const writes = [];
  /** @type {typeof fetch} */
  const send = async (url, init) => {
    const method = init?.method ?? 'GET';
    const path = String(url).replace('http://127.0.0.1:18131/v0/beads', '');
    if (method !== 'GET') {
      writes.push({
        method,
        path,
        body: init?.body ? JSON.parse(String(init.body)) : undefined
      });
      return Response.json({ ok: true });
    }
    if (path.startsWith('/issues/hub-g2')) {
      return Response.json({
        id: 'hub-g2',
        dependents: [{ id: 'hub-t9', dependency_type: 'blocks' }]
      });
    }
    if (path.startsWith('/issues/hub-t9')) {
      return Response.json({ id: 'hub-t9', notes: '' });
    }
    return new Response('not found', { status: 404 });
  };

  await resolveWithCore(
    { token: 'tok', send },
    'hub-g2',
    'Superseded',
    'receipt',
    { close: 'superseded', link: 'https://example.test/2' }
  );
  assert.deepEqual(writes, [
    {
      method: 'POST',
      path: '/issues/hub-t9:close',
      body: {
        actor: 'inbox',
        force: true,
        reason:
          'Superseded by owner decision https://example.test/2 (gate hub-g2)'
      }
    },
    {
      method: 'POST',
      path: '/issues/hub-g2:close',
      body: { actor: 'inbox', reason: 'Superseded' }
    }
  ]);

  // Missing dependent must fail before any write.
  /** @type {string[]} */
  const badWrites = [];
  await assert.rejects(
    resolveWithCore(
      {
        token: 'tok',
        send: async (url, init) => {
          const method = init?.method ?? 'GET';
          if (method !== 'GET') badWrites.push(String(url));
          if (String(url).includes('/issues/hub-g3')) {
            return Response.json({
              id: 'hub-g3',
              dependents: [{ id: 'hub-missing', dependency_type: 'blocks' }]
            });
          }
          return new Response('missing', { status: 404 });
        }
      },
      'hub-g3',
      'Go'
    )
  );
  assert.deepEqual(badWrites, []);
});
