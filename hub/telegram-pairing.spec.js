import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { configuredChannels } from './channels.js';
import { telegramConfig } from './inbox-telegram.js';
import {
  PAIRING_MS,
  telegramPairing,
  testMessage
} from './telegram-pairing.js';

const token = '123456:test-token-not-real-aaaaaaaa';
const owner = 1001;

/** Telegram's Bot API for pairing, in memory, behind fetch. */
function fakeTelegram({ webhook = '' } = {}) {
  /** @type {{update_id:number, message:Record<string, unknown>}[]} */
  let updates = [];
  /** @type {{chat_id:string, text:string}[]} */
  const sent = [];
  /** @type {typeof fetch} */
  const send = async (url, init) => {
    const [, path] = String(url).split('/bot');
    const [given, method] = path.split('/');
    if (given !== token) return new Response('', { status: 401 });
    const body = JSON.parse(String(init?.body));
    const ok = (/** @type {unknown} */ result) =>
      Response.json({ ok: true, result });
    if (method === 'getMe') return ok({ username: 'HubBot' });
    if (method === 'getWebhookInfo') return ok({ url: webhook });
    if (method === 'getUpdates') {
      if (body.offset)
        updates = updates.filter((u) => u.update_id >= body.offset);
      return ok(updates);
    }
    if (method === 'sendMessage') {
      sent.push({ chat_id: body.chat_id, text: body.text });
      return ok({ message_id: sent.length });
    }
    return new Response('', { status: 404 });
  };
  return {
    send,
    sent,
    /** @param {number} from - @param {string} text */
    message(from, text) {
      updates.push({
        update_id: updates.length + 1,
        message: {
          from: { id: from },
          chat: { id: from, type: 'private' },
          text
        }
      });
    },
    pending: () => updates.length
  };
}

/** Just enough of Express to drive the handler. */
function call(
  /** @type {ReturnType<typeof telegramPairing>} */ pairing,
  /** @type {'GET'|'POST'} */ method,
  /** @type {Record<string,string>} */ form = {}
) {
  const out = { status: 200, body: '', location: '' };
  const res = {
    locals: { raw_body: Buffer.from(new URLSearchParams(form).toString()) },
    status(/** @type {number} */ code) {
      out.status = code;
      return res;
    },
    type() {
      return res;
    },
    send(/** @type {string} */ body) {
      out.body = body;
      return res;
    },
    sendStatus(/** @type {number} */ code) {
      out.status = code;
      return res;
    },
    redirect(/** @type {number} */ code, /** @type {string} */ to) {
      out.status = code;
      out.location = to;
      return res;
    }
  };
  return pairing
    .handle(/** @type {any} */ ({ method }), /** @type {any} */ (res))
    .then(() => out);
}

/** @param {string} page */
const codeIn = (page) => page.match(/\?start=([\w-]+)/)?.[1] ?? '';

async function setup(options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'tg-pair-'));
  const telegram = fakeTelegram(options);
  let clock = 1_000_000;
  const pairing = telegramPairing({
    directory,
    send: telegram.send,
    now: () => clock
  });
  return {
    directory,
    telegram,
    pairing,
    /** @param {number} ms */ advance(ms) {
      clock += ms;
    },
    done: () => rm(directory, { recursive: true, force: true })
  };
}

test('pairs the bot with whoever sends the one-time code, then connects it', async () => {
  const { directory, telegram, pairing, done } = await setup();
  try {
    assert.match((await call(pairing, 'GET')).body, /BotFather/);
    const started = await call(pairing, 'POST', {
      action: 'start',
      token: ' ' + token + '\n'
    });
    assert.equal(started.status, 303);
    const page = (await call(pairing, 'GET')).body;
    const code = codeIn(page);
    assert.match(page, /https:\/\/t\.me\/HubBot\?start=/);
    assert.ok(code.length >= 16);
    assert.ok(!page.includes(token), 'the token never comes back to the page');

    // A stranger who messages first, even with /start, never becomes approver.
    telegram.message(2002, '/start');
    telegram.message(2002, '/start wrong-code');
    const early = await call(pairing, 'POST', { action: 'check' });
    assert.match(early.body, /not had the code yet/);
    await assert.rejects(stat(join(directory, 'telegram.env')));

    telegram.message(owner, '/start ' + code);
    const checked = await call(pairing, 'POST', { action: 'check' });
    assert.equal(checked.status, 303);

    const config = await telegramConfig(directory);
    assert.equal(config?.chat, String(owner));
    assert.deepEqual([...(config?.approvers ?? [])], [String(owner)]);
    assert.equal(
      (await stat(join(directory, 'telegram.env'))).mode & 0o777,
      0o600
    );
    assert.deepEqual(
      JSON.parse(await readFile(join(directory, 'channels.json'), 'utf8')),
      { decisions: ['telegram'] }
    );
    const channels = await configuredChannels({
      directory,
      stateDir: join(directory, 'state'),
      send: telegram.send
    });
    assert.deepEqual(
      channels.map((c) => c.name),
      ['telegram']
    );
    assert.deepEqual(telegram.sent, [
      { chat_id: String(owner), text: testMessage }
    ]);
    assert.equal(telegram.pending(), 0, 'read updates are confirmed');
    assert.match((await call(pairing, 'GET')).body, /Connected/);
  } finally {
    await done();
  }
});

test('keeps channels already in use behind Telegram', async () => {
  const { directory, telegram, pairing, done } = await setup();
  try {
    await writeFile(
      join(directory, 'channels.json'),
      JSON.stringify({ decisions: ['matrix', 'telegram'] })
    );
    await call(pairing, 'POST', { action: 'start', token });
    telegram.message(
      owner,
      '/start ' + codeIn((await call(pairing, 'GET')).body)
    );
    await call(pairing, 'POST', { action: 'check' });
    assert.deepEqual(
      JSON.parse(await readFile(join(directory, 'channels.json'), 'utf8'))
        .decisions,
      ['telegram', 'matrix']
    );
  } finally {
    await done();
  }
});

test('without channels.json, a GitHub inbox that was in use stays second', async () => {
  const { directory, telegram, pairing, done } = await setup();
  try {
    await writeFile(join(directory, 'inbox-app.env'), '');
    await writeFile(join(directory, 'inbox-app.pem'), '');
    await call(pairing, 'POST', { action: 'start', token });
    telegram.message(
      owner,
      '/start ' + codeIn((await call(pairing, 'GET')).body)
    );
    await call(pairing, 'POST', { action: 'check' });
    assert.deepEqual(
      JSON.parse(await readFile(join(directory, 'channels.json'), 'utf8'))
        .decisions,
      ['telegram', 'github']
    );
  } finally {
    await done();
  }
});

test('refuses a bad token, a webhook bot, a stale link and a second bot', async () => {
  const hooked = await setup({ webhook: 'https://example.invalid/hook' });
  try {
    const bad = await call(hooked.pairing, 'POST', {
      action: 'start',
      token: 'not-a-token'
    });
    assert.equal(bad.status, 400);
    assert.match(bad.body, /not a bot token/);
    const wrong = await call(hooked.pairing, 'POST', {
      action: 'start',
      token: '999:another-token-not-real-aaaa'
    });
    assert.match(wrong.body, /did not accept/);
    const hook = await call(hooked.pairing, 'POST', { action: 'start', token });
    assert.match(hook.body, /webhook/);
  } finally {
    await hooked.done();
  }

  const { directory, telegram, pairing, advance, done } = await setup();
  try {
    await call(pairing, 'POST', { action: 'start', token });
    const code = codeIn((await call(pairing, 'GET')).body);
    advance(PAIRING_MS);
    telegram.message(owner, '/start ' + code);
    await call(pairing, 'POST', { action: 'check' });
    await assert.rejects(stat(join(directory, 'telegram.env')));
    assert.match((await call(pairing, 'GET')).body, /BotFather/);

    await writeFile(
      join(directory, 'telegram.env'),
      `TELEGRAM_BOT_TOKEN=${token}\nTELEGRAM_CHAT_ID=${owner}\n`
    );
    const again = await call(pairing, 'POST', { action: 'start', token });
    assert.equal(again.status, 409);
  } finally {
    await done();
  }
});
