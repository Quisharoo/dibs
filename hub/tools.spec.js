import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAutomationApp, mountTasks } from './automation.js';
import { registerSpaces, spaceInstructions } from './connector.js';
import { LOOPBACK, createGatewayApp, createGatewayServer } from './http.js';
import { parseGate } from './human-gate.js';
import { serveMcp } from './mcp.js';
import { projectLabelRule, refusal } from './policy.js';
import {
  ToolError,
  createGateway,
  invokeTool,
  taskIdShape,
  toolIndex,
  toolSchemas
} from './tools.js';

const decision = {
  kind: 'decision',
  authority: 'money',
  question: 'Renew the plan?',
  why: 'Access ends tomorrow.',
  you_do: 'nothing, just decide',
  options: [
    { label: 'Stop', outcome: 'Access ends.', recommended: true },
    { label: 'Renew', outcome: 'We pay for a year.' }
  ]
};
const task = {
  kind: 'task',
  what: 'Sign in to the store.',
  when_where: 'On your laptop, about 2 minutes',
  steps: ['Open Settings.', 'Choose Sign in.'],
  done_when: 'Your name appears.'
};

/**
 * A fake core that records each request and answers with an id.
 *
 * @param {import('node:test').TestContext} t
 * @param {string} [policyJson] - Written to policy.json when given.
 */
async function core(t, policyJson) {
  const directory = await mkdtemp(join(tmpdir(), 'tools-'));
  /** @type {{method?: string, url?: string, body: Record<string, any>}[]} */
  const requests = [];
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    if (request.method === 'GET') {
      response.end(
        JSON.stringify({
          id: request.url?.split('/').pop(),
          ...(request.url?.endsWith('/hub-held')
            ? { status: 'in_progress', assignee: 'current' }
            : { status: 'open' }),
          revision: '7'
        })
      );
      return;
    }
    requests.push({
      method: request.method,
      url: request.url,
      body: JSON.parse(text)
    });
    response.setHeader('content-type', 'application/json');
    response.end('{"id":"hub-g1"}');
  }).listen(0, '127.0.0.1');
  t.after(async () => {
    server.close();
    await rm(directory, { force: true, recursive: true });
  });
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object');
  await writeFile(join(directory, 'token'), 'internal');
  let policy;
  if (policyJson !== undefined) {
    policy = join(directory, 'policy.json');
    await writeFile(policy, policyJson);
  }
  const gateway = createGateway(
    join(directory, 'token'),
    'workspace',
    address.port,
    policy
  );
  return { gateway, requests };
}

test('gate creates a typed human gate blocking the issue, as the actor', async (t) => {
  const { gateway, requests } = await core(t, '{"projects":["repo:*"]}');
  for (const reason of [decision, JSON.stringify(task)])
    assert.deepEqual(
      await invokeTool(gateway, 'gate', 'claude-app', {
        blocks: 'hub-x',
        reason
      }),
      { id: 'hub-g1' }
    );
  assert.equal(requests.length, 2);
  const [first] = requests;
  assert.equal(first.method, 'POST');
  assert.equal(first.url, '/v0/beads/issues');
  assert.equal(first.body.issue_type, 'gate');
  assert.equal(first.body.await_type, 'human');
  assert.deepEqual(first.body.dependencies, [
    { target_id: 'hub-x', type: 'blocks', reverse: true }
  ]);
  // The same description bdh gate create writes, which the inbox reads back.
  assert.equal(parseGate(first.body.description).data?.kind, 'decision');
  assert.match(first.body.description, /^Ad-hoc gate blocking hub-x\n\n/);
  // Attribution is the authenticated actor, never an argument.
  assert.equal(first.body.actor, 'claude-app');
  assert.equal(first.body.owner, 'claude-app');
  await assert.rejects(
    invokeTool(gateway, 'gate', 'claude-app', {
      blocks: 'hub-x',
      reason: decision,
      actor: 'pro'
    })
  );
  assert.equal(requests.length, 2);
});

test('gate refuses an incomplete reason with parseGate’s message', async (t) => {
  // No policy.json, as in a custom space: the tool checks the gate itself.
  const { gateway, requests } = await core(t);
  const incomplete = { ...decision, options: [decision.options[1]] };
  const expected = parseGate(JSON.stringify(incomplete)).error;
  assert(expected);
  for (const [reason, message] of [
    [incomplete, expected],
    ['not json', parseGate('not json').error ?? '']
  ])
    await assert.rejects(
      invokeTool(gateway, 'gate', 'claude-app', { blocks: 'hub-x', reason }),
      (error) =>
        error instanceof ToolError &&
        error.status === 400 &&
        error.message.includes(String(message))
    );
  assert.equal(requests.length, 0);
});

test('create tells a connector that nobody will take its P1 bug', async (t) => {
  const { gateway, requests } = await core(
    t,
    '{"dispatch_labels":["dispatch"],"dispatch_actors":["pro"]}'
  );
  await invokeTool(gateway, 'create', 'claude-app', {
    title: 'Crash',
    issue_type: 'bug',
    priority: 1,
    labels: ['repo:x']
  });
  assert.match(requests[0].body.notes, /claude-app may not add it/);
});

test('a review-only connector dispatches with the owner-review mark', async (t) => {
  const { gateway, requests } = await core(
    t,
    '{"dispatch_labels":["dispatch"],"dispatch_actors":["pro"],"dispatch_review_actors":["claude-app"]}'
  );
  await invokeTool(gateway, 'label', 'claude-app', {
    id: 'hub-x',
    add: ['dispatch']
  });
  assert.deepEqual(requests[0].body.patch, {
    add_labels: ['dispatch', 'external-input']
  });
  await assert.rejects(
    invokeTool(gateway, 'label', 'claude-app', {
      id: 'hub-x',
      remove: ['external-input']
    }),
    /may not remove external-input/
  );
  assert.equal(requests.length, 1);
});

test('label adds and removes labels, and keeps dispatch labels to dispatch machines', async (t) => {
  const { gateway, requests } = await core(
    t,
    '{"dispatch_labels":["dispatch"],"dispatch_actors":["pro"]}'
  );
  await invokeTool(gateway, 'label', 'claude-app', {
    id: 'hub-x',
    add: ['handoff-codex'],
    remove: ['handoff-claude']
  });
  assert.deepEqual(requests[0], {
    method: 'PATCH',
    url: '/v0/beads/issues/hub-x',
    body: {
      actor: 'claude-app',
      expected_assignee: '',
      expected_version: '7',
      patch: {
        add_labels: ['handoff-codex'],
        remove_labels: ['handoff-claude']
      }
    }
  });
  await invokeTool(gateway, 'label', 'claude-app', {
    id: 'hub-x',
    remove: ['dispatch']
  });
  assert.deepEqual(requests[1].body.patch, { remove_labels: ['dispatch'] });
  await assert.rejects(
    invokeTool(gateway, 'label', 'claude-app', {
      id: 'hub-x',
      add: ['dispatch']
    }),
    (error) =>
      error instanceof ToolError &&
      error.status === 400 &&
      /may not add dispatch/.test(error.message)
  );
  await assert.rejects(
    invokeTool(gateway, 'label', 'claude-app', { id: 'hub-x' }),
    (error) => error instanceof ToolError && error.status === 400
  );
  await assert.rejects(
    invokeTool(gateway, 'label', 'claude-app', {
      id: 'hub-x',
      add: ['bad label']
    })
  );
  assert.equal(requests.length, 2);
  await invokeTool(gateway, 'label', 'pro', { id: 'hub-x', add: ['dispatch'] });
  assert.equal(requests.length, 3);
});

test('a grant without gate or label gets neither, over HTTP or MCP', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'grant-'));
  const file = join(dir, 'automation.json');
  const reader = randomBytes(32).toString('hex');
  const writer = randomBytes(32).toString('hex');
  const planner = randomBytes(32).toString('hex');
  /** @param {string} key */
  const digest = (key) => createHash('sha256').update(key).digest('hex');
  await writeFile(file, '{}');
  await writeFile(
    join(dir, 'cli.json'),
    JSON.stringify({
      reader: {
        sha256: digest(reader),
        tools: [],
        grants: { garden: ['list', 'show', 'create'] }
      },
      planner: {
        sha256: digest(planner),
        tools: [],
        grants: { garden: ['show', 'create', 'dep_add'] }
      },
      writer: {
        sha256: digest(writer),
        tools: [],
        grants: { garden: ['gate', 'label'] }
      }
    })
  );
  /** @type {string[]} */
  const calls = [];
  const app = createAutomationApp(async () => assert.fail(), file);
  mountTasks(app, file, {
    name: 'garden',
    tools: ['list', 'show', 'gate', 'label', 'create', 'dep_add'],
    gateway: async (name, actor) => {
      calls.push(name + ':' + actor);
      if (name === 'show') throw new ToolError('absent', 404);
      return { id: 'hub-g1' };
    }
  });
  const server = createGatewayServer(app).listen(0, LOOPBACK);
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await rm(dir, { recursive: true, force: true });
  });
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  /**
   * @param {string} key
   * @param {string} path
   * @param {object} body
   */
  const post = (key, path, body) =>
    fetch('http://127.0.0.1:' + addr.port + path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer ' + key
      },
      body: JSON.stringify(body)
    });
  const gate = { blocks: 'hub-x', reason: decision };
  const label = { id: 'hub-x', add: ['handoff-codex'] };
  assert.equal((await post(reader, '/garden/tools/gate', gate)).status, 403);
  assert.equal((await post(reader, '/garden/tools/label', label)).status, 403);
  /**
   * @param {string} key
   * @param {string} method
   * @param {object} [params]
   */
  const rpc = async (key, method, params) =>
    await (
      await post(key, '/garden/mcp', {
        jsonrpc: '2.0',
        id: 1,
        method,
        params
      })
    ).json();
  /** @param {{tools: {name: string}[]}} result */
  const names = (result) => result.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names((await rpc(reader, 'tools/list')).result), [
    'activity',
    'create',
    'list',
    'show'
  ]);
  const refused = await rpc(reader, 'tools/call', {
    name: 'gate',
    arguments: gate
  });
  assert.equal(refused.result, undefined);
  assert.equal(refused.error.code, -32602);
  assert.match(refused.error.message, /gate not found/);
  assert.deepEqual(calls, []);
  assert.deepEqual(names((await rpc(writer, 'tools/list')).result), [
    'gate',
    'label'
  ]);
  const invalid = await rpc(writer, 'tools/call', {
    name: 'gate',
    arguments: { blocks: 'hub-x', reason: { kind: 'decision' } }
  });
  assert.equal(invalid.result.isError, true);
  assert.match(
    invalid.result.content[0].text,
    /^Give the owner a complete human gate\. .*question/
  );
  assert.deepEqual(calls, []);
  assert.equal(
    (await rpc(writer, 'tools/call', { name: 'gate', arguments: gate })).result
      .isError,
    undefined
  );
  assert.equal((await post(writer, '/garden/tools/label', label)).status, 200);
  assert.deepEqual(calls, ['gate:writer', 'label:writer']);
  const batch = {
    name: 'create_batch',
    arguments: {
      idempotency_key: 'one',
      items: [{ key: 'alpha', title: 'Work' }]
    }
  };
  assert.equal((await rpc(reader, 'tools/call', batch)).error.code, -32602);
  const reply = await rpc(planner, 'tools/call', batch);
  assert.match(JSON.parse(reply.result.content[0].text).ids.alpha, /^garden-/);
  assert.deepEqual(calls.slice(2), ['show:planner', 'create_batch:planner']);
  const snapshot = await rpc(reader, 'tools/call', {
    name: 'activity',
    arguments: {}
  });
  assert.equal(
    JSON.parse(snapshot.result.content[0].text).ready.unavailable,
    'not_granted'
  );
  assert.deepEqual(calls.slice(4), ['list:reader', 'list:reader']);
  assert.equal(
    (await rpc(writer, 'tools/call', { name: 'activity', arguments: {} })).error
      .code,
    -32602
  );
});

test('bare ids point to the granted show tool for each task prefix', () => {
  const spaces = ['work', 'garden', 'private'].map((name) => ({
    name,
    tools: ['show', 'list'],
    gateway: async () => assert.fail()
  }));
  const instructions = spaceInstructions(spaces, {
    work: ['show'],
    garden: ['show'],
    private: ['list']
  });
  assert.match(instructions, /hub-x1y2z.*work__show/);
  assert.match(instructions, /garden-x1y2z.*garden__show/);
  assert.doesNotMatch(instructions, /private/);
});

test('an agent handed only a task id is told to show it', async (t) => {
  // hub-39zd9.9: an agent given a bare id searched GitHub and Linear instead.
  const dir = await mkdtemp(join(tmpdir(), 'bare-id-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'automation.json');
  const key = randomBytes(32).toString('hex');
  await writeFile(file, '{}');
  await writeFile(
    join(dir, 'cli.json'),
    JSON.stringify({
      reader: {
        sha256: createHash('sha256').update(key).digest('hex'),
        tools: [],
        grants: { garden: ['list', 'show'] }
      }
    })
  );
  const app = createAutomationApp(async () => assert.fail(), file);
  mountTasks(app, file, {
    name: 'garden',
    tools: ['list', 'show'],
    gateway: async () => assert.fail()
  });
  const server = createGatewayServer(app).listen(0, LOOPBACK);
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  const base = 'http://127.0.0.1:' + addr.port + '/garden';
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Authorization: 'Bearer ' + key
  };
  /**
   * @param {string} method
   * @param {object} [params]
   */
  const rpc = async (method, params) =>
    (
      await (
        await fetch(base + '/mcp', {
          method: 'POST',
          headers,
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
        })
      ).json()
    ).result;
  const { instructions } = await rpc('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' }
  });
  /** @param {{tools: {name: string, description: string}[]}} listed */
  const show = (listed) =>
    listed.tools.find((tool) => tool.name === 'show')?.description ?? '';
  const shape = taskIdShape('garden');
  assert.ok(shape.includes('garden-x1y2z'));
  for (const text of [
    instructions,
    show(await rpc('tools/list')),
    show(await (await fetch(base + '/tools', { headers })).json())
  ]) {
    assert.ok(
      text.includes(shape),
      'Describe a task id with taskIdShape from hub/tools.js, its one definition.'
    );
    assert.match(text, /only a task id means: read that task with the show/);
  }
  // The shape it names is one the show tool accepts, child ids included.
  for (const id of shape.match(/garden-[a-z\d.]*[a-z\d]/g) ?? [])
    assert.deepEqual(
      await invokeTool(async () => id, 'show', 'reader', { id }),
      id
    );
  assert.equal(shape.match(/garden-[a-z\d.]*[a-z\d]/g)?.length, 2);
});

test('the create tool states only the rules the hub policy enforces', async (t) => {
  // Principle: policy.json is the one owner of workflow rules (hub-0fyi.54).
  const dir = await mkdtemp(join(tmpdir(), 'guidance-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'automation.json');
  const key = randomBytes(32).toString('hex');
  await writeFile(file, '{}');
  await writeFile(join(dir, 'token'), 'internal');
  await writeFile(
    join(dir, 'cli.json'),
    JSON.stringify({
      writer: {
        sha256: createHash('sha256').update(key).digest('hex'),
        tools: [],
        grants: { garden: ['create', 'list'] }
      }
    })
  );
  const policyFile = join(dir, 'policy.json');
  const app = createAutomationApp(async () => assert.fail(), file);
  mountTasks(app, file, {
    name: 'garden',
    tools: ['create', 'list'],
    // No core is reached: only descriptions are read.
    gateway: createGateway(join(dir, 'token'), 'workspace', 1, policyFile)
  });
  const server = createGatewayServer(app).listen(0, LOOPBACK);
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  const base = 'http://127.0.0.1:' + addr.port + '/garden';
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Authorization: 'Bearer ' + key
  };
  /** @param {{tools: {name: string, description: string}[]}} listed */
  const create = (listed) =>
    listed.tools.find((tool) => tool.name === 'create')?.description ?? '';
  /** The create description over MCP and over the HTTP tool index. */
  const descriptions = async () => [
    create(
      (
        await (
          await fetch(base + '/mcp', {
            method: 'POST',
            headers,
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/list'
            })
          })
        ).json()
      ).result
    ),
    create(await (await fetch(base + '/tools', { headers })).json())
  ];
  const neutral = async () => {
    for (const description of await descriptions())
      assert.equal(
        description,
        'Create a Beads issue.',
        'The create tool states a rule policy.json does not enforce. Take create rules from createRules(policy) in policy.js only.'
      );
  };
  await neutral();

  const policy = { require_acceptance: true, projects: ['repo:*'] };
  await writeFile(policyFile, JSON.stringify(policy));
  // Each rule is stated in the words the gateway refuses a create with.
  const noAcceptance = refusal(policy, 'issues.create', {
    title: 't',
    labels: ['repo:a']
  });
  const noProject = refusal(policy, 'issues.create', {
    title: 't',
    acceptance_criteria: 'done when'
  });
  const label = projectLabelRule(policy.projects);
  assert.ok(noAcceptance && noProject?.includes(label));
  for (const description of await descriptions()) {
    assert.ok(description.startsWith('Create a Beads issue. '));
    assert.ok(description.includes(noAcceptance), description);
    assert.ok(description.includes(label), description);
  }

  // A rule the operator removes stops being stated, with no restart.
  await writeFile(policyFile, '{}');
  await neutral();
});

test('create requires up front what the space policy refuses a create without (hub-k003g)', async (t) => {
  const { gateway } = await core(
    t,
    '{"require_acceptance":true,"projects":["repo:*","personal"]}'
  );
  const [create] = toolIndex(['create'], {}, await toolSchemas(gateway));
  const schema = /** @type {any} */ (create.inputSchema);
  assert.deepEqual(
    [...schema.required].sort(),
    ['acceptance_criteria', 'labels', 'title'],
    'The create schema must mark what policy.json requires, or clients learn it one refusal at a time.'
  );
  assert.match(schema.properties.labels.description, /repo:\*, personal/);
  const { gateway: open } = await core(t);
  const [plain] = toolIndex(['create'], {}, await toolSchemas(open));
  assert.deepEqual(/** @type {any} */ (plain.inputSchema).required, ['title']);
});

test('a write returns the revision the next update needs (hub-i781l)', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'revision-'));
  /** @type {string[]} */
  const seen = [];
  let current = 't';
  /** @type {string | undefined} */
  let acceptance_criteria;
  const server = createServer(async (request, response) => {
    request.resume();
    await once(request, 'end');
    seen.push(request.method + ' ' + request.url);
    response.setHeader('content-type', 'application/json');
    response.end(
      request.method === 'GET'
        ? JSON.stringify({
            id: 'hub-g1',
            revision: '7',
            title: current,
            acceptance_criteria
          })
        : '{"id":"hub-g1","title":"t"}'
    );
  }).listen(0, '127.0.0.1');
  t.after(async () => {
    server.close();
    await rm(directory, { force: true, recursive: true });
  });
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object');
  await writeFile(join(directory, 'token'), 'internal');
  const gateway = createGateway(
    join(directory, 'token'),
    'workspace',
    address.port
  );
  const created = await invokeTool(gateway, 'create', 'pro', { title: 't' });
  assert.deepEqual(created, { id: 'hub-g1', title: 't', revision: '7' });
  assert.deepEqual(seen, [
    'POST /v0/beads/issues',
    'GET /v0/beads/issues/hub-g1'
  ]);
  // A concurrent criteria edit alone must also withhold the new revision.
  acceptance_criteria = 'Another editor changed the requirement';
  assert.deepEqual(await invokeTool(gateway, 'create', 'pro', { title: 't' }), {
    id: 'hub-g1',
    title: 't'
  });
  acceptance_criteria = undefined;
  // Someone else retitled it between the write and the read, possibly in the
  // same second: no revision, so the caller's next update cannot overwrite a
  // title it never saw.
  current = 'theirs';
  assert.deepEqual(await invokeTool(gateway, 'create', 'pro', { title: 't' }), {
    id: 'hub-g1',
    title: 't'
  });
});

test('update omits unchanged criteria and refuses empty or oversized replacements before writing', async (t) => {
  const { gateway, requests } = await core(t, '{"require_acceptance":true}');
  const args = { id: 'hub-g1', expected_version: '7', title: 'Legacy edit' };
  for (const acceptance_criteria of ['', '  \n', null, 'a'.repeat(16001)]) {
    await assert.rejects(
      invokeTool(gateway, 'update', 'pro', { ...args, acceptance_criteria }),
      /acceptance_criteria/
    );
  }
  assert.equal(requests.length, 0);
  await invokeTool(gateway, 'update', 'pro', args);
  assert.deepEqual(requests[0].body.patch, { title: args.title });
  const acceptance_criteria = 'Save and reopen the edited record';
  await invokeTool(gateway, 'update', 'pro', {
    id: args.id,
    expected_version: '7',
    acceptance_criteria
  });
  assert.deepEqual(
    requests.filter((r) => r.method === 'PATCH').at(-1)?.body.patch,
    { acceptance_criteria }
  );
});

test('agent edits and closes stop at a transferred claim even with the latest revision', async (t) => {
  const { gateway, requests } = await core(t);
  for (const name of /** @type {const} */ (['update', 'close', 'label'])) {
    const args =
      name === 'update'
        ? { title: 'replace', expected_version: '7' }
        : name === 'label'
          ? { add: ['ops'] }
          : {};
    await assert.rejects(
      invokeTool(gateway, name, 'old', { id: 'hub-held', ...args }),
      (error) => error instanceof ToolError && error.status === 409
    );
  }
  assert.equal(requests.length, 0);
  await invokeTool(gateway, 'update', 'current', {
    id: 'hub-held',
    title: 'edit',
    expected_version: '6'
  });
  assert.equal(requests[0].body.expected_version, '6');
  assert.equal(requests[0].body.expected_assignee, 'current');
});

test('a holder\u2019s comment or update renews its lease; a refused renewal does not fail the write (hub-yse68)', async (t) => {
  const { gateway, requests } = await core(t);
  await invokeTool(gateway, 'comment', 'pro', { id: 'hub-held', text: 'x' });
  assert.deepEqual(
    requests.map((r) => `${r.method} ${r.url}`),
    [
      'POST /v0/beads/issues/hub-held/comments',
      'POST /v0/beads/issues/hub-held:heartbeat'
    ]
  );
  assert.equal(requests[1].body.actor, 'pro');
  // A claim, a heartbeat or a read never renews by itself.
  requests.length = 0;
  await invokeTool(gateway, 'claim', 'pro', { id: 'hub-held' });
  assert.deepEqual(
    requests.map((r) => r.url),
    ['/v0/beads/issues/hub-held:claim']
  );
});

test('a failed lease renewal leaves the comment result intact (hub-yse68)', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'renew-'));
  const server = createServer(async (request, response) => {
    request.resume();
    await once(request, 'end');
    response.setHeader('content-type', 'application/json');
    if (request.url?.endsWith(':heartbeat')) {
      response.statusCode = 409;
      response.end('{}');
    } else response.end('{"id":"hub-x"}');
  }).listen(0, '127.0.0.1');
  t.after(async () => {
    server.close();
    await rm(directory, { force: true, recursive: true });
  });
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object');
  await writeFile(join(directory, 'token'), 'internal');
  const gateway = createGateway(
    join(directory, 'token'),
    'workspace',
    address.port
  );
  assert.deepEqual(
    await invokeTool(gateway, 'comment', 'pro', { id: 'hub-x', text: 'x' }),
    { id: 'hub-x' }
  );
});

test('a refused close names its cause, and an over-long reason is caught first (hub-tac11)', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'refused-'));
  let posts = 0;
  const server = createServer(async (request, response) => {
    request.resume();
    await once(request, 'end');
    response.setHeader('content-type', 'application/json');
    if (request.method === 'GET') {
      response.end('{"id":"hub-c1","status":"open","revision":"7"}');
      return;
    }
    posts++;
    response.statusCode = posts === 1 ? 400 : 500;
    response.end(
      JSON.stringify({
        code: posts === 1 ? 'invalid_argument' : 'internal',
        detail:
          posts === 1 ? 'the issue\n is a template' : 'dolt: secret dsn here'
      })
    );
  }).listen(0, '127.0.0.1');
  t.after(async () => {
    server.close();
    await rm(directory, { force: true, recursive: true });
  });
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object');
  await writeFile(join(directory, 'token'), 'internal');
  const gateway = createGateway(
    join(directory, 'token'),
    'workspace',
    address.port
  );
  await assert.rejects(
    invokeTool(gateway, 'close', 'pro', {
      id: 'hub-c1',
      reason: 'x'.repeat(256)
    }),
    /at most 255 characters/
  );
  await assert.rejects(
    invokeTool(gateway, 'close', 'pro', {
      id: 'hub-c1',
      reason: 'Go (answered by owner)'
    }),
    /Only the owner page signs an answer/
  );
  assert.equal(posts, 0, 'nothing was sent for either refused reason');
  await assert.rejects(
    invokeTool(gateway, 'close', 'pro', { id: 'hub-c1', reason: 'done' }),
    (error) =>
      error instanceof ToolError &&
      error.message === 'Beads returned HTTP 400: the issue is a template'
  );
  await assert.rejects(
    invokeTool(gateway, 'close', 'pro', { id: 'hub-c1', reason: 'done' }),
    (error) =>
      error instanceof ToolError && error.message === 'Beads returned HTTP 500'
  );
});

test('claim guidance names only granted renewal paths', () => {
  for (const write of ['comment', 'update']) {
    const [claim] = toolIndex(['claim', write]);
    assert.ok(claim.description.includes('via ' + write + ' attempts renewal'));
    assert.doesNotMatch(claim.description, /with show|Use heartbeat/);
    assert.match(claim.description, /last confirmed expiry/);
  }
});

test('list passes closure windows and brief through with the paging cursor', async () => {
  const args = {
    status: 'closed',
    closed_after: '2026-01-01T00:00:00Z',
    closed_before: '2026-02-01T00:00:00Z',
    brief: true,
    limit: 10,
    cursor: 'page-two'
  };
  await invokeTool(
    async (name, actor, request) => {
      assert.equal(name, 'list');
      assert.equal(actor, 'reader');
      assert.deepEqual(request, {
        method: 'GET',
        path: '/issues',
        params: { ...args, brief: 'true' }
      });
      return { items: [] };
    },
    'list',
    'reader',
    args
  );
});

test('work__ready opts into brief rows without changing truncation or show', async (t) => {
  const rows = Array.from({ length: 5 }, (_, i) => ({
    id: 'hub-test' + i,
    title: 'Task ' + i,
    priority: i,
    labels: ['repo:dibs', 'queue']
  }));
  const detail = { description: 'd'.repeat(2500), notes: 'n'.repeat(1000) };
  const full = rows.map((row) => ({ ...row, ...detail }));
  const tools = ['ready', 'show'];
  /** @type {import('./tools.js').Gateway} */
  const gateway = async (name, actor, { path, params }) => {
    if (path === '/issues/hub-test0') return full[0];
    assert.equal(path, '/ready');
    assert.deepEqual(params?.label, ['repo:dibs']);
    assert.equal(params?.limit, 5);
    return {
      items: params?.brief === 'true' ? rows : full,
      has_more: !params?.label_any
    };
  };
  const app = createGatewayApp();
  app.post('/mcp', (req, res) =>
    serveMcp(req, res, (server) =>
      registerSpaces(server, [{ name: 'work', tools, gateway }], 'reader', {
        work: tools
      })
    )
  );
  const server = createGatewayServer(app).listen(0, LOOPBACK);
  t.after(() => {
    server.close();
  });
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  /** @param {string} name
   * @param {object} args */
  const call = async (name, args) => {
    const reply = await fetch('http://127.0.0.1:' + addr.port + '/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args }
      })
    });
    const { result } = await reply.json();
    assert.ok(!result.isError, result.content[0].text);
    return result.content[0].text;
  };
  const args = { label: ['repo:dibs'], limit: 5 };
  const original = await call('work__ready', args);
  assert.deepEqual(JSON.parse(original), { items: full, has_more: true });
  assert.equal(await call('work__ready', { ...args, brief: false }), original);
  const brief = await call('work__ready', { ...args, brief: true });
  assert.deepEqual(JSON.parse(brief), { items: rows, has_more: true });
  assert.ok(brief.length < original.length / 10);
  // An exact fit is a full page too. Only core knows whether another row exists.
  const exact = await call('work__ready', {
    ...args,
    label_any: ['queue'],
    brief: true
  });
  assert.deepEqual(JSON.parse(exact), { items: rows, has_more: false });
  assert.deepEqual(
    JSON.parse(await call('work__show', { id: rows[0].id })),
    full[0]
  );
});
