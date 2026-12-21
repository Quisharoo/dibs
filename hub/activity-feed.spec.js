import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { KEEP_MS, OVERLAP_MS, activityFeed } from './activity-feed.js';

const SECRET = 'SECRET-DESCRIPTION-TEXT';

/** @param {import('node:test').TestContext} t */
async function setup(t, /** @type {unknown} */ config = undefined) {
  const directory = await mkdtemp(join(tmpdir(), 'activity-feed-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'gateway-token'), 'token\n');
  if (config)
    await writeFile(
      join(directory, 'activity-feed.json'),
      JSON.stringify(config)
    );
  t.mock.method(console, 'info', () => undefined);
  t.mock.method(console, 'error', () => undefined);
  return { directory, stateFile: join(directory, 'state', 'feed.json') };
}

/**
 * A fake core holding beads, and fake targets recording each POST.
 *
 * @param {Record<string, unknown>[]} beads
 */
function fakes(beads) {
  /** @type {{url:string, body:string, type:string}[]} */
  const posts = [];
  /** @type {string[]} */
  const queries = [];
  /** @type {Record<string, number>} */
  const status = {};
  /** @type {typeof fetch} */
  const send = async (url, init) => {
    const u = new URL(String(url));
    if (u.origin === 'http://127.0.0.1:18131') {
      queries.push(u.search);
      assert.equal(u.searchParams.get('all'), 'true');
      const after = u.searchParams.get('updated_after');
      const items = beads
        .filter((b) => !after || String(b.updated_at) > after)
        .map((b) => ({ ...b, description: SECRET, notes: SECRET }));
      // Two pages, so paging is exercised.
      const cursor = u.searchParams.get('cursor');
      const half = Math.ceil(items.length / 2);
      return Response.json(
        cursor
          ? { has_more: false, items: items.slice(half) }
          : items.length > 1
            ? { has_more: true, next_cursor: 'p2', items: items.slice(0, half) }
            : { has_more: false, items }
      );
    }
    posts.push({
      url: u.href,
      body: String(init?.body),
      type: new Headers(init?.headers).get('content-type') ?? ''
    });
    return new Response(null, { status: status[u.href] ?? 200 });
  };
  return { send, posts, queries, status };
}

/** @param {number} minute */
const at = (minute) =>
  new Date(Date.UTC(2026, 11, 19, 0, minute)).toISOString().replace('.000', '');

test('without config it logs and contacts nothing', async (t) => {
  const { directory, stateFile } = await setup(t);
  const sent = await activityFeed({
    directory,
    stateFile,
    send: () => assert.fail('no request expected')
  });
  assert.equal(sent, 0);
  await assert.rejects(stat(stateFile), 'no state written');
});

test('seeds silently, then posts claimed, blocked, closed and reopened once each', async (t) => {
  const hook = 'https://hooks.test/feed';
  const { directory, stateFile } = await setup(t, { targets: [{ url: hook }] });
  /** @type {Record<string, unknown>[]} */
  const beads = [
    { id: 'a', title: 'Alpha', status: 'open', priority: 2, updated_at: at(0) },
    {
      id: 'b',
      title: 'Beta',
      status: 'in_progress',
      assignee: 'pro/x/1',
      priority: 2,
      updated_at: at(0)
    }
  ];
  const { send, posts, queries } = fakes(beads);
  let clock = Date.parse(at(1));
  const run = () =>
    activityFeed({ directory, stateFile, send, now: () => clock });

  assert.equal(await run(), 0, 'first run seeds');
  assert.equal(posts.length, 0);
  assert.equal((await stat(stateFile)).mode & 0o777, 0o600);

  Object.assign(beads[0], {
    status: 'in_progress',
    assignee: 'pro/x/2',
    updated_at: at(2)
  });
  beads[1].updated_at = at(2); // An edit that is not a transition.
  clock = Date.parse(at(3));
  assert.equal(await run(), 1);
  assert.equal(
    new URLSearchParams(queries.at(-1)).get('updated_after'),
    new Date(Date.parse(at(0)) - OVERLAP_MS).toISOString().replace('.000', '')
  );
  assert.deepEqual(JSON.parse(posts[0].body), {
    event: 'claimed',
    id: 'a',
    title: 'Alpha',
    status: 'in_progress',
    from: 'open',
    actor: 'pro/x/2',
    at: at(2)
  });

  assert.equal(await run(), 0, 'the overlap re-reads a, but sends nothing');

  Object.assign(beads[1], { status: 'blocked', updated_at: at(4) });
  Object.assign(beads[0], { status: 'closed', updated_at: at(4) });
  beads.push({ id: 'c', title: 'Gamma', status: 'open', updated_at: at(4) });
  assert.equal(await run(), 2);
  assert.deepEqual(
    posts
      .slice(1)
      .map((p) => JSON.parse(p.body).event)
      .sort(),
    ['blocked', 'closed']
  );

  Object.assign(beads[0], {
    status: 'open',
    assignee: null,
    updated_at: at(5)
  });
  assert.equal(await run(), 1);
  assert.equal(JSON.parse(posts.at(-1)?.body ?? '').event, 'reopened');
  assert.equal(await run(), 0);

  for (const p of posts) assert.ok(!p.body.includes(SECRET), 'no description');
  assert.ok(!(await readFile(stateFile, 'utf8')).includes(SECRET));
  assert.ok(!(await readFile(stateFile, 'utf8')).includes(hook), 'no URL kept');
});

test('filters by any listed label and by maximum priority', async (t) => {
  const { directory, stateFile } = await setup(t, {
    targets: [
      { url: 'https://hooks.test/ops', labels: ['ops', 'urgent'] },
      { url: 'https://hooks.test/p1', maxPriority: 1 }
    ]
  });
  /** @type {Record<string, unknown>[]} */
  const beads = [
    {
      id: 'a',
      title: 'A',
      status: 'open',
      priority: 1,
      labels: ['urgent'],
      updated_at: at(0)
    },
    {
      id: 'b',
      title: 'B',
      status: 'open',
      priority: 2,
      labels: ['app'],
      updated_at: at(0)
    },
    { id: 'c', title: 'C', status: 'open', priority: 0, updated_at: at(0) }
  ];
  const { send, posts } = fakes(beads);
  await activityFeed({ directory, stateFile, send });
  for (const b of beads)
    Object.assign(b, { status: 'closed', updated_at: at(1) });
  assert.equal(await activityFeed({ directory, stateFile, send }), 3);
  /** @param {string} url */
  const ids = (url) =>
    posts
      .filter((p) => p.url === url)
      .map((p) => JSON.parse(p.body).id)
      .sort();
  assert.deepEqual(ids('https://hooks.test/ops'), ['a']);
  assert.deepEqual(ids('https://hooks.test/p1'), ['a', 'c']);
});

test('a failed POST retries next run; a delivered one is never resent', async (t) => {
  const good = 'https://hooks.test/good';
  const bad = 'https://hooks.test/bad';
  const { directory, stateFile } = await setup(t, {
    targets: [{ url: good }, { url: bad, format: 'slack' }]
  });
  /** @type {Record<string, unknown>[]} */
  const beads = [{ id: 'a', title: 'A', status: 'open', updated_at: at(0) }];
  const { send, posts, status } = fakes(beads);
  let clock = Date.parse(at(0));
  const run = () =>
    activityFeed({ directory, stateFile, send, now: () => clock });
  await run();
  Object.assign(beads[0], {
    status: 'closed',
    assignee: 'pro/x/1',
    updated_at: at(1)
  });
  status[bad] = 503;
  assert.equal(await run(), 1);
  status[bad] = 200;
  assert.equal(await run(), 1, 'only the failed target retried');
  assert.deepEqual(
    posts.map((p) => p.url),
    [good, bad, bad]
  );
  assert.deepEqual(JSON.parse(posts[2].body), {
    text: 'a closed by pro/x/1: A'
  });
  assert.equal(await run(), 0);

  // An event no target took within a day is dropped.
  Object.assign(beads[0], { status: 'open', updated_at: at(2) });
  status[good] = status[bad] = 500;
  await run();
  clock += KEEP_MS;
  const before = posts.length;
  await run();
  await run();
  assert.equal(posts.length, before + 2, 'one last try, then dropped');
});

test('discord and ntfy get text shapes', async (t) => {
  const { directory, stateFile } = await setup(t, {
    targets: [
      { url: 'https://hooks.test/d', format: 'discord' },
      { url: 'https://hooks.test/n', format: 'ntfy' }
    ]
  });
  /** @type {Record<string, unknown>[]} */
  const beads = [{ id: 'a', title: 'A', status: 'open', updated_at: at(0) }];
  const { send, posts } = fakes(beads);
  await activityFeed({ directory, stateFile, send });
  Object.assign(beads[0], { status: 'blocked', updated_at: at(1) });
  await activityFeed({ directory, stateFile, send });
  assert.deepEqual(JSON.parse(posts[0].body), { content: 'a blocked: A' });
  assert.equal(posts[1].body, 'a blocked: A');
  assert.equal(posts[1].type, 'text/plain');
});

test('rejects a non-https webhook', async (t) => {
  const { directory, stateFile } = await setup(t, {
    targets: [{ url: 'http://hooks.test/feed' }]
  });
  await assert.rejects(activityFeed({ directory, stateFile, send: fetch }));
});
