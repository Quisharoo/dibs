// How long work takes, for any process kept as beads: one lifecycle (created,
// started, closed) measured per label, so a new kind of work is measured the
// day it gets a label, with no code of its own. Gates are their own group:
// their wait is the owner's response time.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

const row = z.object({
  id: z.string(),
  issue_type: z.string().optional(),
  labels: z.array(z.string()).nullish(),
  created_at: z.string().nullish(),
  started_at: z.string().nullish(),
  closed_at: z.string().nullish()
});
const page = z.object({
  items: z.array(row),
  has_more: z.boolean().optional(),
  next_cursor: z.string().nullish()
});

/**
 * @typedef {object} Stage
 * @property {number} count
 * @property {number} [median] - Hours.
 * @property {number} [p90] - Hours.
 */
/**
 * @typedef {object} Flow
 * @property {string} group - A label, `gates`, or `all`.
 * @property {number} done - Closed in the window.
 * @property {Stage} wait - Created to started (claimed).
 * @property {Stage} work - Started to closed.
 * @property {Stage} total - Created to closed.
 */

/** @param {number[]} hours @returns {Stage} */
function stage(hours) {
  const sorted = hours.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return { count: 0 };
  const at = (/** @type {number} */ q) =>
    sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
  return { count: sorted.length, median: at(0.5), p90: at(0.9) };
}

const span = (
  /** @type {string|null|undefined} */ a,
  /** @type {string|null|undefined} */ b
) => (a && b ? (Date.parse(b) - Date.parse(a)) / 3600000 : NaN);

/**
 * Stage durations for beads closed in the window, per label, busiest first.
 * Repository labels name where work lands, not what kind it is, so they are
 * left out.
 *
 * @param {z.infer<typeof row>[]} closed
 * @param {number} [since] - Epoch ms; earlier closes are ignored.
 * @returns {Flow[]}
 */
export function flowStats(closed, since = 0) {
  /** @type {Map<string, z.infer<typeof row>[]>} */
  const groups = new Map([['all', []]]);
  for (const item of closed) {
    if (!(Date.parse(item.closed_at ?? '') >= since)) continue;
    const names =
      item.issue_type === 'gate'
        ? ['gates']
        : ['all', ...(item.labels ?? []).filter((l) => !l.startsWith('repo:'))];
    for (const name of names)
      groups.set(name, [...(groups.get(name) ?? []), item]);
  }
  return [...groups]
    .map(([group, items]) => ({
      group,
      done: items.length,
      wait: stage(items.map((i) => span(i.created_at, i.started_at))),
      work: stage(items.map((i) => span(i.started_at, i.closed_at))),
      total: stage(items.map((i) => span(i.created_at, i.closed_at)))
    }))
    .filter((f) => f.done)
    .sort((a, b) =>
      a.group === 'all' ? -1 : b.group === 'all' ? 1 : b.done - a.done
    );
}

/**
 * Beads closed since `since`, newest first, read from core over loopback.
 *
 * @param {string} directory
 * @param {number} since
 * @param {string} [core]
 * @param {typeof fetch} [send]
 */
export async function recentlyClosed(
  directory,
  since,
  core = 'http://127.0.0.1:18131',
  send = fetch
) {
  const token = (
    await readFile(join(directory, 'gateway-token'), 'utf8')
  ).trim();
  /** @type {z.infer<typeof row>[]} */
  const items = [];
  let cursor = '';
  for (let i = 0; i < 10; i++) {
    const query = new URLSearchParams({
      status: 'closed',
      sort: 'closed',
      limit: '500'
    });
    if (cursor) query.set('cursor', cursor);
    const result = await send(core + '/v0/beads/issues?' + query, {
      headers: { Authorization: 'Bearer ' + token },
      redirect: 'error',
      signal: AbortSignal.timeout(10000)
    });
    if (!result.ok)
      throw new Error('Core refused the closed list: ' + result.status);
    const list = page.parse(await result.json());
    items.push(...list.items);
    const last = list.items.at(-1)?.closed_at;
    if (
      !list.has_more ||
      !list.next_cursor ||
      (last && Date.parse(last) < since)
    )
      break;
    cursor = list.next_cursor;
  }
  return items;
}

/** @param {number|undefined} h */
export function hours(h) {
  if (h === undefined) return '–';
  if (h < 1) return Math.round(h * 60) + 'm';
  if (h < 48)
    return (Math.round(h * 10) / 10).toString().replace(/\.0$/, '') + 'h';
  return Math.round(h / 24) + 'd';
}
