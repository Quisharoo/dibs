import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { parseGate } from './human-gate.js';
import { askOf } from './inbox.js';

export const LABEL = z.string().regex(/^[a-z\d][\w:.-]{0,63}$/i);
// A label or a GitHub repository. projects.js turns the second into the first.
export const PROJECT_LABEL = z
  .string()
  .regex(
    /^(?:[a-z\d][\w:.-]{0,63}|(?:repo:)?[a-z\d][\w.-]{0,63}\/[\w.-]{1,100})$/i,
    'Use a label such as repo:myapp, or a GitHub repository as owner/name.'
  );
export const activityFilters = z.strictObject({
  label: z
    .array(PROJECT_LABEL)
    .min(1)
    .max(20)
    .optional()
    .describe(
      'Require all of these labels. Name a project by its label, such as repo:myapp, or its GitHub repository as owner/name. Former names of a renamed project match too.'
    ),
  label_any: z
    .array(PROJECT_LABEL)
    .min(1)
    .max(20)
    .optional()
    .describe(
      'Require at least one of these labels. Takes the same project names as label.'
    )
});

// One bounded page per section. Counts describe only the rows returned.
const limit = 100;
const defaults = z
  .strictObject({
    exclude_type: z.string().min(1),
    exclude_label: z.string().min(1)
  })
  .parse(
    JSON.parse(
      readFileSync(
        new URL('../scripts/beads-ready.json', import.meta.url),
        'utf8'
      )
    )
  );

// An explicit request for parked work opts back in, as in dibs ready.
/** @param {{label?: string[], label_any?: string[]}} [filters] */
export function readyFilters(filters = {}) {
  const { exclude_type, exclude_label } = defaults;
  return filters.label?.includes(exclude_label) ||
    filters.label_any?.includes(exclude_label)
    ? { exclude_type }
    : defaults;
}

const row = z.object({
  id: z.string().min(1).max(255),
  title: z.string().nullish(),
  status: z.string(),
  issue_type: z.string().nullish(),
  assignee: z.string().max(512).nullish(),
  started_at: z.iso.datetime({ offset: true }).nullish(),
  updated_at: z.iso.datetime({ offset: true }).nullish(),
  heartbeat_at: z.iso.datetime({ offset: true }).nullish(),
  lease_expires_at: z.iso.datetime({ offset: true }).nullish(),
  await_type: z.string().nullish(),
  description: z.string().nullish()
});
const page = z.object({
  items: z.array(row),
  has_more: z.boolean().optional(),
  next_cursor: z.string().nullish()
});

/** @param {z.infer<typeof row>} item */
function gateSummary(item) {
  const { data, blocks } = parseGate(item.description);
  const title = item.title?.trim();
  const fallback =
    title && title !== 'Gate: human' ? title : askOf(item.description ?? '');
  const headline = data
    ? data.kind === 'task'
      ? data.what
      : data.question
    : fallback.startsWith('{') || fallback.startsWith('[')
      ? 'Review gate details'
      : fallback;
  return {
    id: item.id,
    kind: data?.kind ?? 'legacy',
    headline: headline.replace(/\s+/g, ' ').slice(0, 160),
    blocks
  };
}

/** @param {z.infer<typeof row>} item */
function task(item) {
  return {
    id: item.id,
    title: item.title?.slice(0, 160),
    assignee: item.assignee,
    updated_at: item.updated_at
  };
}

/**
 * The caller has list access to this Space. Ready requires its own grant.
 *
 * @param {(path:string,params:Record<string,string|string[]|number>)=>Promise<unknown>} read
 * @param {boolean} readyAllowed
 * @param {()=>number} [clock]
 * @param {z.infer<typeof activityFilters>} [filters]
 */
export async function activity(
  read,
  readyAllowed,
  clock = Date.now,
  filters = {}
) {
  /**
   * @param {string} path
   * @param {Record<string,string|string[]>} params
   */
  async function section(path, params) {
    try {
      const result = page.parse(
        await read(path, { ...params, ...filters, limit })
      );
      const truncated =
        !!result.next_cursor ||
        (result.has_more ?? result.items.length >= limit) ||
        result.items.length > limit;
      return { truncated, items: result.items.slice(0, limit) };
    } catch {
      return null;
    }
  }
  const [work, inbox, ready] = await Promise.all([
    section('/issues', { status: ['in_progress', 'blocked'], brief: 'true' }),
    section('/issues', { status: 'open', type: 'gate' }),
    // Match dibs ready before pagination. The pinned contract compares both pages.
    readyAllowed
      ? section('/ready', {
          sort: 'priority',
          ...readyFilters(filters),
          brief: 'true'
        })
      : null
  ]);
  const now = clock();
  const current = [],
    expired = [],
    unleased = [],
    blocked = [];
  /** @type {Map<string,string[]>} */
  const holders = new Map();
  for (const item of work?.items ?? []) {
    if (item.issue_type === 'gate') continue;
    if (item.status === 'blocked') {
      blocked.push(task(item));
      continue;
    }
    if (item.status !== 'in_progress') continue;
    const { assignee, heartbeat_at, lease_expires_at } = item;
    const claim = {
      ...task(item),
      started_at: item.started_at,
      heartbeat_at,
      lease_expires_at
    };
    if (!lease_expires_at) unleased.push(claim);
    else if (Date.parse(lease_expires_at) <= now) expired.push(claim);
    else {
      current.push(claim);
      if (assignee) {
        const ids = holders.get(assignee) ?? [];
        ids.push(item.id);
        holders.set(assignee, ids);
      }
    }
  }
  const gates = inbox?.items
    .filter((i) => i.status === 'open' && i.await_type === 'human')
    .map(gateSummary);
  return {
    as_of: new Date(now).toISOString(),
    work: work
      ? {
          truncated: work.truncated,
          counts: {
            current: current.length,
            holders: holders.size,
            expired: expired.length,
            unleased: unleased.length,
            blocked: blocked.length
          },
          holders: Object.fromEntries(holders),
          current,
          expired,
          unleased,
          blocked
        }
      : { unavailable: 'read_failed' },
    inbox:
      inbox && gates
        ? { truncated: inbox.truncated, count: gates.length, items: gates }
        : { unavailable: 'read_failed' },
    ready: ready
      ? {
          truncated: ready.truncated,
          count: ready.items.length,
          items: ready.items.map(task)
        }
      : { unavailable: readyAllowed ? 'read_failed' : 'not_granted' }
  };
}
