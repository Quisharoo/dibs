// Exercise the registered MCP handlers and installed CLI against the same
// disposable core. Compare task data, not transport envelopes or attribution.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import process from 'node:process';
import { createGateway, registerTools, workTools } from '../../hub/tools.js';
import { shared } from './capabilities.mjs';

const [, , work, project, port] = process.argv;
const gateway = createGateway(
  join(work, 'config/gateway-token'),
  project,
  Number(port),
  join(work, 'config/policy.json')
);
const handlers = new Map();
const pending = new Set(shared.map(([tool]) => tool));
await registerTools(
  {
    registerTool(name, { inputSchema }, handle) {
      handlers.set(name, async (args) => {
        const result = await handle(inputSchema.parse(args));
        assert(!result.isError, result.content[0].text);
        pending.delete(name);
        return JSON.parse(result.content[0].text);
      });
    }
  },
  gateway,
  'contract',
  workTools,
  '',
  undefined,
  'ct'
);
const mcp = (name, args) => handlers.get(name)(args);
const cli = (...args) =>
  JSON.parse(
    execFileSync(join(work, 'client/bdh'), [...args, '--json'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        BEADS_CALLER: 'claude',
        BEADS_CALLER_SESSION: 'parity'
      }
    })
  );
const label = 'repo:parity';
const task = {
  title: 'Parity',
  description: 'Shared task',
  priority: 2,
  acceptance_criteria: 'Checked',
  labels: [label]
};
const a = cli(
  'create',
  task.title,
  '-d',
  task.description,
  '--acceptance',
  task.acceptance_criteria,
  '-l',
  label
).id;
const created = await mcp('create', task);
const b = created.id ?? created.issue.id;
assert(a && b && a !== b);
async function checkRows(status) {
  const ids = [a, b].sort();
  const onlyIds = (rows) => rows.map((row) => row.id).sort();
  assert.deepEqual(onlyIds(cli('list', '--status', status, '-l', label)), ids);
  assert.deepEqual(
    onlyIds((await mcp('list', { label: [label], status })).items),
    ids
  );
  const ready = status === 'open' ? ids : [];
  assert.deepEqual(onlyIds(cli('ready', '-l', label)), ready);
  assert.deepEqual(
    onlyIds((await mcp('ready', { label: [label] })).items),
    ready
  );
}
await checkRows('open');
// Real rows and paging behind the shaped reads (hub/views.js).
const found = await mcp('list', {
  label: ['acme/parity'],
  q: 'parity',
  limit: 1,
  brief: true
});
const rest = await mcp('list', {
  label: ['acme/parity'],
  q: 'parity',
  limit: 1,
  brief: true,
  cursor: found.next_cursor
});
assert.deepEqual(
  [...found.items, ...rest.items].map((r) => r.id).sort(),
  [a, b].sort()
);
assert(!rest.next_cursor && !('created_at' in found.items[0]));
assert.equal(found.items[0].comment_count, 0);
const until = new Date(
  Math.floor(Date.now() / 1000) * 1000 + 3_600_000
).toISOString();
await mcp('defer', { id: a, until, reason: 'Review later' });
const snoozed = cli('show', a)[0];
assert.equal(snoozed.status, 'deferred');
assert.equal(Date.parse(snoozed.defer_until), Date.parse(until));
assert.equal(snoozed.notes, 'Review later');
assert.deepEqual(
  cli('ready', '-l', label).map((row) => row.id),
  [b]
);
cli('undefer', a);
cli('defer', b, '--until', until, '--reason', 'Wait');
assert.equal((await mcp('show', { id: b })).notes, 'Wait');
assert.equal((await mcp('show', { id: b })).status, 'deferred');
await mcp('undefer', { id: b });
assert(!cli('show', b)[0].defer_until);
await checkRows('open');
cli('defer', a);
assert.equal((await mcp('show', { id: a })).status, 'deferred');
await mcp('undefer', { id: a });
// A ready read after expiry must return a snoozed issue without a manual wake.
await mcp('defer', { id: a, until: '2025-01-01T00:00:00Z' });
assert(cli('ready', '-l', label).some((row) => row.id === a));
cli('update', a, '--add-label', 'parity-tested');
await mcp('label', { id: b, add: ['parity-tested'] });
assert.deepEqual(
  (await mcp('show', { id: a })).labels.sort(),
  cli('show', b)[0].labels.sort()
);
cli('update', a, '--remove-label', 'parity-tested');
await mcp('label', { id: b, remove: ['parity-tested'] });
cli('dep', 'add', a, b);
assert.deepEqual(
  (await mcp('ready', { label: [label] })).items.map((item) => item.id),
  [b]
);
await mcp('dep_remove', { id: a, depends_on: b });
await checkRows('open');
await mcp('dep_add', { id: b, depends_on: a });
assert.deepEqual(
  cli('ready', '-l', label).map((item) => item.id),
  [a]
);
cli('dep', 'remove', b, a);
await checkRows('open');
cli(
  'update',
  a,
  '--title',
  'Updated',
  '--priority',
  '1',
  '--acceptance',
  'Rechecked'
);
const before = await mcp('show', { id: b });
await mcp('update', {
  id: b,
  title: 'Updated',
  acceptance_criteria: 'Rechecked',
  priority: 1,
  expected_version: before.revision
});
for (const row of [await mcp('show', { id: a }), cli('show', b)[0]]) {
  for (const [key, value] of Object.entries({
    ...task,
    title: 'Updated',
    acceptance_criteria: 'Rechecked',
    priority: 1
  }))
    assert.deepEqual(row[key], value, key);
}
cli('update', a, '--claim');
await mcp('claim', { id: b });
await assert.rejects(mcp('unclaim', { id: a }), /HTTP 409|held by/);
await assert.rejects(mcp('defer', { id: a, until }), /Release your own claim/);
await mcp('unclaim', { id: b });
assert.equal(cli('show', b)[0].status, 'open');
assert(!cli('show', b)[0].assignee);
await mcp('claim', { id: b });
cli('heartbeat', a);
await mcp('heartbeat', { id: b });
await checkRows('in_progress');
const active = (s) => s.work.current.map((row) => row.id).sort();
assert.deepEqual(active(cli('activity')), active(await mcp('activity', {})));
for (const [filters, args, expected] of [
  [{ label: [label] }, ['--label', label], [a, b].sort()],
  [
    { label_any: ['no-match', label] },
    ['--label-any', 'no-match,' + label],
    [a, b].sort()
  ],
  [{ label: [label, 'no-match'] }, ['-l', label, '-l', 'no-match'], []]
]) {
  assert.deepEqual(active(cli('activity', ...args)), expected);
  assert.deepEqual(active(await mcp('activity', filters)), expected);
}
cli('close', a, '--reason', 'Verified');
await mcp('close', { id: b, reason: 'Verified' });
await checkRows('closed');
await assert.rejects(mcp('undefer', { id: a }), /Only open or deferred/);
await assert.rejects(mcp('defer', { id: b, until }), /Only open or deferred/);
const queue = ['repo:queue'];
const readyIds = (rows) => rows.map((row) => row.id).sort();
assert.deepEqual(
  readyIds((await mcp('ready', { label: queue })).items),
  readyIds(cli('ready', '-l', queue[0])),
  'ready must agree on parked tasks and epics'
);
const parked = cli('ready', '-l', 'parked');
assert(parked.length);
assert.deepEqual(
  readyIds((await mcp('ready', { label: ['parked'] })).items),
  readyIds(parked)
);

// Compare the first node with the CLI graph created by run.sh.
const { ids } = await mcp('create_batch', {
  idempotency_key: 'parity',
  items: [
    { ...task, key: 'root', title: 'Prepare', acceptance_criteria: 'Prepared' }
  ]
});
const root = ids.root;
assert.equal(
  cli('show', root)[0].title,
  (await mcp('show', { id: 'ct-plan42' })).title
);
await mcp('comment', { id: root, text: 'Review requested' });
const compact = await mcp('show', { id: root, view: 'compact' });
assert.equal(compact.recent_comments[0].text, 'Review requested');
assert(compact.revision && compact.acceptance_criteria === 'Prepared');
assert.equal(
  (await mcp('show', { id: root, section: 'comments' })).comments[0].text,
  'Review requested'
);
assert(
  cli('show', root, '--include-comments')[0].comments.some(
    (c) => c.text === 'Review requested'
  )
);
await mcp('gate', {
  blocks: root,
  reason: {
    kind: 'task',
    what: 'Check the plan',
    when_where: 'Today',
    steps: ['Read the plan'],
    done_when: 'Plan reviewed'
  }
});
const gate = cli('activity').inbox.items.find(
  (item) => item.blocks === root && item.headline === 'Check the plan'
);
assert(gate);
await assert.rejects(
  mcp('defer', { id: gate.id, until }),
  /Only open or deferred/
);
assert.deepEqual(
  [...pending],
  [],
  'Exercise each shared MCP tool against the CLI'
);
