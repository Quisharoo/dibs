import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  loadPolicy,
  markForReview,
  needsReview,
  noteUnqueued,
  refusal
} from './policy.js';
import { ToolError, createGateway, invokeTool } from './tools.js';

const on = { require_acceptance: true };
const off = { require_acceptance: false };

test('a missing policy file enforces nothing', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'policy-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  assert.deepEqual(await loadPolicy(join(directory, 'policy.json')), off);
  await writeFile(
    join(directory, 'policy.json'),
    '{"require_acceptance":true}'
  );
  assert.deepEqual(await loadPolicy(join(directory, 'policy.json')), on);
  await writeFile(join(directory, 'policy.json'), '{"unknown":true}');
  await assert.rejects(loadPolicy(join(directory, 'policy.json')));
});

test('every new work item names exactly one project when enabled', () => {
  const policy = { require_acceptance: true, projects: ['repo:*', 'personal'] };
  const item = (/** @type {string[]} */ labels) => ({
    title: 't',
    acceptance_criteria: 'done when',
    labels
  });
  const ok = (/** @type {unknown} */ body, operation = 'issues.create') =>
    refusal(policy, operation, body) === undefined;
  assert.ok(ok(item(['app', 'repo:myapp'])));
  assert.ok(ok(item(['personal'])));
  for (const labels of [
    [],
    ['app'],
    ['repo:'],
    ['repo:a', 'repo:b'],
    ['personal', 'repo:a']
  ])
    assert.match(
      refusal(policy, 'issues.create', item(labels)) ?? '',
      /Principle 9\. Name the project.*exactly one of repo:\*, personal.*-l app,repo:myapp/,
      JSON.stringify(labels)
    );
  // Every create envelope, so a batch cannot carry one unlabelled item.
  assert.ok(
    !ok({ items: [item(['repo:a']), item(['app'])] }, 'issues.batchCreate')
  );
  assert.ok(!ok({ items: [{ create: item(['app']) }] }, 'issues.batchApply'));
  // Gates and events are not work; an unset list enforces nothing.
  assert.ok(ok({ title: 'g', issue_type: 'gate' }));
  assert.ok(ok({ title: 'e', issue_type: 'event' }));
  assert.equal(refusal(on, 'issues.create', item(['app'])), undefined);
  // Acceptance is still checked first, with its own fix.
  assert.match(
    refusal(policy, 'issues.create', { title: 't', labels: ['repo:a'] }) ?? '',
    /--acceptance/
  );
});

test('one refusal names every missing create field, so one fix lands (hub-2lirl)', () => {
  const policy = { require_acceptance: true, projects: ['repo:*', 'personal'] };
  const reason = refusal(policy, 'issues.create', { title: 't' }) ?? '';
  assert.match(reason, /--acceptance/);
  assert.match(reason, /exactly one of repo:\*, personal/);
});

test('acceptance is required on every create envelope when enabled', () => {
  const done = { title: 't', acceptance_criteria: 'done when' };
  const bare = { title: 't' };
  const blank = { title: 't', acceptance_criteria: '  ' };
  assert.equal(refusal(off, 'issues.create', bare), undefined);
  assert.equal(refusal(on, 'issues.create', done), undefined);
  assert.match(refusal(on, 'issues.create', bare) ?? '', /--acceptance/);
  assert.match(refusal(on, 'issues.create', blank) ?? '', /--acceptance/);
  assert.match(
    refusal(on, 'issues.batchCreate', { items: [done, bare] }) ?? '',
    /acceptance/
  );
  assert.equal(
    refusal(on, 'issues.batchCreate', { items: [done, done] }),
    undefined
  );
  assert.match(
    refusal(on, 'issues.batchApply', {
      items: [{ create: done }, { create: bare }]
    }) ?? '',
    /acceptance/
  );
  assert.equal(
    refusal(on, 'issues.batchApply', {
      items: [{ create: done }, { update: { patch: {} } }, { close: {} }]
    }),
    undefined
  );
  assert.equal(refusal(on, 'issues.update', { patch: {} }), undefined);
  assert.equal(
    refusal(on, 'issues.create', { title: 'g', issue_type: 'gate' }),
    undefined
  );
  assert.equal(
    refusal(on, 'issues.create', { title: 'g', await_type: 'timer' }),
    undefined
  );
  // bd set-state records each change as a closed event bead under its subject.
  assert.equal(
    refusal(on, 'issues.create', {
      title: 'State change: friction → polling',
      issue_type: 'event',
      status: 'closed'
    }),
    undefined
  );
});

test('the tools gateway refuses a create without acceptance before core', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'policy-'));
  let hits = 0;
  const core = createServer((request, response) => {
    // The revision read after a create (hub-i781l) is not a write.
    if (request.method !== 'GET') hits++;
    response.setHeader('content-type', 'application/json');
    response.end('{"id":"hub-1"}');
  }).listen(0, '127.0.0.1');
  t.after(async () => {
    core.close();
    await rm(directory, { force: true, recursive: true });
  });
  await once(core, 'listening');
  const address = core.address();
  assert(address && typeof address === 'object');
  await writeFile(join(directory, 'token'), 'internal');
  const policy = join(directory, 'policy.json');
  await writeFile(policy, '{"require_acceptance":true}');
  const gateway = createGateway(
    join(directory, 'token'),
    'workspace',
    address.port,
    policy
  );
  await assert.rejects(
    invokeTool(gateway, 'create', 'desk', { title: 'x' }),
    (error) =>
      error instanceof ToolError &&
      error.status === 400 &&
      /acceptance/.test(error.message)
  );
  assert.equal(hits, 0);
  assert.deepEqual(
    await invokeTool(gateway, 'create', 'desk', {
      title: 'x',
      acceptance_criteria: 'done when'
    }),
    { id: 'hub-1' }
  );
  assert.equal(hits, 1);
  await writeFile(policy, 'not json');
  await assert.rejects(
    invokeTool(gateway, 'create', 'desk', { title: 'x' }),
    (error) => error instanceof ToolError && error.status === 503
  );
});

test('every create interface can carry the project the policy requires', async (t) => {
  // Codex review on #130: the tools create schema took no labels, so with
  // projects on, MCP and HTTP automations could not create anything.
  const directory = await mkdtemp(join(tmpdir(), 'policy-'));
  /** @type {unknown[]} */
  const bodies = [];
  const core = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    if (request.method !== 'GET') bodies.push(JSON.parse(text));
    response.setHeader('content-type', 'application/json');
    response.end('{"id":"hub-1"}');
  }).listen(0, '127.0.0.1');
  t.after(async () => {
    core.close();
    await rm(directory, { force: true, recursive: true });
  });
  await once(core, 'listening');
  const address = core.address();
  assert(address && typeof address === 'object');
  await writeFile(join(directory, 'token'), 'internal');
  const policy = join(directory, 'policy.json');
  await writeFile(
    policy,
    '{"require_acceptance":true,"projects":["repo:*","personal"]}'
  );
  const gateway = createGateway(
    join(directory, 'token'),
    'workspace',
    address.port,
    policy
  );
  const done = { title: 'x', acceptance_criteria: 'done when' };
  await assert.rejects(
    invokeTool(gateway, 'create', 'desk', done),
    (error) =>
      error instanceof ToolError &&
      error.status === 400 &&
      /Principle 9\. Name the project/.test(error.message)
  );
  assert.equal(bodies.length, 0);
  assert.deepEqual(
    await invokeTool(gateway, 'create', 'desk', {
      ...done,
      labels: ['app', 'repo:myapp']
    }),
    { id: 'hub-1' }
  );
  assert.deepEqual(/** @type {{labels?: string[]}} */ (bodies[0]).labels, [
    'app',
    'repo:myapp'
  ]);
  await assert.rejects(async () =>
    invokeTool(gateway, 'create', 'desk', { ...done, labels: ['bad label'] })
  );
});

test('only dispatch_actors may add the labels an agent runner picks up', () => {
  // Delegation manifesto, principle 3: authority comes from the credential, not
  // the text. A leaked cloud or bot token must not hand work to an agent that
  // holds the operator's keys. Fix: list trusted machines in dispatch_actors.
  const policy = {
    require_acceptance: false,
    dispatch_labels: ['dispatch', 'ci-review', 'github-actions'],
    dispatch_actors: ['pro']
  };
  const refused = /may not add dispatch, ci-review, github-actions/;
  /** @type {[string, unknown][]} */
  const cases = [
    ['issues.create', { title: 't', labels: ['ops', 'dispatch'] }],
    ['issues.create', { title: 't', labels: ['ci-review'] }],
    ['issues.update', { patch: { add_labels: ['dispatch'] } }],
    ['issues.update', { patch: { labels: ['dispatch'] } }],
    [
      'issues.batchCreate',
      { items: [{ title: 'a' }, { title: 'b', labels: ['dispatch'] }] }
    ],
    [
      'issues.batchApply',
      {
        items: [{ update: { patch: { labels: { add: ['github-actions'] } } } }]
      }
    ],
    [
      'issues.batchApply',
      { items: [{ create: { title: 'c', labels: ['dispatch'] } }] }
    ]
  ];
  for (const [operation, body] of cases) {
    assert.match(
      refusal(policy, operation, body, 'cloud-default') ?? '',
      refused,
      operation
    );
    assert.equal(refusal(policy, operation, body, 'pro'), undefined, operation);
  }
  // Taking labels away and mentioning them in text stay open to every machine.
  for (const body of [
    { patch: { remove_labels: ['dispatch'] } },
    { patch: { labels: { remove: ['dispatch'], remove_prefixes: ['repo:'] } } },
    { patch: { description: 'add the dispatch label when ready' } },
    { patch: { metadata: { labels: ['dispatch'] } } },
    { title: 't', labels: ['dispatcher-ops'] },
    // repo: only picks the checkout; it starts nothing on its own.
    { patch: { add_labels: ['repo:beads-hub'] } }
  ])
    assert.equal(
      refusal(policy, 'issues.update', body, 'cloud-default'),
      undefined
    );
  // No list means no rule, so a generic hub is unchanged.
  assert.equal(
    refusal(
      off,
      'issues.create',
      { title: 't', labels: ['dispatch'] },
      'anyone'
    ),
    undefined
  );
});

test('a P1 bug nobody will take says so when it is filed', () => {
  const policy = {
    ...off,
    dispatch_labels: ['dispatch', 'ci-review'],
    dispatch_actors: ['pro'],
    dispatch_review_actors: ['bot']
  };
  const bug = { issue_type: 'bug', priority: 1, labels: ['app', 'repo:x'] };
  const filed = (
    /** @type {any} */ issue,
    machine = 'hp',
    /** @type {any} */ rules = policy
  ) => {
    const body = structuredClone(issue);
    noteUnqueued(rules, 'issues.create', body, machine);
    return body.notes;
  };
  assert.match(filed(bug), /^Not queued when filed: .*hp may not add it/);
  for (const machine of ['pro', 'bot'])
    assert.match(filed(bug, machine), /dispatch label\. Add it unless/);
  assert.match(
    filed({ ...bug, notes: 'Seen twice.' }),
    /^Seen twice\.\nNot queued when filed: /
  );
  for (const change of [
    { priority: 2 },
    { priority: undefined },
    { issue_type: 'task' },
    { assignee: 'pro' },
    { labels: ['personal'] },
    { labels: ['repo:x', 'ci-review'] },
    { labels: ['repo:x', 'needs:media'] }
  ])
    assert.equal(
      filed({ ...bug, ...change }),
      undefined,
      JSON.stringify(change)
    );
  // A hub without dispatch has no queue to miss.
  assert.equal(filed(bug, 'hp', off), undefined);
  /** @type {any} */
  const batch = { items: [{ create: { ...bug } }, { update: { patch: {} } }] };
  noteUnqueued(policy, 'issues.batchApply', batch, 'hp');
  assert.match(batch.items[0].create.notes, /Not queued/);
});

test('dispatch_review_actors may dispatch only work marked for the owner', () => {
  const policy = {
    ...off,
    dispatch_labels: ['dispatch', 'ci-review'],
    dispatch_actors: ['pro'],
    dispatch_review_actors: ['bot']
  };
  const mark = 'external-input';
  /** @type {[string, any, (body: any) => unknown][]} */
  const adds = [
    ['issues.create', { labels: ['dispatch', 'ops'] }, (b) => b.labels],
    [
      'issues.update',
      { patch: { add_labels: ['ci-review'] } },
      (b) => b.patch.add_labels
    ],
    [
      'issues.batchCreate',
      { items: [{ labels: ['ops'] }, { labels: ['dispatch'] }] },
      (b) => b.items[1].labels
    ],
    [
      'issues.batchApply',
      { items: [{ update: { patch: { labels: { add: ['dispatch'] } } } }] },
      (b) => b.items[0].update.patch.labels.add
    ]
  ];
  for (const [operation, body, list] of adds) {
    const before = structuredClone(body);
    assert.equal(refusal(policy, operation, body, 'bot'), undefined, operation);
    markForReview(policy, body, 'pro');
    assert.deepEqual(body, before, 'a trusted machine is not marked');
    assert.match(
      refusal(policy, operation, body, 'other') ?? '',
      /may not add/
    );
    markForReview(policy, body, 'bot');
    assert.deepEqual(list(body), [
      .../** @type {string[]} */ (list(before)),
      mark
    ]);
  }
  const plain = {
    title: 'dispatch',
    labels: ['ops'],
    metadata: { labels: ['dispatch'] }
  };
  markForReview(policy, plain, 'bot');
  assert.deepEqual(plain.labels, ['ops']);
  assert.deepEqual(plain.metadata.labels, ['dispatch']);

  // Neither the bot nor another unlisted machine can take the mark off.
  for (const patch of [
    { remove_labels: [mark] },
    { Remove_Labels: [mark] },
    { add_labels: ['dispatch'], remove_labels: [mark] },
    { labels: { remove: [mark] } },
    { labels: { remove_prefixes: ['ext'] } },
    { labels: { set: ['dispatch'] } },
    { labels: ['dispatch'] },
    { labels: [] }
  ])
    for (const [operation, body] of /** @type {[string, unknown][]} */ ([
      ['issues.update', { patch }],
      ['issues.batchApply', { items: [{ update: { patch } }] }]
    ])) {
      for (const machine of ['bot', 'other'])
        assert.match(
          refusal(policy, operation, body, machine) ?? '',
          /may not remove external-input/,
          JSON.stringify(patch)
        );
      assert.equal(refusal(policy, operation, body, 'pro'), undefined);
    }
  for (const patch of [
    { remove_labels: ['dispatch'] },
    { add_labels: ['ops'], remove_labels: [] },
    { labels: { remove_prefixes: ['repo:'] } },
    { labels: ['ops', mark] },
    { title: 'x' }
  ])
    assert.equal(refusal(policy, 'issues.update', { patch }, 'bot'), undefined);
  const create = { items: [{ create: { labels: ['ops'] } }] };
  assert.equal(refusal(policy, 'issues.batchApply', create, 'bot'), undefined);

  // The stricter list wins, and it works without dispatch_actors.
  assert.ok(needsReview({ ...policy, dispatch_review_actors: ['pro'] }, 'pro'));
  const open = { ...policy, dispatch_actors: undefined };
  const drop = { patch: { remove_labels: [mark] } };
  assert.ok(refusal(open, 'issues.update', drop, 'bot'));
  assert.equal(refusal(open, 'issues.update', drop, 'other'), undefined);
});

test('only memory_actors may write memories', () => {
  const policy = { require_acceptance: false, memory_actors: ['pro', 'air'] };
  assert.match(
    refusal(
      policy,
      'memories.remember',
      { key: 'k', value: 'v' },
      'grokbot-box-chief-of-staff'
    ) ?? '',
    /may not write memories.*memory_actors/
  );
  assert.equal(
    refusal(policy, 'memories.remember', { key: 'k', value: 'v' }, 'air'),
    undefined
  );
  assert.equal(
    refusal(off, 'memories.remember', { key: 'k', value: 'v' }, 'anyone'),
    undefined
  );
});

test('retired labels name the replacement on writes and can still be removed', () => {
  const old = 'repo:beads-hub';
  const policy = { ...on, retired_labels: { [old]: 'repo:dibs' } };
  for (const [operation, body] of /** @type {[string,unknown][]} */ ([
    ['issues.create', { labels: [old] }],
    ['issues.batchCreate', { items: [{ labels: [old] }] }],
    ['issues.batchApply', { items: [{ create: { labels: [old] } }] }],
    [
      'issues.batchApply',
      { items: [{ update: { patch: { labels: { add: [old] } } } }] }
    ],
    ['issues.update', { patch: { add_labels: [old] } }]
  ]))
    assert.match(
      refusal(policy, operation, body) ?? '',
      /repo:beads-hub is retired.*repo:dibs/
    );
  assert.equal(
    refusal(policy, 'issues.update', {
      patch: {
        remove_labels: [old],
        add_labels: ['repo:dibs'],
        metadata: { labels: [old] }
      }
    }),
    undefined
  );
  assert.equal(
    refusal(on, 'issues.update', { patch: { add_labels: [old] } }),
    undefined
  );
});
