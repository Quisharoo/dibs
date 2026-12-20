import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { RELEASE_ANY, mountCli } from './cli.js';
import { LOOPBACK, createGatewayApp, createGatewayServer } from './http.js';

test('native CLI gateway enforces registry, route, actor, project and lease boundaries', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cli-'));
  const file = join(directory, 'cli.json');
  const token = randomBytes(32).toString('hex');
  const sha256 = createHash('sha256').update(token).digest('hex');
  const prior = randomBytes(32).toString('hex');
  const previous_sha256 = createHash('sha256').update(prior).digest('hex');
  const tools = [
    'context',
    'events.watch',
    'blocked.list',
    'issues.list',
    'issues.create',
    'issues.addComment',
    'issues.claim',
    'issues.heartbeat',
    'issues.update',
    'issues.batchCreate',
    'issues.batchApply',
    'issues.claimNext',
    'issues.release',
    'issues.batchClose',
    'issues.delete',
    'issues.sweep'
  ];
  await writeFile(
    file,
    JSON.stringify({
      desk: {
        previous_sha256,
        sha256,
        tools,
        holders: { 'job-1': 'desk/shell/previous' }
      }
    })
  );
  await writeFile(join(directory, 'gateway-token'), 'internal');
  const app = createGatewayApp();
  const policies = ['policy.unknown'];
  let hits = 0;
  mountCli(app, directory, 'workspace', async (url, init) => {
    hits++;
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('Authorization'), 'Bearer internal');
    assert.equal(headers.get('Bd-Project-Id'), 'workspace');
    assert.equal(headers.has('X-Actor'), false);
    if (String(url).endsWith('/events:watch'))
      return new Response('data: ok\n\n', {
        headers: { 'content-type': 'text/event-stream' }
      });
    if (String(url).endsWith('/context'))
      return Response.json({
        capabilities: [
          ...tools.slice(1),
          'project.enforce',
          ...policies,
          'issues.close',
          'issues.create.gates',
          'issues.close.gates',
          'issues.arrivalSeq'
        ]
      });
    if (init?.method === 'GET' && String(url).endsWith('/issues/job-1'))
      return Response.json({ id: 'job-1', status: 'open', revision: '7' });
    if (init?.method === 'PATCH' && !String(init.body).includes('"claim"'))
      return Response.json({ code: 'stale' }, { status: 409 });
    return Response.json({ url, body: JSON.parse(String(init?.body ?? '{}')) });
  });
  const server = createGatewayServer(app).listen(0, LOOPBACK);
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await rm(directory, { force: true, recursive: true });
  });
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  /** @param {string} path */
  const call = (
    path,
    method = 'POST',
    credential = token,
    project = 'workspace',
    body = '{"Actor":"fake","actor":"other","author":"other","text":"note"}'
  ) =>
    fetch('http://' + LOOPBACK + ':' + addr.port + '/v0/beads/' + path, {
      method,
      headers: {
        Authorization: 'Bearer ' + credential,
        'Bd-Project-Id': project,
        'X-Actor': 'fake'
      },
      body: method === 'GET' ? undefined : body
    });
  assert.equal((await call('issues', 'POST', 'bad')).status, 401);
  assert.match(
    (await (await call('issues/job-1:close')).json()).detail,
    /owner.*issues.close/
  );
  for (const path of [
    'issues:delete',
    'issues:sweep',
    'issues%3Adelete',
    'issues/abc:close',
    'issues/abc%2Fdef:claim',
    'config/key'
  ])
    assert.equal((await call(path)).status, 403);
  assert.equal((await call('issues/job-1', 'DELETE')).status, 403);
  assert.equal((await call('issues', 'POST', token, 'wrong')).status, 400);
  assert.equal(
    (await call('issues', 'POST', token, 'workspace', 'null')).status,
    400
  );
  for (const [path, body] of /** @type {const} */ ([
    ['issues', { Sender: 'other' }],
    ['issues/job-1', { patch: { Assignee: 'other' } }],
    ['issues/job-1', { patch: { assignee: '' } }],
    [
      'issues/job-1',
      { force_assignee_transfer: true, patch: { assignee: 'desk' } }
    ],
    ['issues/job-1', { expected_assignee: 'other' }],
    ['issues/job-1', { patch: { closed_by_session: 'other' } }],
    ['issues/job-1:release', { force: true }],
    ['issues:batchCreate', { items: [{ assignee: 'other' }] }],
    [
      'issues:batchApply',
      { items: [{ update: { patch: { assignee: null } } }] }
    ],
    [
      'issues:batchApply',
      { items: [{ update: { expected_assignee: 'other' } }] }
    ],
    // Envelopes given as lists are checked element by element.
    [
      'issues:batchApply',
      { items: [{ update: [{ patch: { assignee: 'other' } }] }] }
    ],
    ['issues:batchApply', { items: [{ create: [{ created_by: 'other' }] }] }]
  ])) {
    assert.equal(
      (
        await call(
          path,
          path === 'issues/job-1' ? 'PATCH' : 'POST',
          token,
          'workspace',
          JSON.stringify(body)
        )
      ).status,
      400
    );
  }
  assert.equal(hits, 0);
  await writeFile(
    file,
    JSON.stringify({ desk: { sha256, tools: ['context', 'ready.list'] } })
  );
  assert.equal((await call('blocked', 'GET')).status, 403);
  assert.equal(hits, 0);
  assert(
    !(await (await call('context', 'GET')).json()).capabilities.includes(
      'blocked.list'
    )
  );
  await writeFile(
    file,
    JSON.stringify({
      desk: {
        previous_sha256,
        sha256,
        tools,
        holders: { 'job-1': 'desk/shell/previous' }
      }
    })
  );
  for (const [path, body] of /** @type {const} */ ([
    ['issues', { owner: 'other' }],
    ['issues:batchClose', { session: 'other' }],
    ['issues:batchCreate', { items: [{ owner: 'other' }] }],
    [
      'issues:batchApply',
      {
        items: [
          { create: { owner: 'other' } },
          {
            close: { target: 'job-1', expected_version: '7', session: 'other' }
          },
          {
            update: {
              target: 'job-1',
              expected_version: '7',
              patch: { owner: 'other' }
            }
          }
        ]
      }
    ]
  ])) {
    const response = await call(
      path,
      'POST',
      token,
      'workspace',
      JSON.stringify(body)
    );
    assert.deepEqual((await response.json()).body, {
      ...JSON.parse(
        JSON.stringify(body, (k, v) =>
          k === 'update' ? { ...v, expected_assignee: '' } : v
        ).replaceAll('other', 'desk')
      ),
      actor: 'desk'
    });
  }
  assert.equal(
    (
      await call(
        'issues',
        'POST',
        token,
        'workspace',
        JSON.stringify({ owner: 'desk', metadata: { owner: 'other' } })
      )
    ).status,
    200
  );
  // Writes reach core with only the query parameters they read.
  const hitsBefore = hits;
  for (const path of [
    'issues?actor=other',
    'issues/job-1:release?force=true',
    'issues:claimNext?limit=1',
    'issues:claimNext?label=a&assignee=x&session=other'
  ]) {
    const refused = await call(path);
    assert.equal(
      refused.status,
      400,
      'A write must not forward unchecked query parameters to core (turn failures into tests): cli.js writeTarget allows only issues:claimNext filters'
    );
    assert.match((await refused.json()).detail, /Unsupported query parameter/);
  }
  assert.equal(hits, hitsBefore);
  assert.equal(
    (await (await call('issues:claimNext?label=a&sort=priority')).json()).url,
    'http://127.0.0.1:18131/v0/beads/issues:claimNext?label=a&sort=priority'
  );
  assert.equal(
    (await (await call('issues:claimNext')).json()).url,
    'http://127.0.0.1:18131/v0/beads/issues:claimNext'
  );
  assert.equal(
    await (await call('events:watch', 'GET')).text(),
    'data: ok\n\n'
  );
  assert.equal(
    (await (await call('blocked?limit=5', 'GET')).json()).url,
    'http://127.0.0.1:18131/v0/beads/blocked?limit=5'
  );
  assert.equal((await call('blocked')).status, 403);
  const context = await (await call('context', 'GET')).json();
  // A feature token passes only with its granted route: create is granted,
  // close is not, and arrivalSeq extends no route.
  assert.deepEqual(context.capabilities, [
    ...tools.slice(1, -2),
    'project.enforce',
    'issues.create.gates'
  ]);
  // bd skips its dependency scan only when the core advertises enforcement.
  policies.push('policy.external_dependencies');
  const enforcing = await (await call('context', 'GET')).json();
  assert.deepEqual(enforcing.capabilities, [
    ...tools.slice(1, -2),
    'project.enforce',
    'policy.external_dependencies',
    'issues.create.gates'
  ]);
  assert.equal(
    (await (await call('issues?limit=5', 'GET')).json()).url,
    'http://127.0.0.1:18131/v0/beads/issues?limit=5'
  );
  assert.deepEqual((await (await call('issues')).json()).body, {
    actor: 'desk',
    text: 'note'
  });
  assert.deepEqual((await (await call('issues/job-1/comments')).json()).body, {
    author: 'desk',
    text: 'note'
  });
  assert.equal((await call('issues/job-1', 'PATCH')).status, 409);
  const lease = token + '.shell.' + randomBytes(32).toString('hex');
  const holder = (
    await (await call('issues/job-1:claim', 'POST', lease)).json()
  ).body.actor;
  assert.match(holder, /^desk\/shell\/[a-f0-9]{12}$/);
  const release = (credential = lease, body = {}) =>
    call(
      'issues/job-1:release',
      'POST',
      credential,
      'workspace',
      JSON.stringify(body)
    );
  assert.equal((await (await release()).json()).body.actor, holder);
  // `bd update --claim` (core 1.4) must take the same session lease.
  const update = (/** @type {boolean} */ claim) =>
    call(
      'issues/job-1',
      'PATCH',
      lease,
      'workspace',
      JSON.stringify({ claim, patch: {} })
    );
  assert.equal((await (await update(true)).json()).body.actor, holder);
  // Every write from a session acts as that session, not only lease writes.
  assert.equal((await (await update(false)).json()).body.actor, holder);
  assert.equal(
    (
      await (
        await call(
          'issues/job-1/comments',
          'POST',
          lease,
          'workspace',
          '{"text":"from a session"}'
        )
      ).json()
    ).body.author,
    holder
  );
  assert.equal(
    (
      await (
        await call(
          'issues:batchClose',
          'POST',
          lease,
          'workspace',
          '{"items":[]}'
        )
      ).json()
    ).body.actor,
    holder
  );
  const own = await release(lease, { expected_assignee: holder });
  assert.equal(own.status, 200);
  assert.deepEqual((await own.json()).body, {
    actor: holder,
    expected_assignee: holder
  });
  const other = token + '.shell.' + randomBytes(32).toString('hex');
  const park = {
    claim: false,
    expected_assignee: holder,
    expected_status: 'in_progress',
    patch: { status: 'blocked', assignee: '' }
  };
  const guarded = (body = park, credential = lease) =>
    call(
      'issues/job-1',
      'PATCH',
      credential,
      'workspace',
      JSON.stringify(body)
    );
  assert.deepEqual((await (await guarded()).json()).body, {
    ...park,
    expected_version: '7',
    actor: holder
  });
  assert.equal((await guarded(park, other)).status, 400);
  assert.equal((await guarded(park, token)).status, 400);
  for (const body of [
    { ...park, Expected_Status: 'open' },
    { ...park, Patch: { status: 'open' } },
    { ...park, patch: { ...park.patch, Status: 'open' } }
  ])
    assert.equal((await guarded(body)).status, 400);
  assert.equal(
    (await guarded({ ...park, expected_status: 'open' })).status,
    400
  );
  assert.equal(
    (await guarded({ ...park, patch: { ...park.patch, status: 'open' } }))
      .status,
    400
  );
  assert.equal(
    (await guarded({ ...park, patch: { ...park.patch, assignee: 'other' } }))
      .status,
    400
  );
  // Naming another holder needs the owner's release grant, and says so.
  for (const credential of [other, token]) {
    const refused = await release(credential, { expected_assignee: holder });
    assert.equal(refused.status, 403);
    const { detail } = await refused.json();
    assert.match(detail, /only the holder or a coordinator can release/i);
    assert.match(
      detail,
      /hub\/grant-release\.sh desk/,
      'A foreign release must name the fix: cli.js checkIdentity refuses expected_assignee for another holder without RELEASE_ANY'
    );
  }
  assert.equal(
    (await release(lease, { expected_assignee: 'desk' })).status,
    403
  );
  for (const body of [
    { expected_assignee: '' },
    { expected_assignee: null },
    { expected_assignee: holder, Expected_Assignee: 'desk' },
    { expected_assignee: holder, force: true }
  ])
    assert.equal((await release(lease, body)).status, 400);
  assert.equal(
    (await (await call('issues/job-1:heartbeat', 'POST', lease)).json()).body
      .actor,
    holder
  );
  assert.equal(
    (await (await call('issues/job-1:heartbeat', 'POST', prior)).json()).body
      .actor,
    'desk/shell/previous'
  );
  await writeFile(
    join(directory, 'policy.json'),
    '{"require_acceptance":true}'
  );
  const before = hits;
  for (const [path, body] of /** @type {[string, object][]} */ ([
    ['issues', { title: 'x' }],
    ['issues:batchCreate', { items: [{ title: 'x' }] }],
    ['issues:batchApply', { items: [{ create: { title: 'x' } }] }]
  ])) {
    const refused = await call(
      path,
      'POST',
      token,
      'workspace',
      JSON.stringify(body)
    );
    assert.equal(refused.status, 400);
    // The native client prints a problem's code and detail, and nothing else.
    assert.equal(
      refused.headers.get('content-type'),
      'application/problem+json; charset=utf-8'
    );
    const problem = await refused.json();
    assert.equal(problem.code, 'invalid_argument');
    assert.match(problem.detail, /--acceptance/);
  }
  assert.equal(hits, before);
  assert.equal(
    (
      await call(
        'issues',
        'POST',
        token,
        'workspace',
        '{"title":"x","acceptance_criteria":"done when"}'
      )
    ).status,
    200
  );
  await writeFile(join(directory, 'policy.json'), 'not json');
  assert.equal((await call('issues', 'POST', token)).status, 503);
  await rm(join(directory, 'policy.json'));
  await writeFile(file, '{}');
  assert.equal((await call('issues', 'POST', lease)).status, 401);
});

test('a named coordinator releases an abandoned claim as its own session', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cli-'));
  const token = randomBytes(32).toString('hex');
  const sha256 = createHash('sha256').update(token).digest('hex');
  const tools = ['issues.release', RELEASE_ANY];
  await writeFile(
    join(directory, 'cli.json'),
    JSON.stringify({ dispatch: { sha256, tools } })
  );
  await writeFile(join(directory, 'gateway-token'), 'internal');
  const app = createGatewayApp();
  /** @type {unknown[]} */
  const sent = [];
  mountCli(app, directory, 'workspace', async (_url, init) => {
    sent.push(JSON.parse(String(init?.body)));
    return Response.json({ changed: true });
  });
  const server = createGatewayServer(app).listen(0, LOOPBACK);
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await rm(directory, { force: true, recursive: true });
  });
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  const lease = token + '.claude.' + randomBytes(32).toString('hex');
  /** @param {object} body */
  const release = (body) =>
    fetch(
      'http://' + LOOPBACK + ':' + addr.port + '/v0/beads/issues/job-1:release',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + lease },
        body: JSON.stringify(body)
      }
    );
  const granted = await release({ expected_assignee: 'pro/codex/abc' });
  assert.equal(granted.status, 200);
  // Core gets the holder as a compare-and-set and the coordinator as actor.
  const [forwarded] =
    /** @type {{expected_assignee: string, actor: string}[]} */ (sent);
  assert.equal(forwarded.expected_assignee, 'pro/codex/abc');
  assert.match(forwarded.actor, /^dispatch\/claude\/[a-f0-9]{12}$/);
  assert.deepEqual(Object.keys(forwarded).sort(), [
    'actor',
    'expected_assignee'
  ]);
  // The grant never unlocks force, which skips the compare-and-set.
  for (const body of [
    { force: true },
    { expected_assignee: 'pro/codex/abc', force: true },
    { expected_assignee: '' }
  ])
    assert.equal((await release(body)).status, 400);
  assert.equal(sent.length, 1);
});
