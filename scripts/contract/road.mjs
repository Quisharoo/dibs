import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { createBatch, createGateway, invokeTool } from '../../hub/tools.js';

const [, , file, project, port] = process.argv;
const gateway = createGateway(
  file,
  project,
  Number(port),
  join(dirname(file), 'policy.json')
);
const actor = 'contract';
const run = (input, holder = 'contract/one', call = gateway) =>
  createBatch(call, actor, holder, 'ct', input);
const task = {
  title: 'Batch contract',
  labels: ['repo:contract'],
  acceptance_criteria: 'done'
};
const input = {
  idempotency_key: 'plan',
  items: [
    { ...task, key: 'root', issue_type: 'epic' },
    { ...task, key: 'first', parent_key: 'root' },
    { ...task, key: 'second', parent_key: 'root', depends_on: ['first'] }
  ]
};
const list = async () =>
  (await invokeTool(gateway, 'list', actor, { limit: 100 })).items.filter(
    (i) => i.title === task.title
  );
await assert.rejects(
  run({ ...input, items: [taskWithKey('a', 'b'), taskWithKey('b', 'a')] }),
  /HTTP 4/
);
function taskWithKey(key, blocker) {
  return { ...task, key, depends_on: [blocker] };
}
await assert.rejects(
  run({
    ...input,
    items: [...input.items, { ...task, key: 'bad', labels: [] }]
  }),
  /project/
);
assert.deepEqual(await list(), []);
const [one, two] = await Promise.all([run(input), run(input, 'contract/two')]);
assert.deepEqual(one, two);
assert.deepEqual(await run(input, 'contract/three'), one);
await assert.rejects(
  run({ ...input, items: input.items.slice(0, 2) }),
  /already used/
);
const rows = await list();
assert.equal(rows.length, 3);
for (const row of rows) {
  assert.equal(row.created_by, rows[0].owner);
  assert.match(row.owner, /^contract\/(one|two)$/);
  assert.deepEqual(row.labels, task.labels);
  assert.equal(row.acceptance_criteria, 'done');
}
const { first, second, root } = one.ids;
const child = rows.find((i) => i.id === second);
assert(
  child.dependencies.some(
    (d) => d.type === 'parent-child' && d.depends_on_id === root
  )
);
assert(
  child.dependencies.some(
    (d) => d.type === 'blocks' && d.depends_on_id === first
  )
);
const ready = await invokeTool(gateway, 'ready', actor, { limit: 100 });
assert(ready.items.some((i) => i.id === first));
assert(!ready.items.some((i) => i.id === second));

// Lose the acknowledgement after the real commit, then reconnect.
const lost = { ...input, idempotency_key: 'dropped' };
const recovered = await run(lost, 'contract/one', async (...args) => {
  const reply = await gateway(...args);
  if (args[0] === 'create_batch') throw new Error('dropped response');
  return reply;
});
assert.deepEqual(await run(lost, 'contract/two'), recovered);
assert.equal((await list()).length, 6);

// The second label alone must also match, even on a later page.
const scoped = {
  label_any: ['repo:contract', 'repo:demo'],
  status: ['open', 'blocked', 'in_progress']
};
const all = (await invokeTool(gateway, 'list', actor, { limit: 100 })).items;
const expected = all
  .filter(
    (row) =>
      scoped.status.includes(row.status) &&
      row.labels?.some((l) => scoped.label_any.includes(l))
  )
  .map((row) => row.id);
assert(expected.includes('ct-plan42') && expected.includes(first));
const found = [];
let cursor;
do {
  const page = await invokeTool(gateway, 'list', actor, {
    ...scoped,
    limit: 2,
    cursor
  });
  found.push(...page.items.map((row) => row.id));
  cursor = page.next_cursor;
} while (cursor && found.length <= all.length);
assert.deepEqual(found.sort(), expected.sort());
const searched = await invokeTool(gateway, 'list', actor, {
  ...scoped,
  q: 'batch CONTRACT',
  label: ['repo:contract']
});
assert.equal(searched.items.length, 6);
const scopedReady = await invokeTool(gateway, 'ready', actor, {
  label_any: ['repo:demo', 'repo:other']
});
assert.deepEqual(
  scopedReady.items.map((i) => i.id),
  ['ct-plan42']
);
