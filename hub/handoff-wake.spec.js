import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { format } from 'node:util';
import { RESEND_MS, handoffWake, notice } from './handoff-wake.js';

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
  assert.ok('a' in state);
  await run();
  assert.ok(!('a' in JSON.parse(await readFile(stateFile, 'utf8'))));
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

test('a channel target notifies once, resends after an hour, retries a failure', async (t) => {
  const { directory, stateFile } = await setup(t);
  await writeFile(
    join(directory, 'handoff-wake.json'),
    JSON.stringify({
      targets: [{ label: 'handoff-laptop', channel: 'telegram' }]
    })
  );
  await writeFile(
    join(directory, 'telegram.env'),
    'TELEGRAM_BOT_TOKEN=123456:test-token-not-real-aaaaaaaa\nTELEGRAM_CHAT_ID=1001\n'
  );
  const items = [
    { id: 'a', title: 'Fix the build', status: 'open', assignee: null },
    { id: 'b', title: 'Taken', status: 'open', assignee: 'laptop/shell/1' }
  ];
  /** @type {Record<string, unknown>[]} */
  const messages = [];
  let botStatus = 200;
  let clock = 0;
  /** @type {typeof fetch} */
  const send = async (url, init) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1'))
      return Response.json({ has_more: false, items });
    assert.match(u, /^https:\/\/api\.telegram\.org\/bot.+\/sendMessage$/);
    if (botStatus !== 200) return new Response('', { status: botStatus });
    messages.push(JSON.parse(String(init?.body)));
    return Response.json({ ok: true, result: { message_id: 1 } });
  };
  /** @type {string[]} */
  const logged = [];
  t.mock.method(console, 'error', (/** @type {unknown[]} */ ...args) =>
    logged.push(format(...args))
  );
  t.mock.method(console, 'info', () => undefined);
  const run = () =>
    handoffWake({ directory, stateFile, send, now: () => clock });

  assert.equal(await run(), 1);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].chat_id, '1001');
  assert.equal(messages[0].reply_markup, undefined, 'nothing to answer');
  assert.match(String(messages[0].text), /handoff-laptop/);
  assert.match(String(messages[0].text), /a: Fix the build/);
  assert.doesNotMatch(String(messages[0].text), /Taken/);

  clock = RESEND_MS - 1;
  assert.equal(await run(), 0, 'no repeat within the hour');

  items.push({ id: 'd', title: 'Next', status: 'open', assignee: null });
  botStatus = 502;
  assert.equal(await run(), 0);
  assert.equal(messages.length, 1);
  assert.ok(logged.some((line) => /handoff-laptop wake failed/.test(line)));
  assert.ok(!logged.some((line) => line.includes('test-token')), 'no token');

  botStatus = 200;
  assert.equal(await run(), 1, 'failed notice retried next run');
  assert.match(String(messages.at(-1)?.text), /d: Next/);

  clock = RESEND_MS;
  assert.equal(await run(), 1, 'a still unclaimed after an hour');
  assert.match(String(messages.at(-1)?.text), /a: Fix the build/);
});

test('a channel that is unknown or not configured is logged and skipped', async (t) => {
  const { directory, stateFile } = await setup(t);
  await writeFile(
    join(directory, 'handoff-wake.json'),
    JSON.stringify({
      targets: [
        { label: 'handoff-one', channel: 'pigeon' },
        { label: 'handoff-two', channel: 'telegram' },
        { label: 'handoff-three', url: 'https://bot.test/wake' }
      ]
    })
  );
  /** @type {string[]} */
  const logged = [];
  t.mock.method(console, 'error', (/** @type {unknown[]} */ ...args) =>
    logged.push(format(...args))
  );
  t.mock.method(console, 'info', () => undefined);
  /** @type {string[]} */
  const posts = [];
  /** @type {typeof fetch} */
  const send = async (url) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1')) {
      assert.match(u, /label=handoff-three/, 'skipped targets are not read');
      return Response.json({
        has_more: false,
        items: [{ id: 'x', status: 'open', assignee: null }]
      });
    }
    posts.push(u);
    return new Response(null, { status: 200 });
  };
  assert.equal(await handoffWake({ directory, stateFile, send }), 1);
  assert.deepEqual(posts, ['https://bot.test/wake']);
  assert.ok(
    logged.some((l) => l.includes('handoff-one') && l.includes('pigeon'))
  );
  assert.ok(
    logged.some((l) => l.includes('handoff-two') && l.includes('telegram'))
  );
});

test('a long notice is cut and counts the rest', () => {
  const beads = Array.from({ length: 40 }, (_, i) => ({
    id: 'b' + i,
    title: 'x'
  }));
  const text = notice('handoff-laptop', beads);
  assert.match(text, /and 10 more$/);
  assert.ok(text.length < 4096);
});
