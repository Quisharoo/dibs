import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { mountCli, mountSpaceCli, spaceScopes } from './cli.js';
import { enrollment, identityRoute } from './enroll.js';
import { LOOPBACK, createGatewayApp, createGatewayServer } from './http.js';

/** @param {string} token */
const digest = (token) => createHash('sha256').update(token).digest('hex');

/**
 * A gateway with the work CLI and a `house` space. `desk` may use ready and
 * create in house (and dep_add, which house does not offer); `lamp` has no
 * house grant.
 *
 * @param {import('node:test').TestContext} t
 */
async function hub(t) {
  const directory = await mkdtemp(join(tmpdir(), 'space-cli-'));
  const desk = randomBytes(32).toString('hex');
  const lamp = randomBytes(32).toString('hex');
  const app = randomBytes(32).toString('hex');
  await writeFile(
    join(directory, 'cli.json'),
    JSON.stringify({
      desk: {
        sha256: digest(desk),
        tools: ['context', 'ready.list', 'issues.create'],
        grants: { house: ['ready', 'create', 'dep_add'] }
      },
      lamp: { sha256: digest(lamp), tools: ['context', 'ready.list'] },
      // App and agent keys share the registry but hold no CLI tools.
      app: { sha256: digest(app), tools: [], grants: { house: ['ready'] } }
    })
  );
  await writeFile(join(directory, 'gateway-token'), 'work-internal');
  await writeFile(join(directory, 'space-house-token'), 'house-internal');
  await writeFile(
    join(directory, 'policy.json'),
    JSON.stringify({ require_acceptance: true })
  );
  /** @type {{url: string, token: string|null, project: string|null, body: any}[]} */
  const calls = [];
  /** @type {typeof fetch} */
  const send = async (url, init) => {
    const headers = new Headers(init?.headers);
    calls.push({
      url: String(url),
      token: headers.get('Authorization'),
      project: headers.get('Bd-Project-Id'),
      body: init?.body ? JSON.parse(String(init.body)) : undefined
    });
    return Response.json({ ok: true });
  };
  const gateway = createGatewayApp();
  gateway.locals.coreVersion = '1.4.0';
  mountCli(gateway, directory, 'work-project', send);
  mountSpaceCli(
    gateway,
    directory,
    {
      name: 'house',
      project: 'house-project',
      core: 'http://127.0.0.1:18201',
      token: join(directory, 'space-house-token'),
      tools: ['list', 'show', 'ready', 'create', 'close']
    },
    send
  );
  identityRoute(gateway, directory, 'work-project', [
    { name: 'house', tools: ['ready', 'create'] },
    { name: 'garden', tools: ['ready'] }
  ]);
  const server = createGatewayServer(gateway).listen(0, LOOPBACK);
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await rm(directory, { force: true, recursive: true });
  });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  /**
   * @param {string} path
   * @param {string} token
   * @param {{method?: string, body?: object, project?: string}} [options]
   */
  const call = async (path, token, options = {}) => {
    const response = await fetch('http://127.0.0.1:' + address.port + path, {
      method: options.method ?? 'GET',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        ...(options.project ? { 'Bd-Project-Id': options.project } : {})
      },
      body: options.body ? JSON.stringify(options.body) : undefined
    });
    return { status: response.status, text: await response.text() };
  };
  return { call, calls, desk, lamp, app, directory };
}

test('an attention tick is stored with the authenticated machine and no text', async (t) => {
  const { call, desk, directory } = await hub(t);
  const tick = '/attention?tool=claude&kind=reply&session=0123456789abcdef';
  assert.equal((await call(tick, desk, { method: 'POST' })).status, 204);
  assert.equal(
    (await call(tick, 'f'.repeat(64), { method: 'POST' })).status,
    401
  );
  for (const bad of [
    '/attention?tool=claude&kind=reply&session=0123456789abcdef&prompt=hi',
    '/attention?tool=other&kind=reply&session=0123456789abcdef',
    '/attention?tool=claude&kind=reply&session=short'
  ]) {
    assert.equal((await call(bad, desk, { method: 'POST' })).status, 400, bad);
  }
  const lines = (await readFile(join(directory, 'attention.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.deepEqual(Object.keys(lines[0]).sort(), [
    'actor',
    'kind',
    'session',
    'tool',
    'ts'
  ]);
  assert.equal(lines[0].kind, 'reply');
  assert.match(lines[0].actor, /\S/);
});

test('a space grant reaches only that space core, with its token and project', async (t) => {
  const { call, calls, desk } = await hub(t);

  const ready = await call('/house/v0/beads/ready?limit=1', desk, {
    project: 'house-project'
  });

  assert.equal(ready.status, 200, ready.text);
  assert.deepEqual(calls, [
    {
      url: 'http://127.0.0.1:18201/v0/beads/ready?limit=1',
      token: 'Bearer house-internal',
      project: 'house-project',
      body: undefined
    }
  ]);
  const work = await call('/v0/beads/ready', desk);
  assert.equal(work.status, 200, work.text);
  assert.equal(calls[1].url, 'http://127.0.0.1:18131/v0/beads/ready');
  assert.equal(calls[1].token, 'Bearer work-internal');
});

test('a space refuses operations outside the grant, naming the grant command', async (t) => {
  const { call, calls, desk, lamp } = await hub(t);

  const show = await call('/house/v0/beads/issues/house-1', desk);
  assert.equal(show.status, 403);
  assert.match(show.text, /hub\/grant-space\.sh desk house/);

  // Granted, but the space does not offer it.
  const dep = await call('/house/v0/beads/dependencies:add', desk, {
    method: 'POST',
    body: { issue_id: 'house-1', depends_on_id: 'house-2' }
  });
  assert.equal(dep.status, 403);

  const ungranted = await call('/house/v0/beads/context', lamp);
  assert.equal(ungranted.status, 403);
  assert.match(ungranted.text, /hub\/grant-space\.sh lamp house/);
  assert.equal(calls.length, 0);
});

test('a space refuses the work project, a bad credential and app keys', async (t) => {
  const { call, calls, desk, app } = await hub(t);

  // An app's space grant is for its tool routes, not the native CLI.
  assert.equal((await call('/house/v0/beads/ready', app)).status, 401);
  const mismatch = await call('/house/v0/beads/ready', desk, {
    project: 'work-project'
  });
  assert.equal(mismatch.status, 400);
  const stranger = await call(
    '/house/v0/beads/ready',
    randomBytes(32).toString('hex')
  );
  assert.equal(stranger.status, 401);
  assert.equal(calls.length, 0);
});

test('space writes carry the machine as actor and skip the work write policy', async (t) => {
  const { call, calls, desk } = await hub(t);

  const work = await call('/v0/beads/issues', desk, {
    method: 'POST',
    body: { title: 'Fix tap', actor: 'someone' }
  });
  assert.equal(work.status, 400, 'The work policy still requires acceptance');

  const house = await call('/house/v0/beads/issues', desk, {
    method: 'POST',
    body: { title: 'Fix tap', actor: 'someone' }
  });
  assert.equal(house.status, 200, house.text);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:18201/v0/beads/issues');
  assert.equal(calls[0].body.actor, 'desk');
});

test('identity version 3 lists each space and whether the machine may use it', async (t) => {
  const { call, desk, lamp } = await hub(t);

  const granted = await call('/identity?versions=3&client=x', desk);
  assert.equal(granted.status, 200);
  assert.match(granted.text, / space=house:yes space=garden:no core=1\.4\.0 /);
  const none = await call('/identity?versions=3&client=x', lamp);
  assert.match(none.text, / space=house:no space=garden:no core=/);
  const old = await call('/identity?versions=2&client=x', desk);
  assert.doesNotMatch(old.text, /space=/);
  // This hub has no enrollment, so no owner page to name to a client asking.
  const asked = await call('/identity?versions=3&owner=1&client=x', desk);
  assert.doesNotMatch(asked.text, /owner=/);
});

test('space scopes are the grant capped by the space, plus the startup reads', () => {
  assert.deepEqual(spaceScopes(undefined, ['ready']), []);
  assert.deepEqual(spaceScopes(['close'], ['ready']), []);
  assert.deepEqual(spaceScopes(['ready', 'close'], ['ready']), [
    'context',
    'config.list',
    'config.get',
    'ready.list',
    'ready.count'
  ]);
});

test('the public installer listener serves the same space routes and list', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'space-public-'));
  const desk = randomBytes(32).toString('hex');
  await writeFile(
    join(directory, 'cli.json'),
    JSON.stringify({
      desk: {
        sha256: digest(desk),
        tools: ['context', 'ready.list'],
        grants: { house: ['ready'] }
      }
    })
  );
  await writeFile(join(directory, 'space-house-token'), 'house-internal');
  /** @type {string[]} */
  const seen = [];
  const core = createServer((req, res) => {
    seen.push(req.url + ' ' + req.headers.authorization);
    res.setHeader('content-type', 'application/json');
    res.end('{"items":[]}');
  }).listen(0, LOOPBACK);
  await once(core, 'listening');
  const coreAddress = core.address();
  assert.ok(coreAddress && typeof coreAddress === 'object');
  const privateApp = createGatewayApp();
  privateApp.locals.coreVersion = '1.4.0';
  const app = enrollment(
    privateApp,
    directory,
    'work-project',
    { host: 'hub.example.test', owner: 'owner' },
    Date.now,
    undefined,
    [
      {
        name: 'house',
        project: 'house-project',
        core: 'http://' + LOOPBACK + ':' + coreAddress.port,
        token: join(directory, 'space-house-token'),
        tools: ['ready']
      }
    ]
  );
  const server = createGatewayServer(app).listen(0, LOOPBACK);
  t.after(async () => {
    for (const s of [server, core]) {
      s.close();
      s.closeAllConnections();
    }
    await rm(directory, { force: true, recursive: true });
  });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  /** @param {string} path */
  const get = (path) =>
    fetch('http://' + LOOPBACK + ':' + address.port + path, {
      headers: { Authorization: 'Bearer ' + desk }
    });

  const ready = await get('/house/v0/beads/ready?limit=1');
  assert.equal(ready.status, 200, await ready.clone().text());
  assert.deepEqual(seen, ['/v0/beads/ready?limit=1 Bearer house-internal']);
  const identity = await (await get('/identity?versions=3&client=x')).text();
  assert.match(identity, / space=house:yes core=1\.4\.0 /);
});

test('a custom space gate policy applies only there and reloads', async (t) => {
  const { call, desk, directory } = await hub(t);
  const post = (prefix = '') =>
    call(prefix + '/v0/beads/issues', desk, {
      method: 'POST',
      body: {
        issue_type: 'gate',
        await_type: 'human',
        description: 'plain words'
      }
    });
  const file = join(directory, 'space-house-policy.json');
  assert.equal((await post('/house')).status, 200);
  await writeFile(file, JSON.stringify({ human_gate: false }));
  assert.equal((await post('/house')).status, 200);
  assert.equal((await post()).status, 400);
  await writeFile(file, '{}');
  assert.equal((await post('/house')).status, 400);
  await writeFile(file, '{');
  const invalid = await post('/house');
  assert.equal(invalid.status, 503);
  assert.ok(invalid.text.includes('space-house-policy.json'));
});

test('activity stays within the selected Space and requires list access', async (t) => {
  const { call, calls, desk, directory } = await hub(t);
  const path = '/house/v0/beads/activity';
  assert.equal((await call(path, desk)).status, 403);
  assert.equal(calls.length, 0);
  const file = join(directory, 'cli.json');
  const registry = JSON.parse(await readFile(file, 'utf8'));
  registry.desk.grants.house = ['list'];
  await writeFile(file, JSON.stringify(registry));
  for (const bad of [
    '?limit=1',
    '?label=',
    '?label_any=bad%20label',
    '?' + 'label=a&'.repeat(21)
  ]) {
    assert.equal((await call(path + bad, desk)).status, 400);
  }
  assert.equal(calls.length, 0);
  const result = await call(
    path + '?label=a&label=b&label_any=repo%3Aone',
    desk
  );
  assert.equal(result.status, 200);
  assert.equal(JSON.parse(result.text).ready.unavailable, 'not_granted');
  assert.equal(calls.length, 2);
  for (const entry of calls) {
    assert.equal(entry.project, 'house-project');
    assert.equal(entry.token, 'Bearer house-internal');
    assert.match(entry.url, /18201\/v0\/beads\/issues\?/);
    const params = new URL(entry.url).searchParams;
    assert.deepEqual(params.getAll('label'), ['a', 'b']);
    assert.deepEqual(params.getAll('label_any'), ['repo:one']);
  }
});
