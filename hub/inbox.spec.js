import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EXAMPLES, parseGate } from './human-gate.js';
import { answerOf, forgesAnswer, resolveWithCore, signed } from './inbox.js';

/**
 * A core holding these issues, and what was written to it.
 *
 * @param {Record<string, object>} issues
 */
function core(issues) {
  /** @type {{method:string, path:string, body:any}[]} */
  const writes = [];
  /** @type {typeof fetch} */
  const send = async (url, init) => {
    const method = init?.method ?? 'GET';
    const path = String(url).replace(
      'http://127.0.0.1:18131/v0/beads/issues/',
      ''
    );
    assert.equal(
      /** @type {Record<string, string>} */ (init?.headers ?? {}).Authorization,
      'Bearer secret'
    );
    if (method !== 'GET') {
      writes.push({ method, path, body: JSON.parse(String(init?.body)) });
      return Response.json({ ok: true });
    }
    const row = issues[path.split('?')[0]];
    return row
      ? Response.json(row)
      : new Response('not found', { status: 404 });
  };
  return { writes, send };
}
const blocks = (/** @type {string[]} */ ...ids) => ({
  dependents: [
    ...ids.map((id) => ({ id, dependency_type: 'blocks' })),
    { id: 'hub-ref', dependency_type: 'discovered-from' }
  ]
});
const external = {
  id: 'hub-release',
  metadata: { inbox_follow_up: 'external' }
};

test("an answer queues a review-only machine's own task with its mark", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dibs-inbox-review-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'gateway-token'), 'secret\n');
  await writeFile(
    join(directory, 'policy.json'),
    '{"dispatch_labels":["dispatch"],"dispatch_review_actors":["bot"]}'
  );
  const { writes, send } = core({
    'hub-g': { id: 'hub-g', ...blocks('hub-bot', 'hub-pro') },
    'hub-bot': { id: 'hub-bot', created_by: 'bot/shell/1' },
    'hub-pro': { id: 'hub-pro', created_by: 'pro/claude/1' }
  });
  await resolveWithCore({ directory, send }, 'hub-g', 'Go');
  assert.deepEqual(
    writes.slice(0, 2).map((write) => write.body.patch.add_labels),
    [['dispatch', 'external-input'], ['dispatch']]
  );
});

test('an answer reaches the waiting work before the gate closes', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dibs-inbox-core-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'gateway-token'), 'secret\n');
  const { writes, send } = core({
    'hub-g': { id: 'hub-g', ...blocks('hub-work', 'hub-release') },
    'hub-work': { id: 'hub-work' },
    'hub-release': external
  });

  await resolveWithCore({ directory, send }, 'hub-g', 'Go');

  const note = 'Inbox hub-g: Go';
  assert.deepEqual(writes, [
    {
      method: 'PATCH',
      path: 'hub-work',
      body: {
        actor: 'inbox',
        patch: { add_labels: ['dispatch'], append_notes: note }
      }
    },
    // Its own job acts on the answer, so no worker starts for it.
    {
      method: 'PATCH',
      path: 'hub-release',
      body: { actor: 'inbox', patch: { append_notes: note } }
    },
    {
      method: 'POST',
      path: 'hub-g:close',
      body: { actor: 'inbox', reason: 'Go' }
    }
  ]);
});

test('a settling outcome closes the waiting work without dispatch', async () => {
  const { writes, send } = core({
    'hub-g': { id: 'hub-g', ...blocks('hub-old', 'hub-release') },
    'hub-old': { id: 'hub-old' },
    'hub-release': external
  });
  await resolveWithCore(
    { token: 'secret', send },
    'hub-g',
    'Drop it',
    'superseded'
  );
  assert.deepEqual(
    writes.map(({ path, body }) => [path, body.reason ?? body.patch]),
    [
      ['hub-old:close', 'Superseded by owner decision (gate hub-g)'],
      ['hub-release', { append_notes: 'Inbox hub-g: Drop it' }],
      ['hub-g:close', 'Drop it']
    ]
  );
});

test('a waiting task that cannot be read leaves the gate unanswered', async () => {
  const { writes, send } = core({
    'hub-g': { id: 'hub-g', ...blocks('hub-work', 'hub-missing') },
    'hub-work': { id: 'hub-work' }
  });
  await assert.rejects(
    resolveWithCore({ token: 'secret', send }, 'hub-g', 'Go'),
    /HTTP 404/
  );
  assert.deepEqual(writes, []);
});

test('long owner answers reach the task intact and fit the gate reason limit', async () => {
  for (const answer of ['x'.repeat(255), 'x'.repeat(301), '🙂'.repeat(301)]) {
    const { writes, send } = core({
      'hub-g': { id: 'hub-g', ...blocks('hub-work') },
      'hub-work': { id: 'hub-work' }
    });
    await resolveWithCore({ token: 'secret', send }, 'hub-g', answer);
    assert.equal(writes[0].body.patch.append_notes, 'Inbox hub-g: ' + answer);
    const { reason } = writes[1].body;
    assert.ok(Array.from(reason).length <= 255);
    if (answer.length === 255) assert.equal(reason, answer);
    else assert.match(reason, /task notes/);
  }
});

test('an answer says what was accepted, chosen or written', () => {
  const [decision, task] = EXAMPLES.map(
    (e) => parseGate(JSON.stringify(e)).data
  );
  assert.equal(
    answerOf(decision, { choice: 'Cancel' }).answer,
    'Accepted the recommendation: Cancel. Access ends on Friday.'
  );
  assert.match(
    answerOf(decision, { choice: 'Renew' }).answer,
    /^Owner chose: Renew\./
  );
  assert.equal(
    answerOf(decision, { comment: 'Wait' }).answer,
    'Owner answered: Wait'
  );
  assert.throws(() => answerOf(decision, {}), /Unknown option/);
  assert.match(
    answerOf(task, { comment: 'Took two tries' }).answer,
    /^Owner reports done\. Verify.*Owner answered: Took two tries$/
  );
});

test('a client write cannot carry the owner page signature', () => {
  const reason = signed('Accepted the recommendation: Release.', 'owner');
  for (const body of [
    { reason },
    { patch: { status: 'closed', close_reason: reason } },
    { items: [{ close: { target: { id: 'hub-g' }, reason } }] }
  ])
    assert.equal(forgesAnswer(body), true, JSON.stringify(body));
  assert.equal(forgesAnswer({ reason: 'Merged' }), false);
  assert.equal(forgesAnswer({ patch: { append_notes: reason } }), false);
  assert.equal(forgesAnswer(undefined), false);
});
