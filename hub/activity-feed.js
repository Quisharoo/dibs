// Post bead status changes (claimed, closed, blocked, reopened) to configured
// outbound targets. Polls the core for beads updated since a saved cursor and
// diffs each against the status and assignee it last saw, so ordinary edits
// stay quiet. Messages carry id, title, status and actor only: never a
// description, notes, or a gate's contents (the core leaves gates out of
// listings).
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

// The core stores updated_at to the second, so each poll re-reads a margin
// before the cursor. The status cache keeps the overlap from repeating events.
export const OVERLAP_MS = 2 * 60 * 1000;
// An event no target accepted within a day is dropped, and so is its sent key.
export const KEEP_MS = 24 * 60 * 60 * 1000;

const filters = {
  labels: z.array(z.string().min(1)).min(1).optional(),
  maxPriority: z.number().int().min(0).max(4).optional()
};
const target = z.strictObject({
  url: z.string().url().startsWith('https://'),
  format: z.enum(['json', 'slack', 'discord', 'ntfy']).optional(),
  ...filters
});
const config = z.object({ targets: z.array(target).min(1) });
/** @typedef {z.infer<typeof target>} Target */

const page = z.object({
  has_more: z.boolean(),
  next_cursor: z.string().nullish(),
  items: z.array(
    z.object({
      id: z.string(),
      title: z.string().nullish(),
      status: z.string(),
      assignee: z.string().nullish(),
      priority: z.number().nullish(),
      labels: z.array(z.string()).nullish(),
      updated_at: z.string()
    })
  )
});
/** @typedef {z.infer<typeof page>['items'][number]} Item */

/**
 * What a message may say. Built field by field, so nothing else of a bead
 * can reach a target.
 *
 * @typedef {object} Event
 * @property {'claimed'|'closed'|'blocked'|'reopened'} event
 * @property {string} id
 * @property {string} title
 * @property {string} status
 * @property {string|null} from
 * @property {string|null} actor
 * @property {string} at
 */

/**
 * @typedef {object} State
 * @property {string|null} cursor - Latest updated_at seen.
 * @property {Record<string, {status:string, assignee:string|null}>} beads
 * @property {{key:string, event:Event, targets:string[], queued:number}[]} outbox
 * @property {Record<string, number>} sent - Event key and target to when it was sent.
 */

/** @param {string} file */
async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT')
      return undefined;
    throw error;
  }
}

/**
 * A stable name for a target that keeps its URL out of the state file.
 *
 * @param {Target} t
 */
export function targetId(t) {
  return createHash('sha256')
    .update(JSON.stringify(t))
    .digest('hex')
    .slice(0, 16);
}

/**
 * The transition from what was last seen, or null for an edit that changed
 * neither status nor claim.
 *
 * @param {{status:string, assignee:string|null}|undefined} before - Undefined for a new bead.
 * @param {Item} item
 * @returns {Event|null}
 */
export function transition(before, item) {
  const prior = before ?? { status: 'open', assignee: null };
  const assignee = item.assignee || null;
  /** @type {Event['event']|null} */
  let event = null;
  if (item.status === 'closed' && prior.status !== 'closed') event = 'closed';
  else if (item.status === 'blocked' && prior.status !== 'blocked')
    event = 'blocked';
  else if (
    item.status === 'in_progress' &&
    assignee &&
    (prior.status !== 'in_progress' || prior.assignee !== assignee)
  )
    event = 'claimed';
  else if (item.status === 'open' && prior.status === 'closed')
    event = 'reopened';
  if (!event) return null;
  return {
    event,
    id: item.id,
    title: (item.title ?? '').slice(0, 200),
    status: item.status,
    from: before ? prior.status : null,
    actor: assignee ?? prior.assignee,
    at: item.updated_at
  };
}

/**
 * @param {Target} t
 * @param {Item} item
 */
function wants(t, item) {
  if (t.labels && !t.labels.some((l) => item.labels?.includes(l))) return false;
  if (t.maxPriority !== undefined && (item.priority ?? 4) > t.maxPriority)
    return false;
  return true;
}

/** @param {Event} e */
export function line(e) {
  const by = e.actor ? ` by ${e.actor}` : '';
  return `${e.id} ${e.event}${by}: ${e.title}`;
}

/**
 * @param {object} options
 * @param {string} options.directory - Hub configuration directory.
 * @param {string} options.stateFile
 * @param {string} [options.core]
 * @param {typeof fetch} [options.send]
 * @param {() => number} [options.now]
 * @returns {Promise<number>} Messages sent.
 */
export async function activityFeed({
  directory,
  stateFile,
  core = 'http://127.0.0.1:18131',
  send = fetch,
  now = Date.now
}) {
  const raw = await readJson(join(directory, 'activity-feed.json'));
  if (!raw) {
    console.error('Activity feed requires activity-feed.json in %s', directory);
    return 0;
  }
  const { targets } = config.parse(raw);
  const byId = new Map(targets.map((t) => [targetId(t), t]));
  const token = (
    await readFile(join(directory, 'gateway-token'), 'utf8')
  ).trim();
  /** @type {State|undefined} */
  const saved = await readJson(stateFile);
  const seeding = !saved;
  /** @type {State} */
  const state = saved ?? { cursor: null, beads: {}, outbox: [], sent: {} };

  // Read every bead changed since the cursor, closed ones included.
  const since =
    state.cursor &&
    new Date(Date.parse(state.cursor) - OVERLAP_MS)
      .toISOString()
      .replace(/\.\d+Z$/, 'Z');
  /** @type {Item[]} */
  const items = [];
  for (let cursor = null, more = true; more;) {
    const query = new URLSearchParams({ all: 'true', limit: '1000' });
    if (since) query.set('updated_after', since);
    if (cursor) query.set('cursor', cursor);
    const result = await send(core + '/v0/beads/issues?' + query, {
      headers: { Authorization: 'Bearer ' + token },
      redirect: 'error',
      signal: AbortSignal.timeout(10000)
    });
    if (!result.ok)
      throw new Error('Core refused the issue list: ' + result.status);
    const body = page.parse(await result.json());
    items.push(...body.items);
    more = body.has_more;
    cursor = body.next_cursor ?? null;
    if (more && !cursor) throw new Error('Core paged without a cursor');
  }

  for (const item of items) {
    const event = seeding ? null : transition(state.beads[item.id], item);
    state.beads[item.id] = {
      status: item.status,
      assignee: item.assignee || null
    };
    if (!state.cursor || item.updated_at > state.cursor)
      state.cursor = item.updated_at;
    if (!event) continue;
    const key = `${event.id}|${event.event}|${event.at}`;
    const to = [...byId]
      .filter(([id, t]) => wants(t, item) && !(`${key}|${id}` in state.sent))
      .map(([id]) => id);
    if (to.length && !state.outbox.some((o) => o.key === key))
      state.outbox.push({ key, event, targets: to, queued: now() });
  }
  if (seeding) console.info('seeded %d beads; nothing sent', items.length);

  let sent = 0;
  for (const entry of state.outbox) {
    /** @type {string[]} */
    const left = [];
    for (const id of entry.targets) {
      const t = byId.get(id);
      // Removed or edited since it was queued.
      if (!t || `${entry.key}|${id}` in state.sent) continue;
      const failure = await deliver(t, entry.event).catch(
        (/** @type {Error} */ error) => error.message
      );
      if (failure) {
        console.error(
          '%s %s to a target failed: %s',
          entry.event.id,
          entry.event.event,
          failure
        );
        left.push(id);
        continue;
      }
      state.sent[`${entry.key}|${id}`] = now();
      sent++;
      console.info('sent %s %s', entry.event.id, entry.event.event);
    }
    entry.targets = left;
  }
  state.outbox = state.outbox.filter((o) => {
    if (!o.targets.length) return false;
    if (now() - o.queued < KEEP_MS) return true;
    console.error(
      'dropped %s %s after a day of failures',
      o.event.id,
      o.event.event
    );
    return false;
  });
  for (const [key, at] of Object.entries(state.sent))
    if (now() - at >= KEEP_MS) delete state.sent[key];

  await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 });
  await writeFile(stateFile + '.tmp', JSON.stringify(state) + '\n', {
    mode: 0o600
  });
  await rename(stateFile + '.tmp', stateFile);
  return sent;

  /**
   * @param {Target} t
   * @param {Event} event
   * @returns {Promise<string|null>} Why it failed, or null.
   */
  async function deliver(t, event) {
    const format = t.format ?? 'json';
    const text = line(event);
    const body =
      format === 'ntfy'
        ? text
        : JSON.stringify(
            format === 'slack'
              ? { text }
              : format === 'discord'
                ? { content: text }
                : event
          );
    const hook = await send(t.url, {
      method: 'POST',
      headers: {
        'Content-Type': format === 'ntfy' ? 'text/plain' : 'application/json'
      },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(10000)
    });
    return hook.ok ? null : `webhook answered ${hook.status}`;
  }
}

// The unit runs this through the `current` symlink, so compare real paths.
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await activityFeed({
    directory: join(homedir(), '.config/beads-hub'),
    stateFile: join(homedir(), '.local/state/beads-hub/activity-feed.json')
  });
}
