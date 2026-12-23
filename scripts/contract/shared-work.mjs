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
cli('heartbeat', a);
await mcp('heartbeat', { id: b });
await checkRows('in_progress');
const active = (s) => s.work.current.map((row) => row.id).sort();
assert.deepEqual(active(cli('activity')), active(await mcp('activity', {})));
cli('close', a, '--reason', 'Verified');
await mcp('close', { id: b, reason: 'Verified' });
await checkRows('closed');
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
assert(
  cli('activity').inbox.items.some(
    (item) => item.blocks === root && item.headline === 'Check the plan'
  )
);
assert.deepEqual(
  [...pending],
  [],
  'Exercise each shared MCP tool against the CLI'
);
