// Telegram decision channel: each gate is a message from the hub's own bot to
// the approvers' chat, with one button per option. A button press or a reply
// to the message is the answer. Answers are read by polling getUpdates, so the
// hub needs no public endpoint. The listener alone writes updates.json.
// Gate alerts alone writes state.json, including the offset it has consumed.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';
import { z } from 'zod';

const api = 'https://api.telegram.org/bot';

/** A bot token as BotFather issues it. */
export const BOT_TOKEN = /^\d+:[\w-]{20,}$/;

/**
 * Calls one Bot API method. Errors never echo the URL: it carries the token.
 *
 * @param {string} token
 * @param {typeof fetch} send
 * @returns {(method:string, body:Record<string, unknown>) => Promise<unknown>}
 */
export function botApi(token, send = fetch) {
  return async (method, body) => {
    const result = await send(api + token + '/' + method, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(method === 'getUpdates' ? 60000 : 10000)
    });
    if (!result.ok)
      throw new Error(`Telegram refused ${method}: ${result.status}`, {
        cause: result.status
      });
    const json = z
      .object({ ok: z.boolean(), result: z.unknown() })
      .parse(await result.json());
    if (!json.ok) throw new Error(`Telegram refused ${method}`);
    return json.result;
  };
}

/**
 * Read telegram.env, or null when Telegram is not set up.
 * TELEGRAM_BOT_TOKEN: a bot used only by the hub (getUpdates fails while the
 * bot has a webhook, and two pollers would steal each other's updates).
 * TELEGRAM_CHAT_ID: where decisions go, usually the owner's private chat.
 * TELEGRAM_APPROVERS: numeric Telegram user ids allowed to answer; defaults
 * to TELEGRAM_CHAT_ID, which is the owner's user id in a private chat.
 *
 * @param {string} directory
 */
export async function telegramConfig(directory) {
  const env = await readFile(join(directory, 'telegram.env'), 'utf8').catch(
    (error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    }
  );
  if (env === null) return null;
  const values = Object.fromEntries(
    env
      .split('\n')
      .map((line) => line.match(/^([A-Z_]+)=(.*)$/))
      .filter((match) => match !== null)
      .map((match) => [match[1], match[2].trim()])
  );
  const parsed = z
    .object({
      TELEGRAM_BOT_TOKEN: z.string().regex(BOT_TOKEN),
      TELEGRAM_CHAT_ID: z.string().regex(/^-?\d+$/),
      TELEGRAM_APPROVERS: z
        .string()
        .regex(/^\d+(,\d+)*$/)
        .optional()
    })
    .parse(values);
  // A group id is not a person, so a group must name its approvers.
  if (!parsed.TELEGRAM_APPROVERS && parsed.TELEGRAM_CHAT_ID.startsWith('-'))
    throw new Error('telegram.env: a group chat needs TELEGRAM_APPROVERS');
  const approvers = (
    parsed.TELEGRAM_APPROVERS ?? parsed.TELEGRAM_CHAT_ID
  ).split(',');
  return {
    token: parsed.TELEGRAM_BOT_TOKEN,
    chat: parsed.TELEGRAM_CHAT_ID,
    approvers: new Set(approvers)
  };
}

const state = z.object({
  offset: z.number().int().default(0),
  // What each posted message offers, so a press can be read on a later run.
  messages: z
    .record(
      z.string(),
      z.object({ choices: z.array(z.string()), open: z.boolean() })
    )
    .default({}),
  readings: z
    .record(
      z.string(),
      z.object({
        closed: z.boolean(),
        by: z.string().optional(),
        declined: z.boolean().optional(),
        choice: z.string().optional(),
        at: z.string().optional(),
        replies: z
          .array(z.object({ sender: z.string(), text: z.string() }))
          .optional()
      })
    )
    .default({})
});

const chat = z.object({ id: z.number() });
const update = z.object({
  update_id: z.number(),
  callback_query: z
    .object({
      id: z.string(),
      from: z.object({ id: z.number() }),
      data: z.string().optional(),
      message: z.object({ message_id: z.number(), chat }).optional()
    })
    .optional(),
  message: z
    .object({
      from: z.object({ id: z.number() }).optional(),
      chat,
      text: z.string().optional(),
      reply_to_message: z.object({ message_id: z.number() }).optional()
    })
    .optional()
});

/** @param {string[]} items */
const numbered = (items) => items.map((s, i) => `${i + 1}. ${s}`).join('\n');

/**
 * Plain text, so nothing in a gate needs escaping for Telegram's markup.
 *
 * @param {string} id
 * @param {import('./inbox.js').Ask|undefined} ask
 * @param {string} legacy
 * @param {string} [origin] - The hub's public origin; Telegram links a bare URL.
 */
export function renderTelegram(id, ask, legacy, origin = '') {
  const page = /^https:\/\/[^/\s]+$/.test(origin)
    ? [`Owner page: ${origin}/admin`]
    : [];
  const footer = [...(ask?.details ?? []), ...page, `Beads gate: ${id}`].join(
    '\n'
  );
  if (!ask)
    return {
      text: `${legacy}\n\nReply to this message to answer differently.\n\n${footer}`,
      choices: ['Accept', 'Decline'],
      decline: 1
    };
  if (ask.kind === 'task')
    return {
      text: [
        ask.what,
        `When and where: ${ask.when_where}`,
        numbered(ask.steps),
        `Done when: ${ask.done_when}`,
        'Press Done when finished. An agent will check the result.',
        footer
      ].join('\n\n'),
      choices: ['Done', 'Not done'],
      decline: 1
    };
  return {
    text: [
      ask.question,
      `Why: ${ask.why}`,
      'Your part: ' +
        (typeof ask.you_do === 'string'
          ? 'just decide.'
          : numbered(ask.you_do)),
      ask.options
        .map(
          (o) =>
            `• ${o.label}${o.recommended ? ' (recommended)' : ''}: ${o.outcome}`
        )
        .join('\n'),
      'Press a button, or reply to this message to answer differently.',
      footer
    ].join('\n\n'),
    // Recommended first, so the default answer is the first button.
    choices: [
      ...ask.options.filter((o) => o.recommended).map((o) => o.label),
      ...ask.options.filter((o) => !o.recommended).map((o) => o.label),
      'None of these'
    ],
    decline: ask.options.length
  };
}

/**
 * @typedef {NonNullable<Awaited<ReturnType<typeof telegramConfig>>>} TelegramConfig
 */

const queue = z.object({
  offset: z.number().int().default(0),
  pending: z.array(update).default([])
});

/** @param {string} file */
async function load(file) {
  const text = await readFile(file, 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return '{}';
  });
  return JSON.parse(text);
}

/** @param {string} directory - @param {string} name - @param {unknown} value */
async function save(directory, name, value) {
  const file = join(directory, name);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(file + '.next', JSON.stringify(value), { mode: 0o600 });
  await rename(file + '.next', file);
}

/**
 * One long poll. Only the listener advances Telegram's offset. Retain each
 * update until gate-alerts has atomically committed its reading and offset.
 *
 * @param {TelegramConfig} config
 * @param {string} stateDir
 * @param {typeof fetch} [send]
 */
export async function listenOnce(config, stateDir, send = fetch) {
  const bot = botApi(config.token, send);
  const backlog = queue.parse(await load(join(stateDir, 'updates.json')));
  const consumed = state.parse(await load(join(stateDir, 'state.json'))).offset;
  const offset = Math.max(consumed, backlog.offset);
  const updates = z.array(update).parse(
    await bot('getUpdates', {
      offset,
      timeout: 50,
      allowed_updates: ['callback_query', 'message']
    })
  );
  /** @param {z.output<typeof update>} u */
  const listed = (u) => {
    const message = u.callback_query?.message ?? u.message;
    const sender = u.callback_query?.from ?? u.message?.from;
    return (
      String(message?.chat.id) === config.chat &&
      config.approvers.has(String(sender?.id))
    );
  };
  for (const u of updates) {
    const press = u.callback_query;
    // A slow or expired callback must not delay another tap or the next poll.
    // Only listed approvers see a toast: an unlisted tap answers nothing.
    if (!press) continue;
    const tapped = performance.now();
    void bot('answerCallbackQuery', {
      callback_query_id: press.id,
      text: listed(u) ? 'Tap received' : undefined
    })
      .then(() => {
        const took = Math.round(performance.now() - tapped);
        if (took > 1000)
          console.warn('Telegram tap acknowledgement took %dms', took);
      })
      .catch(() => console.warn('Telegram callback acknowledgement failed'));
    // The buttons go at once, so a tap never looks ignored while gate-alerts
    // records it. Cosmetic: the queued update below is what answers the gate.
    if (listed(u) && press.message)
      void bot('editMessageReplyMarkup', {
        chat_id: config.chat,
        message_id: press.message.message_id,
        reply_markup: { inline_keyboard: [] }
      }).catch(() => undefined);
  }
  const pending = backlog.pending.filter((u) => u.update_id >= consumed);
  if (!updates.length && pending.length === backlog.pending.length) return;
  for (const u of updates) {
    backlog.offset = Math.max(backlog.offset, u.update_id + 1);
    if (listed(u) && (u.callback_query || u.message?.reply_to_message))
      pending.push(u);
  }
  await save(stateDir, 'updates.json', { offset: backlog.offset, pending });
}

/**
 * @param {TelegramConfig} config
 * @param {string} stateDir
 * @param {typeof fetch} [send]
 * @returns {import('./inbox.js').DecisionChannel}
 */
export function telegramChannel(config, stateDir, send = fetch) {
  const file = join(stateDir, 'state.json');
  const bot = botApi(config.token, send);
  const current = async () => state.parse(await load(file));
  /** @param {string} ref */
  const link = (ref) => `telegram:${config.chat}/${ref}`;
  /** @param {string} ref - @param {string} note */
  async function settle(ref, note) {
    // Edits are cosmetic; a failed edit must never lose an answer.
    await bot('editMessageReplyMarkup', {
      chat_id: config.chat,
      message_id: Number(ref),
      reply_markup: { inline_keyboard: [] }
    }).catch(() => undefined);
    await bot('sendMessage', {
      chat_id: config.chat,
      text: note,
      reply_parameters: { message_id: Number(ref) }
    });
  }
  /** Apply a snapshot without waiting for Telegram or the listener. */
  async function pull() {
    const s = await current();
    const { offset, pending } = queue.parse(
      await load(join(stateDir, 'updates.json'))
    );
    if (offset <= s.offset) return s;
    for (const u of pending) {
      if (u.update_id < s.offset) continue;
      const press = u.callback_query;
      if (press?.message) {
        // Telegram message IDs are unique only within a chat.
        if (String(press.message.chat.id) !== config.chat) continue;
        const by = String(press.from.id);
        if (!config.approvers.has(by)) continue;
        const ref = String(press.message.message_id);
        const message = s.messages[ref];
        const index = Number(press.data);
        if (
          !message?.open ||
          !Number.isInteger(index) ||
          !message.choices[index]
        )
          continue;
        const declinedAt = message.choices.length - 1;
        s.readings[ref] = {
          ...s.readings[ref],
          closed: true,
          by,
          declined: index === declinedAt,
          choice: index === declinedAt ? undefined : message.choices[index],
          at: new Date().toISOString()
        };
        // An approver's answer is final for this message, even in this batch.
        message.open = false;
      }
      const reply = u.message;
      if (reply?.reply_to_message && reply.from && reply.text) {
        if (String(reply.chat.id) !== config.chat) continue;
        const sender = String(reply.from.id);
        if (!config.approvers.has(sender)) continue;
        const ref = String(reply.reply_to_message.message_id);
        if (!s.messages[ref]?.open) continue;
        const previous = s.readings[ref];
        s.readings[ref] = {
          closed: true,
          by: sender,
          at: new Date().toISOString(),
          replies: [...(previous?.replies ?? []), { sender, text: reply.text }]
        };
        s.messages[ref].open = false;
      }
    }
    s.offset = offset;
    await save(stateDir, 'state.json', s);
    return s;
  }
  /** @type {Promise<z.output<typeof state>>|undefined} */
  let pulled;
  return {
    name: 'telegram',
    approvers: { allows: (id) => id !== undefined && config.approvers.has(id) },
    async open(id, ask, legacy, prompt = '') {
      const { text, choices } = renderTelegram(
        id,
        ask,
        legacy,
        process.env.BEADS_PUBLIC_URL
      );
      const sent = z.object({ message_id: z.number() }).parse(
        await bot('sendMessage', {
          chat_id: config.chat,
          text: prompt + text,
          reply_markup: {
            inline_keyboard: choices.map((label, i) => [
              { text: label, callback_data: String(i) }
            ])
          }
        })
      );
      const ref = String(sent.message_id);
      const s = await current();
      s.messages[ref] = { choices, open: true };
      await save(stateDir, 'state.json', s);
      return ref;
    },
    async read(ref) {
      // One queue snapshot per run, shared by every gate this run reads.
      const s = await (pulled ??= pull());
      const reading = s.readings[ref];
      return reading?.closed
        ? { ...reading, link: link(ref) }
        : { closed: false, link: link(ref) };
    },
    async resolution(ref, id, status, reading) {
      if (status === 'retrying') {
        await settle(
          ref,
          `Your answer for ${id} is not recorded yet. Dibs is stuck and will retry automatically.`
        );
        return;
      }
      const choice = reading.declined
        ? ((await pulled)?.messages[ref]?.choices.at(-1) ?? 'Decline')
        : (reading.choice ?? 'Your reply');
      await settle(ref, `Recorded: ${id} ${choice}`);
    },
    async reopen(ref) {
      const s = await current();
      const reading = s.readings[ref];
      if (reading)
        s.readings[ref] = { replies: reading.replies, closed: false };
      if (s.messages[ref]) s.messages[ref].open = true;
      await save(stateDir, 'state.json', s);
      pulled = undefined;
    },
    async retire(ref) {
      const s = await current();
      const wasOpen = s.messages[ref]?.open;
      delete s.messages[ref];
      delete s.readings[ref];
      await save(stateDir, 'state.json', s);
      if (wasOpen)
        await settle(ref, 'Answered elsewhere. Nothing to do here.').catch(
          () => undefined
        );
    },
    async notify(text) {
      // No buttons and nothing recorded: a reply to it answers nothing.
      await bot('sendMessage', { chat_id: config.chat, text });
    }
  };
}
