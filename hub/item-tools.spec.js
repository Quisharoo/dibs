import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { authenticate, createAutomationApp } from './automation.js';
import { LOOPBACK, createGatewayServer } from './http.js';
import { invokeItem, itemTools, registerItems } from './item-tools.js';
import { serveMcp } from './mcp.js';
import { ToolError } from './tools.js';

/**
 * @param {import('node:test').TestContext} t
 * @param {string[]} names
 * @param {import('./tools.js').Gateway} gateway
 */
async function fixture(t, names, gateway) {
  const dir = await mkdtemp(join(tmpdir(), 'board-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const work = join(dir, 'work.json'),
    home = join(dir, 'home.json');
  const key = randomBytes(32).toString('hex'),
    other = randomBytes(32).toString('hex');
  /**
   * @param {string} token
   * @param {string[]} tools
   */
  const grant = (token, tools) =>
    JSON.stringify({
      kitchen: {
        sha256: createHash('sha256').update(token).digest('hex'),
        tools
      }
    });

  await writeFile(home, grant(key, names));
  await writeFile(work, grant(other, ['list']));
  let workCalls = 0;
  const app = createAutomationApp(async () => {
    workCalls++;
    return {};
  }, work);
  // Exercise old grant subsets in isolation, without exposing an item listener.
  app.post('/test', async (req, res) => {
    const identity = await authenticate(home, key);
    if (!identity) return res.sendStatus(401);
    await serveMcp(req, res, (server) =>
      registerItems(server, gateway, identity.actor, identity.tools)
    );
  });
  const server = createGatewayServer(app).listen(0, LOOPBACK);
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  /**
   * @param {string} path
   * @param {object} [body]
   * @param {string} [token]
   */
  const request = (path, body = {}, token = key) =>
    fetch('http://' + LOOPBACK + ':' + addr.port + path, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify(body)
    });
  /**
   * @param {string} method
   * @param {object} [params]
   */
  const rpc = async (method, params = {}) =>
    (await request('/test', { jsonrpc: '2.0', id: 1, method, params })).json();
  /**
   * @param {string} name
   * @param {object} [body]
   */
  const callItem = async (name, body = {}) => {
    const identity = await authenticate(home, key);
    if (!identity) return new Response(null, { status: 401 });
    const tool = itemTools.find((t) => t === name);
    if (!tool) return new Response(null, { status: 403 });
    try {
      return Response.json(
        await invokeItem(gateway, identity.actor, tool, body, identity.tools)
      );
    } catch (error) {
      if (!(error instanceof ToolError)) throw error;
      return new Response(null, { status: error.status });
    }
  };
  return {
    rpc,
    callItem,
    request,
    home,
    key,
    other,
    workCalls: () => workCalls,
    grant
  };
}

test('item permissions are revocable and old private URLs are absent', async (t) => {
  const names = itemTools;
  const meal = {
    id: 'home-abc',
    title: 'Soup',
    labels: ['meal'],
    description: '2026-12-15\nCarrots',
    status: 'open',
    dependencies: ['private']
  };
  let calls = 0;
  const { rpc, callItem, request, home, key, other, workCalls, grant } =
    await fixture(t, names, async (name, actor, req) => {
      calls++;
      assert.equal(actor, 'kitchen');
      if (req.method === 'GET') {
        if (req.path === '/issues/home-abc') return { ...meal, revision: 'v1' };
        assert.equal(req.path, '/issues');
        assert.equal(req.params?.status, 'open');
        return {
          items: [
            meal,
            { ...meal, id: 'home-123', labels: ['todo'] },
            { ...meal, id: 'home-buy', labels: ['shopping'], title: 'Milk' }
          ],
          next_cursor: 'more'
        };
      }
      assert.equal(Reflect.get(req.body ?? {}, 'actor'), 'kitchen');
      assert.equal(req.path, '/issues:batchApply');
      const [write] = Reflect.get(req.body ?? {}, 'items');
      if (write.create) assert.equal(write.create.owner, 'kitchen');
      if (name === 'plan_meal')
        assert.equal(write.create.description, meal.description);
      return {
        items: [
          { issue_id: write.create?.id ?? write.close.target.id, changed: true }
        ]
      };
    });
  assert.equal((await request('/tools/list')).status, 401);
  for (const path of ['/household/mcp', '/household/tools/list_items']) {
    assert.equal((await request(path, {}, other)).status, 404);
    assert.equal((await request(path)).status, 404);
  }
  for (const name of ['show', 'delete', 'sweep', 'claim', 'constructor'])
    assert.equal((await callItem(name)).status, 403);
  assert.equal(
    (await callItem('add_items', { title: 'x', actor: 'owner' })).status,
    400
  );
  assert.equal(
    (
      await callItem('update_items', {
        items: [{ id: 'hub-abc', reason: 'completed' }]
      })
    ).status,
    400
  );
  assert.equal((await callItem('list_items', { board: 'work' })).status, 400);
  assert.equal(
    (
      await callItem('plan_meal', {
        date: '2026-02-30',
        title: 'Soup'
      })
    ).status,
    400
  );
  assert.deepEqual(
    (await rpc('tools/list')).result.tools.map(
      /** @param {{name:string}} tool */ (tool) => tool.name
    ),
    names
  );
  const denied = await rpc('tools/call', {
    name: 'show',
    arguments: { id: 'hub-abc' }
  });
  assert.equal(denied.result, undefined);
  assert.equal(denied.error.code, -32602);
  assert.match(denied.error.message, /show not found/);
  assert.equal(calls, 0);
  assert.equal((await callItem('add_items', { title: 'Soup' })).status, 200);
  assert.equal(
    (
      await callItem('plan_meal', {
        date: '2026-12-15',
        title: 'Soup',
        ingredients: ['Carrots']
      })
    ).status,
    200
  );
  assert.deepEqual(await (await callItem('shopping_list')).json(), {
    items: [
      { title: 'Carrots', meal_id: 'home-abc' },
      { title: 'Milk', id: 'home-buy' }
    ],
    next_cursor: 'more'
  });
  const list = await rpc('tools/call', { name: 'list_items', arguments: {} });
  assert.equal(list.result.structuredContent.items.length, 3);
  assert(!JSON.stringify(list).includes('private'));
  assert.equal(
    (
      await (
        await callItem('update_items', {
          items: [{ id: meal.id, reason: 'completed' }]
        })
      ).json()
    ).items[0].status,
    'closed'
  );
  await writeFile(home, grant(key, ['list']));
  assert.equal((await callItem('add_items', { title: 'Soup' })).status, 403);
  assert.equal((await rpc('tools/list')).result.tools.length, 1);
  await writeFile(home, '{}');
  assert.equal((await request('/test')).status, 401);
  assert.equal((await callItem('list_items')).status, 401);
  assert.equal(workCalls(), 0);
  assert.equal(calls, 6);
});

test('one MCP call per shopping turn, merge, undo, rename and filter', async (t) => {
  const rows = new Map();
  const { rpc } = await fixture(
    t,
    itemTools,
    async (_, actor, { method, path, params, body }) => {
      assert.equal(actor, 'kitchen');
      if (path === '/issues')
        return {
          items: [...rows.values()].filter(
            (r) =>
              r.status === params?.status &&
              (!params?.has_metadata_key ||
                r.metadata[String(params.has_metadata_key)])
          )
        };
      if (method === 'GET') {
        const row = rows.get(path.slice('/issues/'.length));
        if (!row) throw new ToolError('Missing', 404);
        return row;
      }
      assert.equal(path, '/issues:batchApply');
      assert.equal(Reflect.get(body ?? {}, 'actor'), actor);
      const items = [];
      for (const { create, update, close } of Reflect.get(
        body ?? {},
        'items'
      )) {
        const id = create?.id ?? (update ?? close).target.id;
        if (create) rows.set(id, { ...create, revision: 'v1', status: 'open' });
        else {
          const row = rows.get(id);
          assert.equal((update ?? close).expected_version, row.revision);
          if (close)
            Object.assign(row, {
              status: 'closed',
              close_reason: close.reason
            });
          if (update?.patch.metadata)
            Object.assign(row.metadata, update.patch.metadata.set);
          else if (update) {
            Object.assign(row, update.patch);
            if (row.status === 'open') delete row.close_reason;
          }
        }
        items.push({ issue_id: id, changed: true });
      }
      return { items };
    }
  );
  for (const tool of (await rpc('tools/list')).result.tools)
    assert.equal(tool.outputSchema.type, 'object');
  /** @param {string} name
   * @param {object} args */
  async function call(name, args) {
    const { result } = await rpc('tools/call', { name, arguments: args });
    assert(!result.isError, result.content[0].text);
    assert(!result.content[0].text.startsWith('{'));
    return result.structuredContent;
  }
  const {
    items: [milk, eggs, bread]
  } = await call('add_items', {
    items: ['Milk', 'Eggs', 'Bread', 'bread'],
    shopping: true
  });
  assert.equal(bread.quantity, 2);
  const retry = {
    title: 'milk',
    shopping: true,
    idempotency_key: 'milk-again'
  };
  const merged = await call('add_items', retry);
  assert.equal(merged.items[0].merged, true);
  assert.equal(merged.items[0].quantity, 2);
  assert.equal(rows.size, 3);
  assert.deepEqual((await call('shopping_list', {})).items, [
    { title: 'Milk', id: milk.id, quantity: 2 },
    { title: 'Eggs', id: eggs.id },
    { title: 'Bread', id: bread.id, quantity: 2 }
  ]);
  const closed = await call('update_items', {
    items: [
      { title: 'milk', reason: 'completed' },
      { title: 'eggs', reason: 'removed' }
    ]
  });
  assert.equal(closed.items[0].close_reason, 'completed');
  assert.equal(closed.items[1].close_reason, 'removed');
  assert.deepEqual(
    await call('list_items', { ids: [milk.id, eggs.id] }),
    closed
  );
  assert.deepEqual(await call('add_items', retry), merged);
  assert.equal(
    (
      await call('list_items', {
        kind: 'shopping',
        status: 'closed',
        search: 'EGG'
      })
    ).items.length,
    1
  );
  const {
    items: [oat]
  } = await call('update_items', {
    items: [{ title: 'Milk', reopen: true, new_title: 'Oat milk' }]
  });
  assert.equal(oat.status, 'open');
  assert.equal(oat.title, 'Oat milk');
  assert(!oat.close_reason);
  const {
    items: [fresh]
  } = await call('add_items', { title: 'Eggs', shopping: true });
  assert.notEqual(fresh.id, eggs.id);
  assert.equal(
    (
      await call('update_items', {
        items: [{ title: 'eggs', new_title: 'Large eggs' }]
      })
    ).items[0].id,
    fresh.id
  );
  assert.deepEqual((await call('list_items', { kind: 'meal' })).items, []);
});

test('legacy grants cannot combine permissions they lack', async (t) => {
  let calls = 0;
  const { callItem, rpc } = await fixture(
    t,
    ['add', 'list', 'done'],
    async () => {
      calls++;
      return {};
    }
  );
  assert.deepEqual(
    (await rpc('tools/list')).result.tools.map(
      /** @param {{name:string}} tool */ (tool) => tool.name
    ),
    ['add_items', 'list_items', 'update_items']
  );
  for (const change of [{ reopen: true }, { new_title: 'Other' }]) {
    const items = [
      { title: 'milk', reason: 'completed' },
      { id: 'home-a', ...change }
    ];
    assert.equal((await callItem('update_items', { items })).status, 403);
    assert(
      (await rpc('tools/call', { name: 'update_items', arguments: { items } }))
        .result.isError
    );
  }
  assert.equal(calls, 0);
});

test('title resolution checks every page and never guesses or leaks upstream failures', async (t) => {
  const { callItem, rpc } = await fixture(t, itemTools, async (_, __, req) => {
    assert.equal(req.method, 'GET');
    if (req.path === '/issues/home-c')
      return { id: 'home-c', title: 'Tea', status: 'open', revision: 'v1' };
    const more = req.params?.cursor;
    return {
      items: [
        {
          id: more ? 'home-b' : 'home-a',
          title: 'Milk',
          status: 'open',
          labels: ['shopping']
        }
      ],
      next_cursor: more ? undefined : 'more'
    };
  });
  const path = 'update_items';
  const close = { title: 'milk', reason: 'completed' };
  assert.equal(
    (
      await (
        await callItem(path, {
          items: [{ id: 'home-c', reason: 'removed' }, close]
        })
      ).json()
    ).candidates.length,
    2
  );
  assert.equal(
    (
      await (
        await callItem('add_items', {
          items: ['Tea', 'Milk'],
          shopping: true
        })
      ).json()
    ).candidates.length,
    2
  );
  assert.equal(
    (await callItem(path, { items: [{ ...close, title: 'mil' }] })).status,
    404
  );
  for (const bad of [
    { ...close, id: 'home-a' },
    { ...close, reopen: true },
    { ...close, actor: 'owner' },
    { title: 'Milk' },
    { ...close, reason: 'delete' }
  ])
    assert.equal((await callItem(path, { items: [bad] })).status, 400);
  assert(
    (await rpc('tools/call', { name: 'update_items', arguments: {} })).result
      .isError
  );
  const offline = await fixture(t, ['list'], async () => {
    throw new ToolError('private', 503);
  });
  const reply = await offline.rpc('tools/call', {
    name: 'list_items',
    arguments: {}
  });
  assert(reply.result.isError);
  assert.match(reply.result.content[0].text, /unavailable/i);
  assert(!JSON.stringify(reply).includes('private'));
});

test('an uncertain atomic batch or meal can be retried only with the same input', async (t) => {
  const stored = new Map();
  const { callItem } = await fixture(
    t,
    ['add_items', 'plan_meal'],
    async (_, actor, { path, body, method, params }) => {
      if (path === '/issues')
        return {
          items: [...stored.values()].filter(
            (r) => r.metadata[String(params?.has_metadata_key)]
          )
        };
      if (method === 'GET') throw new ToolError('Missing', 404);
      assert.equal(path, '/issues:batchApply');
      assert.equal(Reflect.get(body ?? {}, 'actor'), actor);
      const items = Reflect.get(body ?? {}, 'items');
      if (stored.has(items[0].create.id)) throw new ToolError('exists', 409);
      for (const { create } of items) stored.set(create.id, create);
      throw new ToolError('lost response', 503);
    }
  );
  for (const [name, args] of /** @type {const} */ ([
    ['add_items', { items: ['Milk', 'Bread'], idempotency_key: 'one' }],
    ['plan_meal', { title: 'Soup', date: '2027-01-03', idempotency_key: 'two' }]
  ])) {
    const path = name;
    assert.equal((await callItem(path, args)).status, 503);
    const retry = await callItem(path, args);
    assert.equal(retry.status, 200);
    assert(!JSON.stringify(await retry.json()).includes('request_hash'));
    assert.equal(
      (
        await callItem(path, {
          ...args,
          ...(name === 'add_items' ? { items: ['Milk'] } : { title: 'Stew' })
        })
      ).status,
      409
    );
  }
  assert.equal(stored.size, 3);
});

test('legacy full grants support compound changes, stale titles fail before writing', async (t) => {
  const legacy = [
    'add',
    'list',
    'done',
    'edit',
    'reopen',
    'plan_meal',
    'shopping_list'
  ];
  const row = {
    id: 'home-a',
    title: 'Tea',
    status: 'closed',
    revision: 'v1',
    close_reason: 'removed'
  };
  let changed = false,
    writes = 0;
  const { callItem, rpc } = await fixture(
    t,
    legacy,
    async (_, actor, { path, body, params }) => {
      if (path === '/issues')
        return { items: params?.status === 'open' ? [] : [row] };
      if (path === '/issues/home-a')
        return changed ? { ...row, title: 'Other' } : row;
      writes++;
      assert.deepEqual(body, {
        actor,
        items: [
          {
            kind: 'update',
            update: {
              target: { id: row.id },
              expected_version: 'v1',
              patch: { status: 'open', title: 'Green tea' }
            }
          }
        ]
      });
      return { items: [{ issue_id: row.id, changed: true }] };
    }
  );
  assert.deepEqual(
    (await rpc('tools/list')).result.tools.map(
      /** @param {{name:string}} tool */ (tool) => tool.name
    ),
    itemTools
  );
  const input = {
    items: [{ title: 'tea', reopen: true, new_title: 'Green tea' }]
  };
  const path = 'update_items';
  assert.equal((await callItem(path, input)).status, 200);
  changed = true;
  assert.equal((await callItem(path, input)).status, 409);
  assert.equal(writes, 1);
});

test('legacy add alone cannot inspect existing shopping items', async (t) => {
  let calls = 0;
  const { callItem } = await fixture(t, ['add'], async () => {
    calls++;
    return {};
  });
  assert.equal(
    (await callItem('add_items', { title: 'Tea', shopping: true })).status,
    403
  );
  assert.equal(calls, 0);
});

test('independent item gateways serialize matching and creation on the same board', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'groceries-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const rows = new Map();
  /** @type {import('./tools.js').Gateway} */
  const core = async (_, __, { method, path, body }) => {
    if (path === '/issues') {
      const items = [...rows.values()];
      await delay(50);
      return { items };
    }
    if (method === 'GET') return rows.get(path.slice('/issues/'.length));
    const [{ create, update }] = Reflect.get(body ?? {}, 'items');
    const id = create?.id ?? update.target.id;
    if (create) rows.set(id, { ...create, status: 'open', revision: 'v1' });
    else Object.assign(rows.get(id).metadata, update.patch.metadata.set);
    return { items: [{ issue_id: id, changed: true }] };
  };
  const make = () =>
    fixture(
      t,
      itemTools,
      Object.assign(core.bind(null), {
        itemLock: join(root, 'household.lock')
      })
    );
  const clients = await Promise.all([make(), make()]);
  const results = await Promise.all(
    clients.map(async (client) =>
      (
        await client.callItem('add_items', {
          title: 'Milk',
          shopping: true
        })
      ).json()
    )
  );
  assert.equal(rows.size, 1);
  assert.equal(
    results.filter((r) => r.items[0].merged && r.items[0].quantity === 2)
      .length,
    1
  );
});

test('deadlines round trip through native fields and require item write access', async (t) => {
  const due_at = '2027-01-03T11:00:00+01:00';
  const row = {
    id: 'home-a',
    title: 'Pay fees',
    status: 'open',
    revision: 'v1',
    due_at
  };
  const { callItem } = await fixture(
    t,
    itemTools,
    async (_, actor, { path, body, params }) => {
      if (path === '/issues') {
        assert.equal(params?.due_before, '2027-01-04T00:00:00Z');
        return { items: [row] };
      }
      if (path === '/issues/home-a') return row;
      const { items } = JSON.parse(JSON.stringify(body));
      if (items[0].create) {
        assert.equal(items[0].create.due_at, due_at);
        assert.equal(items[0].create.metadata.dibs_remind_at, due_at);
        return { items: [{ issue_id: items[0].create.id, changed: true }] };
      }
      assert.deepEqual(items[0].update, {
        target: { id: row.id },
        expected_version: 'v1',
        patch: {
          due_at: null,
          metadata: { unset: ['dibs_remind_at', 'dibs_reminded_at'] }
        }
      });
      return { items: [{ issue_id: row.id, changed: true }] };
    }
  );

  assert.equal(
    (
      await callItem('add_items', {
        title: row.title,
        due_at,
        remind_at: due_at
      })
    ).status,
    200
  );
  assert.equal(
    (
      await (
        await callItem('list_items', { due_before: '2027-01-04T00:00:00Z' })
      ).json()
    ).items[0].due_at,
    due_at
  );
  const clear = { items: [{ id: row.id, due_at: null, remind_at: null }] };
  const result = await callItem('update_items', clear);
  assert.equal(result.status, 200);
  assert(!('due_at' in (await result.json()).items[0]));
  const legacy = await fixture(t, ['edit', 'add'], async () => assert.fail());
  assert.equal((await legacy.callItem('update_items', clear)).status, 403);
  assert.equal(
    (await legacy.callItem('add_items', { title: row.title, due_at })).status,
    403
  );
});
