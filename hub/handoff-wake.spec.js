import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { RESEND_MS, handoffWake } from './handoff-wake.js';

/** @param {import('node:test').TestContext} t */
async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'handoff-wake-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'gateway-token'), 'token\n');
  return { directory, stateFile: join(directory, 'state', 'wake.json') };
}

test('without config it logs and contacts nothing', async (t) => {
  const { directory, stateFile } = await setup(t);
  const sent = await handoffWake({
    directory,
    stateFile,
    send: () => assert.fail('no request expected')
  });
  assert.equal(sent, 0);
});

test('wakes once per unclaimed handoff, resends after an hour, retries a failed webhook', async (t) => {
  const { directory, stateFile } = await setup(t);
  await writeFile(
    join(directory, 'handoff-wake.json'),
    JSON.stringify({
      targets: [{ label: 'handoff-grokbot', url: 'https://bot.test/wake' }]
    })
  );
  let items = [
    { id: 'a', status: 'open', assignee: null },
    { id: 'b', status: 'open', assignee: 'grokbot/shell/1' },
    { id: 'c', status: 'in_progress', assignee: 'grokbot/shell/1' }
  ];
  /** @type {string[][]} */
  const posts = [];
  let hookStatus = 200;
  let clock = 0;
  /** @type {typeof fetch} */
  const send = async (url, init) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1')) {
      assert.match(u, /label=handoff-grokbot/);
      assert.match(u, /status=open/);
      return Response.json({ has_more: false, items });
    }
    assert.equal(u, 'https://bot.test/wake');
    const body = JSON.parse(String(init?.body));
    assert.equal(body.label, 'handoff-grokbot');
    posts.push(body.ids);
    return new Response(null, { status: hookStatus });
  };
  const run = () =>
    handoffWake({ directory, stateFile, send, now: () => clock });

  assert.equal(await run(), 1);
  assert.deepEqual(posts, [['a']]);

  clock = RESEND_MS - 1;
  assert.equal(await run(), 0, 'no repeat within the hour');

  items.push({ id: 'd', status: 'open', assignee: null });
  hookStatus = 503;
  assert.equal(await run(), 0);
  assert.deepEqual(posts.at(-1), ['d']);

  hookStatus = 200;
  assert.equal(await run(), 1, 'failed webhook retried next run');
  assert.deepEqual(posts.at(-1), ['d']);

  clock = RESEND_MS;
  assert.equal(await run(), 1, 'a still unclaimed after an hour');
  assert.deepEqual(posts.at(-1), ['a']);

  items = items.filter((i) => i.id !== 'a');
  const state = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.ok('handoff-grokbot:a' in state);
  await run();
  assert.ok(
    !('handoff-grokbot:a' in JSON.parse(await readFile(stateFile, 'utf8')))
  );
});

test('sends the bearer key when a target has one', async (t) => {
  const { directory, stateFile } = await setup(t);
  await writeFile(
    join(directory, 'handoff-wake.json'),
    JSON.stringify({
      targets: [
        {
          label: 'handoff-grokbot',
          url: 'https://bot.test/wake',
          bearer: 'k1'
        },
        { label: 'handoff-other', url: 'https://other.test/wake' }
      ]
    })
  );
  /** @type {Record<string, string|null>} */
  const auth = {};
  /** @type {typeof fetch} */
  const send = async (url, init) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1'))
      return Response.json({
        has_more: false,
        items: [{ id: 'a', status: 'open', assignee: null }]
      });
    auth[u] = new Headers(init?.headers).get('authorization');
    return new Response(null, { status: 200 });
  };
  assert.equal(await handoffWake({ directory, stateFile, send }), 2);
  assert.deepEqual(auth, {
    'https://bot.test/wake': 'Bearer k1',
    'https://other.test/wake': null
  });
});

test('rejects a non-https webhook', async (t) => {
  const { directory, stateFile } = await setup(t);
  await writeFile(
    join(directory, 'handoff-wake.json'),
    JSON.stringify({
      targets: [{ label: 'handoff-grokbot', url: 'http://bot.test/wake' }]
    })
  );
  await assert.rejects(
    handoffWake({ directory, stateFile, send: fetch }),
    (error) => {
      const message = /** @type {Error} */ (error).message;
      // The error alone is enough to fix the file: where, what, and each field.
      assert.match(message, /handoff-wake\.json is invalid/);
      assert.match(message, /targets\.0\.url/);
      assert.match(message, /bearer \(optional\): Key sent as/);
      return true;
    }
  );
});

test('tells the filer once when another machine closes its handoff', async (t) => {
  const { directory, stateFile } = await setup(t);
  await writeFile(
    join(directory, 'handoff-wake.json'),
    JSON.stringify({
      targets: [
        {
          label: 'handoff-bot',
          url: 'https://bot.test/wake',
          filed_by: 'bot'
        }
      ]
    })
  );
  const done = {
    id: 'a',
    closed_at: '2026-01-02T00:00:00Z',
    created_by: 'bot/shell/1',
    assignee: 'server/claude/2',
    labels: ['handoff-claude']
  };
  let closed = [
    done,
    { ...done, id: 'own', assignee: 'bot/shell/9' },
    { ...done, id: 'other', created_by: 'botany/shell/1' },
    { ...done, id: 'plain', labels: ['ops'] }
  ];
  let coreStatus = 200;
  let hookStatus = 503;
  /** @type {unknown[]} */
  const posts = [];
  /** @type {typeof fetch} */
  const send = async (url, init) => {
    const u = new URL(String(url));
    if (u.hostname === '127.0.0.1') {
      if (u.searchParams.get('status') === 'open')
        return Response.json({ has_more: false, items: [] });
      assert.equal(
        u.searchParams.get('closed_after'),
        '2026-01-01T00:00:00.000Z'
      );
      return Response.json(
        { has_more: false, items: closed },
        { status: coreStatus }
      );
    }
    posts.push(JSON.parse(String(init?.body)));
    return new Response(null, { status: hookStatus });
  };
  const run = () =>
    handoffWake({
      directory,
      stateFile,
      send,
      now: () => Date.parse('2026-01-02T00:00:00Z')
    });

  assert.equal(await run(), 0, 'webhook down');
  hookStatus = 200;
  assert.equal(await run(), 1, 'retried');
  assert.deepEqual(posts.at(-1), {
    label: 'handoff-bot',
    ids: ['a'],
    event: 'closed'
  });
  assert.equal(await run(), 0, 'told once');

  coreStatus = 500;
  assert.equal(await run(), 0);
  coreStatus = 200;
  assert.equal(await run(), 0, 'a failed read forgets nothing');

  closed = [{ ...done, closed_at: '2026-01-02T01:00:00Z' }];
  assert.equal(await run(), 1, 'closed again after a reopen');
  assert.equal(posts.length, 3);
});

/**
 * Three agents, one webhook each, and the beads waiting for them.
 *
 * @param {import('node:test').TestContext} t
 * @param {Record<string, string[]>} waiting - Agent to bead ids.
 */
async function agents(t, waiting) {
  const { directory, stateFile } = await setup(t);
  await writeFile(
    join(directory, 'handoff-wake.json'),
    JSON.stringify({
      targets: Object.keys(waiting).map((name) => ({
        label: 'handoff-' + name,
        url: `https://${name}.test/wake`
      }))
    })
  );
  /** @type {Record<string, () => Promise<Response>>} */
  const hooks = {};
  /** @type {string[]} */
  let woke = [];
  /** @type {typeof fetch} */
  const send = async (url, init) => {
    const u = new URL(String(url));
    if (u.hostname === '127.0.0.1') {
      const name = (u.searchParams.get('label') ?? '').slice(8);
      return Response.json({
        has_more: false,
        items: waiting[name].map((id) => ({ id, status: 'open' }))
      });
    }
    const name = u.hostname.split('.')[0];
    const reply = await (hooks[name]?.() ?? new Response(null));
    if (reply.ok)
      for (const id of JSON.parse(String(init?.body)).ids)
        woke.push(name + ':' + id);
    return reply;
  };
  return {
    hooks,
    stateFile,
    /** One timer run, a minute after the last. */
    async run(clock = 0) {
      woke = [];
      await handoffWake({ directory, stateFile, send, now: () => clock });
      return woke.sort();
    }
  };
}

test('an unreachable webhook neither blocks nor repeats the other wakes', async (t) => {
  const { hooks, run } = await agents(t, { a: ['1'], b: ['2'], c: ['3'] });
  hooks.b = () => Promise.reject(new TypeError('fetch failed'));
  assert.deepEqual(await run(), ['a:1', 'c:3']);
  assert.deepEqual(await run(60_000), [], 'woken agents are not woken again');
  delete hooks.b;
  assert.deepEqual(await run(120_000), ['b:2'], 'retried once reachable');
});

test('webhooks are called together, so slow ones cannot add up', async (t) => {
  const { hooks, run } = await agents(t, { a: ['1'], b: ['2'] });
  // The first answers only after the second is called.
  /** @type {(value?: unknown) => void} */
  let release = () => {};
  const called = new Promise((resolve) => {
    release = resolve;
  });
  hooks.a = async () => {
    await called;
    return new Response(null);
  };
  hooks.b = async () => {
    release();
    return new Response(null);
  };
  assert.deepEqual(await run(), ['a:1', 'b:2']);
});

test('a bead for two agents is retried for the one that missed it', async (t) => {
  const { hooks, run } = await agents(t, { a: ['1'], b: ['1'] });
  hooks.a = async () => new Response(null, { status: 503 });
  assert.deepEqual(await run(), ['b:1']);
  delete hooks.a;
  assert.deepEqual(await run(60_000), ['a:1']);
});

test('state from before wakes were kept by label is not sent again', async (t) => {
  const { run, stateFile } = await agents(t, { a: ['1'] });
  await mkdir(dirname(stateFile), { recursive: true });
  await writeFile(stateFile, JSON.stringify({ 1: 0 }));
  assert.deepEqual(await run(60_000), []);
  assert.deepEqual(await run(RESEND_MS), ['a:1'], 'the hour still counts');
});
