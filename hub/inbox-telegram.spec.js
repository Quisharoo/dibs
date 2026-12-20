import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { channelContract } from './inbox-contract.js';
import {
  listenOnce,
  renderTelegram,
  telegramChannel,
  telegramConfig
} from './inbox-telegram.js';
import { syncInbox } from './inbox.js';

const token = '123456:test-token-not-real-aaaaaaaa';
const chat = '1001';
// Contract identities to Telegram user ids. Only the owner is an approver.
const ids = /** @type {Record<string, number>} */ ({
  owner: 1001,
  'someone-else': 2002
});

/** Telegram's Bot API, in memory, behind fetch. */
function fakeTelegram() {
  /** @type {{id:number, text:string, keyboard:string[], note:boolean}[]} */
  const messages = [];
  /** @type {Record<string, unknown>[]} */
  let updates = [];
  let next = 1;
  /** @type {string[]} */
  const calls = [];
  /** @type {string[]} */
  const toasts = [];
  /** @type {typeof fetch} */
  const send = async (url, init) => {
    const [, path] = String(url).split('/bot');
    const [given, method] = path.split('/');
    if (given !== token) return new Response('', { status: 401 });
    calls.push(method);
    const body = JSON.parse(String(init?.body));
    const ok = (/** @type {unknown} */ result) =>
      Response.json({ ok: true, result });
    if (method === 'sendMessage') {
      assert.equal(body.chat_id, chat);
      const id = messages.length + 1;
      messages.push({
        id,
        text: body.text,
        keyboard: (body.reply_markup?.inline_keyboard ?? []).map(
          (/** @type {{text:string}[]} */ row) => row[0].text
        ),
        note: body.reply_parameters !== undefined
      });
      return ok({ message_id: id });
    }
    if (method === 'getUpdates') {
      updates = updates.filter((u) => Number(u.update_id) >= body.offset);
      return ok(updates);
    }
    if (method === 'editMessageReplyMarkup') {
      messages[body.message_id - 1].keyboard = [];
      return ok(true);
    }
    if (method === 'answerCallbackQuery') {
      if (body.text) toasts.push(body.text);
      return ok(true);
    }
    return new Response('', { status: 404 });
  };
  return {
    send,
    messages,
    calls,
    toasts,
    /** @param {number} message - @param {number} from @param {number} index */
    press(message, from, index, chatId = Number(chat)) {
      updates.push({
        update_id: next++,
        callback_query: {
          id: 'cb' + next,
          from: { id: from },
          data: String(index),
          message: { message_id: message, chat: { id: chatId } }
        }
      });
    },
    /** @param {number} message - @param {number} from @param {string} text */
    reply(message, from, text, chatId = Number(chat)) {
      updates.push({
        update_id: next++,
        message: {
          chat: { id: chatId },
          from: { id: from },
          text,
          reply_to_message: { message_id: message, chat: { id: chatId } }
        }
      });
    }
  };
}

/** @param {string} stateDir */
function telegramHarness(stateDir) {
  const api = fakeTelegram();
  const config = { token, chat, approvers: new Set([chat]) };
  const gate = (/** @type {string} */ ref) => api.messages[Number(ref) - 1];
  return {
    api,
    beforeSync: () => listenOnce(config, stateDir, api.send),
    channel: () => telegramChannel(config, stateDir, api.send),
    /** @param {string} ref - @param {string} by @param {{declined?:boolean}} [o] */
    close(ref, by, o = {}) {
      const choices = gate(ref).keyboard;
      api.press(Number(ref), ids[by], o.declined ? choices.length - 1 : 0);
    },
    /** @param {string} ref - @param {string} sender @param {string} text */
    reply(ref, sender, text) {
      api.reply(Number(ref), ids[sender], text);
    },
    isOpen: (/** @type {string} */ ref) => gate(ref).keyboard.length > 0,
    posted: () => api.messages.filter((m) => !m.note).length,
    latest: () => String(api.messages.filter((m) => !m.note).at(-1)?.id)
  };
}

/** @param {import('node:test').TestContext} t */
async function dir(t) {
  const directory = await mkdtemp(join(tmpdir(), 'telegram-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('the Telegram channel keeps the decision channel contract', async (t) => {
  const stateDir = join(await dir(t), 'telegram');
  await channelContract(async () => telegramHarness(stateDir));
});

test('matching message IDs in another chat cannot answer gates', async (t) => {
  const h = telegramHarness(await dir(t));
  const channel = h.channel();
  const button = await channel.open('g1', undefined, 'Approve?');
  const reply = await channel.open('g2', undefined, 'Approve?');
  h.api.press(Number(button), ids.owner, 0, -100200);
  h.api.reply(Number(reply), ids.owner, 'Yes', -100200);
  await h.beforeSync();
  for (const ref of [button, reply]) {
    assert.equal((await channel.read(ref)).closed, false);
    assert.ok(h.isOpen(ref));
  }
  h.api.reply(Number(reply), ids.owner, 'Later');
  await h.beforeSync();
  assert.equal((await h.channel().read(reply)).by, chat);
});

test('unlisted presses cannot affect a same-batch reply', async (t) => {
  const h = telegramHarness(await dir(t));
  const channel = h.channel();
  for (const index of [0, 1]) {
    const ref = await channel.open('g' + index, undefined, 'Approve?');
    h.api.press(Number(ref), ids['someone-else'], index);
    h.api.reply(Number(ref), ids.owner, 'Finished');
  }
  await h.beforeSync();
  for (const ref of ['1', '2']) {
    const answer = await channel.read(ref);
    assert.deepEqual(h.api.toasts, []);
    assert.equal(answer.by, chat);
    assert.equal(answer.declined, undefined);
    assert.equal(answer.choice, undefined);
    assert.deepEqual(answer.replies, [{ sender: chat, text: 'Finished' }]);
  }
});

test('a decision posts its options as buttons, recommended first', async (t) => {
  const directory = await dir(t);
  const h = telegramHarness(join(directory, 'telegram'));
  const description = JSON.stringify({
    kind: 'decision',
    authority: 'taste',
    question: 'Which name should the release use',
    why: 'The name is public once shipped.',
    you_do: 'nothing, just decide',
    options: [
      { label: 'Briar', outcome: 'Ship as Briar.' },
      { label: 'Aster', outcome: 'Ship as Aster.', recommended: true }
    ]
  });
  /** @type {string[]} */
  const reasons = [];
  const sync = () =>
    syncInbox({
      channels: [h.channel()],
      open: [{ id: 'hub-t1', description }],
      stateFile: join(directory, 'inbox.json'),
      resolve: async (_id, reason) => {
        assert.equal(h.api.messages.length, 1);
        assert.deepEqual(h.api.toasts, ['Tap received']);
        reasons.push(reason);
      }
    });
  await sync();
  assert.deepEqual(h.api.messages[0].keyboard, [
    'Aster',
    'Briar',
    'None of these'
  ]);
  assert.match(h.api.messages[0].text, /Beads gate: hub-t1/);
  assert.ok(!h.api.calls.includes('getUpdates'));
  h.api.press(1, 1001, 1);
  await h.beforeSync();
  assert.equal(reasons.length, 0);
  await h.beforeSync(); // Restart before gate-alerts consumes the answer.
  await sync();
  assert.equal(h.api.calls.filter((m) => m === 'getUpdates').length, 2);
  assert.equal(
    h.api.calls.filter((m) => m === 'answerCallbackQuery').length,
    1
  );
  assert.equal(reasons.length, 1);
  assert.equal(h.api.messages[1].text, 'Recorded: hub-t1 Briar');
  assert.match(reasons[0], /Owner chose: Briar\. Ship as Briar\./);
  assert.ok(!h.isOpen('1'), 'buttons removed once answered');
});

test('a press gets one retry notice and confirmation only after resolution', async (t) => {
  const directory = await dir(t);
  const stateDir = join(directory, 'telegram');
  const h = telegramHarness(stateDir);
  const open = [
    { id: 'hub-t2', description: 'Reason: ship it? Recommend: yes' }
  ];
  const stateFile = join(directory, 'inbox.json');
  await syncInbox({ channels: [h.channel()], open, stateFile });
  h.api.press(1, 1001, 0);
  await h.beforeSync();
  for (let attempt = 0; attempt < 3; attempt++) {
    await assert.rejects(
      syncInbox({
        channels: [h.channel()],
        open,
        stateFile,
        resolve: async () => {
          throw new Error('bdh down');
        }
      })
    );
    assert.deepEqual(h.api.toasts, ['Tap received']);
    assert.equal(h.api.messages.length, 2);
    assert.match(h.api.messages[1].text, /hub-t2.*not recorded yet.*retry/i);
  }
  /** @type {string[]} */
  const resolved = [];
  await syncInbox({
    channels: [h.channel()],
    open,
    stateFile,
    resolve: async (id) => {
      assert.equal(h.api.messages.length, 2);
      resolved.push(id);
    }
  });
  assert.equal(h.api.messages[2].text, 'Recorded: hub-t2 Accept');
  assert.deepEqual(resolved, ['hub-t2'], 'the confirmed update was on disk');
  assert.equal((await stat(join(stateDir, 'state.json'))).mode & 0o777, 0o600);
});

test('Telegram errors never include the bot token', async (t) => {
  const directory = await dir(t);
  const channel = telegramChannel(
    { token, chat, approvers: new Set([chat]) },
    join(directory, 'telegram'),
    async () => new Response('', { status: 502 })
  );
  await assert.rejects(channel.open('hub-t3', undefined, 'Approve?'), (e) => {
    assert.ok(e instanceof Error);
    assert.ok(!e.message.includes(token));
    return /Telegram refused sendMessage: 502/.test(e.message);
  });
});

test('telegram.env: absent is unset, malformed is refused', async (t) => {
  const directory = await dir(t);
  assert.equal(await telegramConfig(directory), null);
  await writeFile(
    join(directory, 'telegram.env'),
    `TELEGRAM_BOT_TOKEN=${token}\nTELEGRAM_CHAT_ID=${chat}\n`
  );
  const config = await telegramConfig(directory);
  assert.deepEqual([...(config?.approvers ?? [])], [chat]);
  await writeFile(
    join(directory, 'telegram.env'),
    `TELEGRAM_BOT_TOKEN=${token}\nTELEGRAM_CHAT_ID=-100200\nTELEGRAM_APPROVERS=1001,1002\n`
  );
  assert.deepEqual(
    [...((await telegramConfig(directory))?.approvers ?? [])],
    ['1001', '1002']
  );
  await writeFile(
    join(directory, 'telegram.env'),
    `TELEGRAM_BOT_TOKEN=${token}\nTELEGRAM_CHAT_ID=-100200\n`
  );
  await assert.rejects(telegramConfig(directory), /needs TELEGRAM_APPROVERS/);
  await writeFile(join(directory, 'telegram.env'), 'TELEGRAM_CHAT_ID=x\n');
  await assert.rejects(telegramConfig(directory));
  assert.ok((await readFile(join(directory, 'telegram.env'), 'utf8')).length);
});

test('a waiting long poll acknowledges taps within two seconds independently of gate-alerts', async (t) => {
  const stateDir = await dir(t);
  const api = fakeTelegram();
  const config = { token, chat, approvers: new Set([chat]) };
  const events = new EventEmitter();
  const listening = once(events, 'listening');
  const tapped = once(events, 'tap');
  const slowAck = once(events, 'release');
  /** @type {string[]} */
  const toasts = [];
  /** @type {typeof fetch} */
  const send = async (url, init) => {
    const body = JSON.parse(String(init?.body));
    if (String(url).endsWith('/getUpdates')) {
      assert.equal(body.timeout, 50);
      events.emit('listening');
      await tapped;
    }
    if (String(url).endsWith('/answerCallbackQuery')) {
      toasts.push(body.text);
      await slowAck;
    }
    return api.send(url, init);
  };
  const poll = listenOnce(config, stateDir, send);
  await Promise.race([listening, poll]);
  const channel = telegramChannel(config, stateDir, send);
  const ref = await channel.open('g1', undefined, 'Approve?');
  assert.equal((await channel.read(ref)).closed, false);
  const start = performance.now();
  api.press(Number(ref), ids.owner, 0);
  api.press(Number(ref), ids.owner, 1);
  events.emit('tap');
  await poll;
  assert.ok(performance.now() - start < 2000);
  assert.deepEqual(toasts, ['Tap received', 'Tap received']);
  // Both acknowledgements are still held, and gate-alerts has not run.
  assert.deepEqual(
    api.messages[Number(ref) - 1].keyboard,
    [],
    'A tap must remove the buttons at once, before gate-alerts records it: listenOnce sends editMessageReplyMarkup for a listed approver'
  );
  assert.deepEqual(api.calls, [
    'sendMessage',
    'getUpdates',
    'editMessageReplyMarkup',
    'editMessageReplyMarkup'
  ]);
  events.emit('release');
  const next = telegramChannel(config, stateDir, send);
  assert.equal((await next.read(ref)).choice, 'Accept');
  await listenOnce(config, stateDir, api.send);
  const queue = JSON.parse(
    await readFile(join(stateDir, 'updates.json'), 'utf8')
  );
  assert.deepEqual(queue, { offset: 3, pending: [] });
});

test('a tap from someone who is not an approver leaves the buttons in place', async (t) => {
  const stateDir = await dir(t);
  const api = fakeTelegram();
  const config = { token, chat, approvers: new Set([chat]) };
  const channel = telegramChannel(config, stateDir, api.send);
  const ref = await channel.open('g1', undefined, 'Approve?');
  const buttons = [...api.messages[Number(ref) - 1].keyboard];
  api.press(Number(ref), ids['someone-else'], 0);
  await listenOnce(config, stateDir, api.send);
  assert.deepEqual(api.messages[Number(ref) - 1].keyboard, buttons);
  assert.ok(!api.calls.includes('editMessageReplyMarkup'));
});

test('the listener resumes the old offset and preserves multiple batches until sync', async (t) => {
  const stateDir = await dir(t);
  const h = telegramHarness(stateDir);
  const channel = h.channel();
  const first = await channel.open('g1', undefined, 'First?');
  const second = await channel.open('g2', undefined, 'Second?');
  const file = join(stateDir, 'state.json');
  const previous = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, JSON.stringify({ ...previous, offset: 2 }));
  h.api.press(Number(first), ids.owner, 1); // Already consumed by the old reader.
  h.api.press(Number(first), ids.owner, 0);
  await h.beforeSync();
  h.api.reply(Number(second), ids.owner, 'Later');
  await h.beforeSync();
  assert.equal(
    h.api.calls.filter((m) => m === 'answerCallbackQuery').length,
    1
  );
  assert.equal((await channel.read(first)).choice, 'Accept');
  assert.deepEqual((await channel.read(second)).replies, [
    { sender: chat, text: 'Later' }
  ]);
  assert.equal(
    (await stat(join(stateDir, 'updates.json'))).mode & 0o777,
    0o600
  );
});

test('a gate message links the owner page when the hub has a public address', () => {
  /** @type {import('./inbox.js').Ask} */
  const ask = /** @type {any} */ ({
    kind: 'task',
    what: 'Release a stale claim',
    when_where: 'Owner page, about 1 minute',
    steps: ['Open the owner page.'],
    done_when: 'Released.',
    details: ['Waiting work: `hub-1`']
  });
  const linked = renderTelegram('hub-g', ask, '', 'https://hub.example.test');
  assert.match(
    linked.text,
    /\nOwner page: https:\/\/hub\.example\.test\/admin\n/
  );
  for (const origin of ['', 'http://hub.example.test', 'https://a/b c'])
    assert.doesNotMatch(
      renderTelegram('hub-g', ask, '', origin).text,
      /Owner page: /
    );
});
