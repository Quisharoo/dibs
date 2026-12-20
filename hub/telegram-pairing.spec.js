import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { configuredChannels } from './channels.js';
import { listenOnce, telegramConfig } from './inbox-telegram.js';
import { listen } from './telegram-listener.js';
import {
  PAIRING_MS,
  telegramPairing,
  testMessage
} from './telegram-pairing.js';

const token = '123456:test-token-not-real-aaaaaaaa';
const owner = 1001;

/** Telegram's Bot API for pairing, in memory, behind fetch. */
function fakeTelegram({ webhook = '' } = {}) {
  /** Emits `idle` when a long poll finds every update confirmed. */
  const polls = new EventEmitter();
  /** @type {{update_id:number, message:Record<string, unknown>}[]} */
  let updates = [];
  let last = 0;
  /** Ends the long poll that is waiting, if any. */
  /** @type {(how:'conflict'|'updates') => void} */
  let end = () => {};
  let waiting = false;
  const conflict = () =>
    Response.json(
      {
        ok: false,
        error_code: 409,
        description: 'Conflict: terminated by other getUpdates request'
      },
      { status: 409 }
    );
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
      // Two readers at once: the open long poll ends and the newcomer is
      // refused. Telegram allows one getUpdates per bot.
      if (waiting) {
        end('conflict');
        return conflict();
      }
      if (body.offset)
        updates = updates.filter((u) => u.update_id >= body.offset);
      if (body.timeout && !updates.length) {
        waiting = true;
        /** @type {Promise<'conflict'|'updates'>} */
        const how = new Promise((resolve) => (end = resolve));
        polls.emit('idle');
        const ended = await how;
        waiting = false;
        if (ended === 'conflict') return conflict();
      }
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
    /** Resolves once the listener has stored and confirmed all it was sent. */
    idle: () => once(polls, 'idle'),
    /** Lets a waiting long poll return, as Telegram does when one times out. */
    hangUp: () => end('updates'),
    /** @param {number} from - @param {string} text - @param {number} replyTo */
    message(from, text, replyTo = 0) {
      updates.push({
        update_id: ++last,
        message: {
          from: { id: from },
          chat: { id: from, type: 'private' },
          ...(replyTo && { reply_to_message: { message_id: replyTo } }),
          text
        }
      });
      end('updates');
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
  const stop = new AbortController();
  return {
    directory,
    telegram,
    pairing,
    /** The listener as its unit runs it, until `stop`. */
    listener() {
      const running = listen({
        directory,
        stateDir: join(directory, 'state/telegram'),
        send: telegram.send,
        idle: 5,
        signal: stop.signal
      });
      return async () => {
        stop.abort();
        telegram.hangUp();
        await running;
      };
    },
    /** A gate-alerts run: fresh channels, as the timer builds them. */
    channel: async () =>
      (
        await configuredChannels({
          directory,
          stateDir: join(directory, 'state'),
          send: telegram.send
        })
      )[0],
    /** @param {number} ms */ advance(ms) {
      clock += ms;
    },
    done: () => rm(directory, { recursive: true, force: true })
  };
}

test('pairs the bot with whoever sends the one-time code, then connects it', async () => {
  const { directory, telegram, pairing, listener, channel, done } =
    await setup();
  // Running since the last deploy, before Telegram was ever connected.
  const stop = listener();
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
    assert.match((await call(pairing, 'GET')).body, /Connected/);

    // No deploy or restart since pairing: the listener is already reading.
    const ref = await (await channel()).open('gate-1', undefined, 'Proceed?');
    const stored = telegram.idle();
    telegram.message(owner, 'yes', Number(ref));
    await stored;
    assert.equal(
      (await (await channel()).read(ref)).replies?.[0].text,
      'yes',
      'An answer after first pairing must arrive without a deploy: the listener waits for channels.json to list Telegram instead of exiting'
    );
    assert.equal(
      telegram.pending(),
      0,
      'the listener confirms what pairing read'
    );
  } finally {
    await stop();
    await done();
  }
});

test('re-pairing survives the listener that is still reading, and keeps an answer sent meanwhile', async () => {
  const { directory, telegram, pairing, listener, channel, done } =
    await setup();
  /** @type {() => Promise<void>} */
  let stop = async () => {};
  try {
    const path = join(directory, 'telegram.env');
    await writeFile(
      path,
      `TELEGRAM_BOT_TOKEN=${token}\nTELEGRAM_CHAT_ID=${owner}\n`
    );
    await writeFile(
      join(directory, 'channels.json'),
      JSON.stringify({ decisions: ['telegram'] })
    );
    const config = await telegramConfig(directory);
    assert.ok(config);
    const ref = await (await channel()).open('gate-1', undefined, 'Proceed?');

    // The listener's long poll is open when the owner removes telegram.env.
    const open = telegram.idle();
    const previous = listenOnce(
      config,
      join(directory, 'state/telegram'),
      telegram.send
    );
    await open;
    await rm(path);
    await call(pairing, 'POST', { action: 'start', token });
    const early = await call(pairing, 'POST', { action: 'check' });
    await assert.rejects(previous, /409/, 'the old long poll ends');
    assert.match(
      early.body,
      /not had the code yet/,
      'A 409 from the overlapping long poll must not fail pairing: read once more'
    );

    telegram.message(owner, 'yes', Number(ref));
    telegram.message(
      owner,
      '/start ' + codeIn((await call(pairing, 'GET')).body)
    );
    const checked = await call(pairing, 'POST', { action: 'check' });
    assert.equal(checked.status, 303);
    assert.equal(
      telegram.pending(),
      2,
      'Pairing must not confirm updates: only the listener advances the offset, or an answer beside the code is lost'
    );

    // systemd restarts the listener once telegram.env is back.
    const stored = telegram.idle();
    stop = listener();
    await stored;
    assert.equal((await (await channel()).read(ref)).replies?.[0].text, 'yes');
    assert.equal(telegram.pending(), 0);
  } finally {
    await stop();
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
