import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAutomationApp, mountTasks } from './automation.js';
import { LOOPBACK, createGatewayServer } from './http.js';
import { definition, loadSpaces, spaceName } from './spaces.js';
import { invokeTool, toolGuidance, toolIndex } from './tools.js';

test('space configuration rejects aliasing, invalid tools and reserved routes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'spaces-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = randomUUID();
  const dir = join(root, 'spaces', 'garden');
  /**
   * @param {string} path
   * @param {string} database
   * @param {string} id
   */
  async function metadata(path, database, id) {
    await mkdir(join(path, '.beads'), { recursive: true });
    await writeFile(
      join(path, '.beads/metadata.json'),
      JSON.stringify({
        project_id: id,
        dolt_database: database,
        dolt_mode: 'server',
        dolt_server_port: 18130
      })
    );
  }
  await metadata(join(root, 'workspace'), 'beads_hub', project);
  await metadata(dir, 'beads_space_garden', project);
  await writeFile(
    join(dir, 'space.json'),
    JSON.stringify({ port: 18201, tools: ['list'] })
  );
  await writeFile(join(dir, 'port.env'), 'PORT=18201');
  const load = () => loadSpaces(root, root, true);
  await assert.rejects(load, /Duplicate/);
  await metadata(dir, 'beads_hub', randomUUID());
  await assert.rejects(load);
  await metadata(dir, 'beads_space_garden', randomUUID());
  const { spaces } = await load();
  const [work, garden] = spaces.map((s) => s.gateway);
  const description = async (gateway = garden) =>
    toolIndex(['gate'], await toolGuidance(gateway))[0].description;
  const original = await description();
  assert.match(original, /irreversible_risk/);
  const file = join(root, 'space-garden-policy.json');
  await writeFile(
    file,
    JSON.stringify({
      human_gate: {
        rule: 'Ask plainly.',
        schema: {
          type: 'object',
          required: ['ask'],
          properties: { ask: { type: 'string' } }
        },
        examples: [{ ask: 'Water now?' }]
      }
    })
  );
  const custom = await description();
  assert.match(custom, /Ask plainly/);
  assert.match(custom, /Water now/);
  assert.doesNotMatch(custom, /irreversible_risk/);
  await assert.rejects(
    invokeTool(garden, 'gate', 'actor', {
      blocks: 'garden-1',
      reason: 'invalid'
    }),
    /Ask plainly/
  );
  await writeFile(file, JSON.stringify({ human_gate: false }));
  assert.match(await description(), /plain-text/);
  assert.equal(await description(work), original);

  assert.deepEqual(
    spaces.map((s) => s.name),
    ['work', 'garden']
  );
  assert.deepEqual(spaces[1].tools, ['list']);
  // A pre-spaces registry must not give an ordinary space its private routes.
  await metadata(join(root, 'household'), 'beads_household', randomUUID());
  await writeFile(join(root, 'household.json'), '{}');
  await writeFile(
    join(dir, 'space.json'),
    JSON.stringify({ port: 18201, tools: ['list_items'] })
  );
  const combined = (await load()).spaces;
  assert.deepEqual(
    combined.map((s) => s.name),
    ['work', 'household', 'garden']
  );
  assert.deepEqual(
    (await loadSpaces(root, root, false)).spaces.map((s) => s.name),
    ['work']
  );
  await writeFile(join(dir, 'port.env'), 'PORT=18131');
  await assert.rejects(load, /port mismatch/);
  for (const name of [
    'work',
    'household',
    '../hub',
    'constructor',
    'admin',
    'enroll'
  ])
    assert(!spaceName.safeParse(name).success);
  for (const tools of [[], ['delete'], ['list', 'list']])
    assert(!definition.safeParse({ port: 18200, tools }).success);
});

test('space tool ceiling applies even to a broader saved grant', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'grant-'));
  const file = join(dir, 'automation.json');
  const key = randomBytes(32).toString('hex');
  await writeFile(file, '{}');
  await writeFile(
    join(dir, 'cli.json'),
    JSON.stringify({
      viewer: {
        sha256: createHash('sha256').update(key).digest('hex'),
        tools: [],
        grants: { garden: ['list', 'create'] }
      }
    })
  );
  const app = createAutomationApp(async () => assert.fail(), file);
  mountTasks(app, file, {
    name: 'garden',
    tools: ['list', 'ready'],
    gateway: async (name, actor) => ({ name, actor })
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
   * @param {string} path
   * @param {object} [body]
   */
  const post = (path, body = {}) =>
    fetch('http://127.0.0.1:' + addr.port + path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer ' + key
      },
      body: JSON.stringify(body)
    });
  assert.deepEqual(await (await post('/garden/tools/list')).json(), {
    name: 'list',
    actor: 'viewer'
  });
  assert.equal((await post('/garden/tools/create')).status, 403);
  assert.equal((await post('/garden/tools/ready')).status, 403);
  assert.equal((await post('/tools/list')).status, 401);
  const result = await (
    await post('/garden/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })
  ).json();
  assert.deepEqual(
    result.result.tools
      .map(/** @param {{name:string}} tool */ (tool) => tool.name)
      .sort(),
    ['activity', 'list']
  );
  const summary = await (
    await post('/garden/mcp', {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'activity', arguments: {} }
    })
  ).json();
  assert.equal(
    JSON.parse(summary.result.content[0].text).ready.unavailable,
    'not_granted'
  );
});
