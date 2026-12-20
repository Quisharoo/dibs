// Matrix decision channel: each gate is a message from the hub's own account
// to one room, with its options numbered. A reply (or a thread reply) to that
// message is the answer: a number picks an option, anything else is the
// owner's own words. Only the Client-Server API is used, so no SDK and no
// end-to-end encryption: the room must be unencrypted. Every run is a new
// process, so the read position and unread answers live on disk.
//
// Answers are read with /rooms/{room}/messages?dir=f from a saved token rather
// than incremental /sync. /sync caps each room's timeline and marks it
// "limited", silently skipping the gap; /messages pages forward through every
// event in the room, so no answer is lost however long the hub was down.
// The first token comes from one filtered /sync, taken before the first post.
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';

const userId = /^@[^:\s]+:\S+$/;

/**
 * Read matrix.env, or null when Matrix is not set up.
 * MATRIX_HOMESERVER: https base URL of the bot account's homeserver.
 * MATRIX_ACCESS_TOKEN: the hub's own account; its events never answer.
 * MATRIX_ROOM_ID: an unencrypted room the bot and approvers have joined.
 * MATRIX_APPROVERS: comma-separated Matrix user ids allowed to answer.
 * MATRIX_CA_FILE: optional absolute path to a PEM CA that signs the
 * homeserver's certificate. Trusted for this homeserver's requests only.
 *
 * @param {string} directory
 */
export async function matrixConfig(directory) {
  const env = await readFile(join(directory, 'matrix.env'), 'utf8').catch(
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
      MATRIX_HOMESERVER: z.string().url().startsWith('https://'),
      MATRIX_ACCESS_TOKEN: z.string().regex(/^\S{16,}$/),
      MATRIX_ROOM_ID: z.string().regex(/^![^:\s]+:\S+$/),
      MATRIX_APPROVERS: z
        .string()
        .transform((s) => s.split(',').map((id) => id.trim()))
        .pipe(z.array(z.string().regex(userId)).min(1)),
      MATRIX_CA_FILE: z
        .string()
        .refine(isAbsolute, 'MATRIX_CA_FILE must be an absolute path')
        .optional()
    })
    .parse(values);
  /** @type {string|undefined} */
  let ca;
  if (parsed.MATRIX_CA_FILE) {
    ca = await readFile(parsed.MATRIX_CA_FILE, 'utf8');
    if (!ca.includes('-----BEGIN CERTIFICATE-----'))
      throw new Error('MATRIX_CA_FILE holds no PEM certificate');
  }
  return {
    homeserver: parsed.MATRIX_HOMESERVER.replace(/\/+$/, ''),
    token: parsed.MATRIX_ACCESS_TOKEN,
    room: parsed.MATRIX_ROOM_ID,
    approvers: new Set(parsed.MATRIX_APPROVERS),
    ...(ca === undefined ? {} : { ca })
  };
}

const state = z.object({
  // Where the next /messages page starts.
  since: z.string().optional(),
  // What each posted message offers, so a numbered reply can be read later.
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

const event = z.object({
  type: z.string(),
  sender: z.string(),
  event_id: z.string(),
  content: z
    .object({
      body: z.unknown().optional(),
      'm.relates_to': z
        .object({
          rel_type: z.string().optional(),
          event_id: z.string().optional(),
          'm.in_reply_to': z.object({ event_id: z.string() }).optional()
        })
        .optional()
    })
    .passthrough()
});

/** @param {string[]} items */
const numbered = (items) => items.map((s, i) => `${i + 1}. ${s}`).join('\n');

/**
 * Plain text, so nothing in a gate needs escaping. Choices are numbered in
 * the order a numbered reply picks them.
 *
 * @param {string} id
 * @param {import('./inbox.js').Ask|undefined} ask
 * @param {string} legacy
 */
export function renderMatrix(id, ask, legacy) {
  const footer = [...(ask?.details ?? []), `Beads gate: ${id}`].join('\n');
  if (!ask)
    return {
      text: `${legacy}\n\nReply 1 to accept or 2 to decline, or reply in your own words.\n\n${footer}`,
      choices: ['Accept', 'Decline']
    };
  if (ask.kind === 'task')
    return {
      text: [
        ask.what,
        `When and where: ${ask.when_where}`,
        numbered(ask.steps),
        `Done when: ${ask.done_when}`,
        'Reply 1 for Done or 2 for Not done. An agent will check the result.',
        footer
      ].join('\n\n'),
      choices: ['Done', 'Not done']
    };
  // Recommended first, so the default answer is 1.
  const options = [
    ...ask.options.filter((o) => o.recommended),
    ...ask.options.filter((o) => !o.recommended)
  ];
  return {
    text: [
      ask.question,
      `Why: ${ask.why}`,
      'Your part: ' +
        (typeof ask.you_do === 'string'
          ? 'just decide.'
          : numbered(ask.you_do)),
      [
        ...options.map(
          (o, i) =>
            `${i + 1}. ${o.label}${o.recommended ? ' (recommended)' : ''}: ${o.outcome}`
        ),
        `${options.length + 1}. None of these`
      ].join('\n'),
      'Reply to this message with a number, or in your own words.',
      footer
    ].join('\n\n'),
    choices: [...options.map((o) => o.label), 'None of these']
  };
}

/**
 * A reply's own text, without the quoted fallback older clients prepend.
 *
 * @param {string} body
 */
const ownText = (body) =>
  body
    .split('\n')
    .filter((line, i, all) => !all.slice(0, i + 1).every((l) => /^>/.test(l)))
    .join('\n')
    .trim();

/**
 * A fetch for one homeserver on a private CA. Only `ca` is trusted, only for
 * these requests: the process trust store and every other channel are
 * unchanged, and verification stays on. Redirects are not followed.
 *
 * @param {string} ca - PEM.
 * @returns {typeof fetch}
 */
export function fetchTrusting(ca) {
  return (url, init = {}) =>
    new Promise((resolve, reject) => {
      const target = new URL(String(url));
      if (target.protocol !== 'https:')
        return reject(new Error('Matrix homeserver must use https'));
      const outgoing = request(
        target,
        {
          method: init.method ?? 'GET',
          headers: Object.fromEntries(new Headers(init.headers)),
          ca,
          signal: init.signal ?? undefined
        },
        (response) => {
          /** @type {Buffer[]} */
          const chunks = [];
          response.on('data', (chunk) => chunks.push(chunk));
          response.on('error', reject);
          response.on('end', () => {
            const status = response.statusCode ?? 500;
            const empty = [204, 205, 304].includes(status);
            resolve(
              new Response(empty ? null : Buffer.concat(chunks), { status })
            );
          });
        }
      );
      outgoing.on('error', reject);
      outgoing.end(typeof init.body === 'string' ? init.body : undefined);
    });
}

/**
 * @param {NonNullable<Awaited<ReturnType<typeof matrixConfig>>>} config
 * @param {string} stateDir
 * @param {typeof fetch} [fetcher]
 * @returns {import('./inbox.js').DecisionChannel}
 */
export function matrixChannel(config, stateDir, fetcher = fetch) {
  // A private CA replaces the default fetch for this homeserver only.
  const send = config.ca ? fetchTrusting(config.ca) : fetcher;
  const file = join(stateDir, 'state.json');
  const room = encodeURIComponent(config.room);
  /**
   * @param {string} what - Named in errors instead of the URL.
   * @param {string} method
   * @param {string} path
   * @param {unknown} [body]
   */
  async function call(what, method, path, body) {
    const result = await send(config.homeserver + '/_matrix/client/v3' + path, {
      method,
      // The token goes in a header only, never the URL or an error.
      headers: {
        Authorization: `Bearer ${config.token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(10000)
    });
    if (!result.ok) throw new Error(`Matrix refused ${what}: ${result.status}`);
    return /** @type {unknown} */ (await result.json());
  }
  /** @param {Record<string, unknown>} content */
  async function post(content) {
    const sent = z
      .object({ event_id: z.string() })
      .parse(
        await call(
          'send',
          'PUT',
          `/rooms/${room}/send/m.room.message/${randomUUID()}`,
          content
        )
      );
    return sent.event_id;
  }
  async function load() {
    const text = await readFile(file, 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return '{}';
    });
    return state.parse(JSON.parse(text));
  }
  /** @param {z.output<typeof state>} value */
  async function save(value) {
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    await writeFile(file + '.next', JSON.stringify(value), { mode: 0o600 });
    await rename(file + '.next', file);
  }
  /** A read position, taken before the first post so no answer predates it. */
  async function start() {
    const filter = JSON.stringify({
      room: { rooms: [config.room], timeline: { limit: 1 } },
      presence: { types: [] },
      account_data: { types: [] }
    });
    const synced = z
      .object({ next_batch: z.string() })
      .parse(
        await call(
          'sync',
          'GET',
          `/sync?timeout=0&filter=${encodeURIComponent(filter)}`
        )
      );
    return synced.next_batch;
  }
  /** @param {string} ref */
  const link = (ref) =>
    `https://matrix.to/#/${room}/${encodeURIComponent(ref)}`;
  /** @param {string} ref - @param {string} note */
  async function settle(ref, note) {
    // Notes are courtesy; a failed one must never lose an answer.
    await post({
      msgtype: 'm.notice',
      body: note,
      'm.relates_to': { 'm.in_reply_to': { event_id: ref } }
    }).catch(() => undefined);
  }
  /** @type {string|undefined} */
  let self;
  /** Read new room events into durable readings, then confirm them. */
  async function pull() {
    const s = await load();
    self ??= z
      .object({ user_id: z.string() })
      .parse(await call('whoami', 'GET', '/account/whoami')).user_id;
    s.since ??= await start();
    /** @type {string[]} */
    const answered = [];
    const filter = encodeURIComponent(
      JSON.stringify({ types: ['m.room.message'] })
    );
    // Bounded so one run can't loop forever on a busy room; the rest waits.
    for (let page = 0; page < 50; page++) {
      const { chunk, end } = z
        .object({ chunk: z.array(z.unknown()), end: z.string().optional() })
        .parse(
          await call(
            'messages',
            'GET',
            `/rooms/${room}/messages?dir=f&limit=100&filter=${filter}&from=${encodeURIComponent(s.since)}`
          )
        );
      for (const raw of chunk) {
        const e = event.safeParse(raw);
        if (!e.success || e.data.type !== 'm.room.message') continue;
        const { sender, content } = e.data;
        // The hub's own notes never answer, even if listed as an approver.
        if (sender === self || !config.approvers.has(sender)) continue;
        const relation = content['m.relates_to'];
        if (relation?.rel_type === 'm.replace') continue;
        const ref =
          relation?.rel_type === 'm.thread'
            ? relation.event_id
            : relation?.['m.in_reply_to']?.event_id;
        if (!ref || typeof content.body !== 'string') continue;
        const message = s.messages[ref];
        if (!message?.open) continue;
        const text = ownText(content.body);
        if (!text) continue;
        const at = new Date().toISOString();
        const index = /^\d+$/.test(text) ? Number(text) - 1 : -1;
        if (index >= 0 && index < message.choices.length) {
          const declined = index === message.choices.length - 1;
          s.readings[ref] = {
            ...s.readings[ref],
            closed: true,
            by: sender,
            declined,
            choice: declined ? undefined : message.choices[index],
            at
          };
        } else {
          const previous = s.readings[ref];
          s.readings[ref] = {
            closed: true,
            by: sender,
            at,
            replies: [...(previous?.replies ?? []), { sender, text }]
          };
        }
        // An approver's answer is final for this message, even in this page.
        message.open = false;
        answered.push(ref);
      }
      if (!end || chunk.length === 0) break;
      s.since = end;
    }
    // Save before confirming, so an answer is on disk before anyone is told.
    await save(s);
    for (const ref of answered) await settle(ref, 'Answer received.');
    return s;
  }
  /** @type {Promise<z.output<typeof state>>|undefined} */
  let pulled;
  return {
    name: 'matrix',
    approvers: { allows: (id) => id !== undefined && config.approvers.has(id) },
    async open(id, ask, legacy, prompt = '') {
      const { text, choices } = renderMatrix(id, ask, legacy);
      const before = await load();
      if (!before.since) {
        before.since = await start();
        await save(before);
      }
      const ref = await post({ msgtype: 'm.text', body: prompt + text });
      const s = await load();
      s.messages[ref] = { choices, open: true };
      await save(s);
      return ref;
    },
    async read(ref) {
      // One pass over new events per run, shared by every gate this run reads.
      const s = await (pulled ??= pull());
      const reading = s.readings[ref];
      return reading?.closed
        ? { ...reading, link: link(ref) }
        : { closed: false, link: link(ref) };
    },
    async reopen(ref) {
      const s = await load();
      const reading = s.readings[ref];
      if (reading)
        s.readings[ref] = { replies: reading.replies, closed: false };
      if (s.messages[ref]) s.messages[ref].open = true;
      await save(s);
      pulled = undefined;
    },
    async retire(ref) {
      const s = await load();
      const wasOpen = s.messages[ref]?.open;
      delete s.messages[ref];
      delete s.readings[ref];
      await save(s);
      if (wasOpen) await settle(ref, 'Answered elsewhere. Nothing to do here.');
    },
    async notify(text) {
      // Nothing recorded: a reply to it answers nothing.
      await post({ msgtype: 'm.notice', body: text });
    }
  };
}
