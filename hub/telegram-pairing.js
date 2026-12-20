// Connect the Telegram decision channel from the owner page, without SSH.
// The owner pastes a bot token; the hub checks it with Telegram and shows a
// t.me link carrying a one-time code. Whoever sends that code to the bot
// becomes the approver, so a stranger who messages the bot first cannot.
// The token stays in memory until the code arrives; then the hub writes
// telegram.env before channels.json, so no run ever lists Telegram without
// its configuration, and sends a test message.
import { randomBytes } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { channelFiles } from './channels.js';
import { BOT_TOKEN, botApi, telegramConfig } from './inbox-telegram.js';
import { html, layout } from './page.js';

/** How long a shown link keeps working. */
export const PAIRING_MS = 15 * 60000;

export const testMessage =
  'Dibs decisions will arrive here. Press a button to answer, or reply to a message in your own words.';

const startMessage = z.object({
  update_id: z.number(),
  message: z
    .object({
      from: z.object({ id: z.number() }).optional(),
      chat: z.object({ id: z.number(), type: z.string() }),
      text: z.string().optional()
    })
    .optional()
});

/** @param {string} path */
async function present(path) {
  return readFile(path).then(
    () => true,
    (error) => {
      if (error.code !== 'ENOENT') throw error;
      return false;
    }
  );
}

/**
 * Write a file whole or not at all, readable only by the hub user.
 *
 * @param {string} path
 * @param {string} text
 */
async function replace(path, text) {
  await writeFile(path + '.next', text, { mode: 0o600 });
  await rename(path + '.next', path);
}

/**
 * @param {object} options
 * @param {string} options.directory - Hub configuration directory.
 * @param {typeof fetch} [options.send]
 * @param {() => number} [options.now]
 */
export function telegramPairing({ directory, send = fetch, now = Date.now }) {
  /** @type {{token:string, bot:string, code:string, expires:number}|undefined} */
  let pending;

  /** Telegram first; channels already listed keep answering their asks. */
  async function listTelegram() {
    const path = join(directory, 'channels.json');
    const text = await readFile(path, 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    /** @type {string[]} */
    let names = [];
    if (text !== null)
      names = z
        .object({ decisions: z.array(z.string()) })
        .parse(JSON.parse(text)).decisions;
    else if (
      (
        await Promise.all(
          channelFiles.github.map((f) => present(join(directory, f)))
        )
      ).every(Boolean)
    )
      // Without channels.json the hub used GitHub when it was set up.
      names = ['github'];
    const decisions = ['telegram', ...names.filter((n) => n !== 'telegram')];
    await replace(path, JSON.stringify({ decisions }, null, 2) + '\n');
  }

  /**
   * @param {string} token
   * @returns {Promise<{bot:string}|{problem:string}>}
   */
  async function check(token) {
    if (!BOT_TOKEN.test(token))
      return {
        problem:
          'That is not a bot token. Copy the whole line BotFather sent after "Use this token".'
      };
    const bot = botApi(token, send);
    const me = await bot('getMe', {}).catch(() => null);
    const parsed = z.object({ username: z.string() }).safeParse(me);
    if (!parsed.success)
      return {
        problem:
          'Telegram did not accept that token. Check it, or send /token to BotFather for a fresh one.'
      };
    const hook = z
      .object({ url: z.string() })
      .safeParse(await bot('getWebhookInfo', {}).catch(() => null));
    if (hook.success && hook.data.url)
      return {
        problem:
          'That bot already sends its messages to a webhook, so the hub cannot read answers. Create a new bot with BotFather for the hub alone.'
      };
    return { bot: parsed.data.username };
  }

  /**
   * Look for the code among the bot's waiting messages, and connect on it.
   *
   * @returns {Promise<'connected'|'waiting'>}
   */
  async function finish() {
    if (!pending) return 'waiting';
    const attempt = pending;
    const bot = botApi(attempt.token, send);
    // The listener's filter, so a tap made while pairing is still delivered.
    const read = () =>
      bot('getUpdates', {
        timeout: 0,
        allowed_updates: ['callback_query', 'message']
      });
    // Re-pairing the same bot: the listener's last long poll can still be
    // open after telegram.env is removed. Telegram refuses overlapping reads
    // with 409, the listener then exits, and the next read is alone.
    const updates = z.array(startMessage).parse(
      await read().catch((error) => {
        if (!(error instanceof Error && error.cause === 409)) throw error;
        return read();
      })
    );
    // Cancelled, restarted or expired while Telegram answered.
    if (pending !== attempt || attempt.expires <= now()) return 'waiting';
    const code = attempt.code;
    const match = updates.find(
      (u) =>
        u.message?.chat.type === 'private' &&
        u.message.from?.id === u.message.chat.id &&
        u.message.text === '/start ' + code
    )?.message;
    if (!match) return 'waiting';
    const chat = String(match.chat.id);
    await replace(
      join(directory, channelFiles.telegram[0]),
      `TELEGRAM_BOT_TOKEN=${attempt.token}\nTELEGRAM_CHAT_ID=${chat}\n`
    );
    // Proves the file reads back before any run is told to use it.
    await telegramConfig(directory);
    // Listing Telegram starts the listener. It alone confirms updates, so an
    // answer that arrived beside the code still reaches the inbox.
    await listTelegram();
    pending = undefined;
    await bot('sendMessage', { chat_id: chat, text: testMessage }).catch(
      () => undefined
    );
    return 'connected';
  }

  /**
   * @param {boolean} passkeys
   * @param {string} body
   */
  const page = (passkeys, body) =>
    layout({ title: 'Telegram', nav: { passkeys }, body });
  const notice = (/** @type {string|undefined} */ text, bad = false) =>
    text
      ? `<div class="notice${bad ? ' bad' : ''}" role="status"><p>${html(text)}</p></div>`
      : '';

  /**
   * Serves /admin/telegram. The caller has already checked the owner and the
   * form's origin.
   *
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   * @param {boolean} [passkeys]
   */
  async function handle(req, res, passkeys = false) {
    if (pending && pending.expires <= now()) pending = undefined;
    const connected = await present(join(directory, channelFiles.telegram[0]));
    /** @type {string|undefined} */
    let message;
    let bad = false;
    if (req.method === 'POST') {
      // Changing the bot would strand asks the old one already posted.
      if (connected) return res.sendStatus(409);
      const form = new URLSearchParams(res.locals.raw_body.toString('utf8'));
      const action = form.get('action');
      if (action === 'start') {
        const token = (form.get('token') ?? '').trim();
        const result = await check(token);
        if ('problem' in result) {
          res.status(400);
          message = result.problem;
          bad = true;
        } else {
          pending = {
            token,
            bot: result.bot,
            code: randomBytes(12).toString('base64url'),
            expires: now() + PAIRING_MS
          };
          return res.redirect(303, '/admin/telegram');
        }
      } else if (action === 'check') {
        if (!pending) return res.redirect(303, '/admin/telegram');
        const outcome = await finish().catch(() => 'failed');
        if (outcome === 'connected')
          return res.redirect(303, '/admin/telegram');
        message =
          outcome === 'failed'
            ? 'Could not reach Telegram. Try again in a moment.'
            : 'The bot has not had the code yet. Open the link, press Start, then check again.';
        bad = outcome === 'failed';
      } else if (action === 'cancel') {
        pending = undefined;
        return res.redirect(303, '/admin/telegram');
      } else return res.sendStatus(400);
    }
    if (connected)
      return res
        .type('html')
        .send(
          page(
            passkeys,
            `<h1>Telegram</h1><div class="done"><span class="check" aria-hidden="true"></span><p>Connected. New decisions go to your Telegram chat. Press a button to answer, or reply in your own words.</p></div><p class="meta">To use a different bot, remove <code>telegram.env</code> from the hub's configuration directory, then come back here.</p><p><a class="back" href="/admin">Back to requests</a></p>`
          )
        );
    if (pending) {
      const link = `https://t.me/${encodeURIComponent(pending.bot)}?start=${pending.code}`;
      return res
        .type('html')
        .send(
          page(
            passkeys,
            `<h1>Telegram</h1>${notice(message, bad)}<p class="lede">Token accepted for @${html(pending.bot)}.</p><ol class="steps"><li>Open the bot and press <b>Start</b>. The link carries a one-time code, so only you become the approver.</li><li>Come back here and press <b>Check</b>.</li></ol><div class="actions"><a class="btn go block" href="${html(link)}">Open @${html(pending.bot)} in Telegram</a><form method="post"><button class="block" name="action" value="check">Check</button></form><form method="post"><button class="textbtn small" name="action" value="cancel">Start over</button></form></div><p class="note">The link works for 15 minutes.</p>`
          )
        );
    }
    return res
      .type('html')
      .send(
        page(
          passkeys,
          `<h1>Telegram</h1>${notice(message, bad)}<p class="lede">Get each decision on your phone, with a button per option.</p><ol class="steps"><li>In Telegram, message <b>@BotFather</b>, send <code>/newbot</code>, and pick any name.</li><li>Paste the token it sends you here. Use a bot for the hub alone.</li></ol><form method="post"><label class="field">Bot token <input type="password" name="token" autocomplete="off" required></label><div class="actions"><button class="go block" name="action" value="start">Continue</button></div></form>`
        )
      );
  }

  return { handle };
}
