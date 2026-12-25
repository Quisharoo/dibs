import { createHash } from 'node:crypto';

// Bounded views of core's rows. Core has no compact row, no relevance order
// and returns a task's comments all or not at all, so the gateway shapes them.

/** @typedef {Record<string, unknown>} Row */

/** What a brief row keeps: enough to choose a task, and nothing repeated. */
const BRIEF = [
  'id',
  'title',
  'status',
  'priority',
  'issue_type',
  'labels',
  'parent',
  'assignee',
  'await_type',
  'due_at',
  'defer_until',
  'closed_at',
  'dependency_count',
  'dependent_count',
  'comment_count'
];

/** @param {unknown} value
 * @returns {value is Row} */
const isRow = (value) =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** @param {Row} row
 * @param {string[]} keys
 * @returns {Row} */
const pick = (row, keys) =>
  Object.fromEntries(
    keys.flatMap((key) => (row[key] === undefined ? [] : [[key, row[key]]]))
  );

/**
 * Whether a held task's lease still runs. A lapsed claim can be taken over, so
 * the assignee alone would mislead.
 *
 * @param {Row} row
 * @param {number} now
 */
function claimState(row, now) {
  if (row.status !== 'in_progress') return {};
  return {
    claim:
      typeof row.lease_expires_at !== 'string'
        ? 'unleased'
        : Date.parse(row.lease_expires_at) > now
          ? 'active'
          : 'expired'
  };
}

/**
 * @param {unknown} page
 * @param {number} [now]
 */
export function briefPage(page, now = Date.now()) {
  if (!isRow(page) || !Array.isArray(page.items)) return page;
  return {
    ...page,
    items: page.items.map((row) =>
      isRow(row) ? { ...pick(row, BRIEF), ...claimState(row, now) } : row
    )
  };
}

/** @param {unknown} value */
const digest = (value) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 12);

/**
 * How well a row answers q, best first: the ID, the whole title, the start of
 * the title, a whole word or phrase in it, then any other substring.
 *
 * @param {Row} row
 * @param {string} q
 */
function rank(row, q) {
  const wanted = q.toLowerCase();
  const title = String(row.title ?? '')
    .trim()
    .toLowerCase();
  if (String(row.id).toLowerCase() === wanted) return 0;
  if (title === wanted) return 1;
  const word = /[\p{L}\p{N}_]/u;
  let whole = false;
  for (
    let at = title.indexOf(wanted);
    at !== -1;
    at = title.indexOf(wanted, at + 1)
  ) {
    // One code point each side, so an astral letter is not read as half.
    const before = [...title.slice(Math.max(0, at - 2), at)].at(-1) ?? '';
    const after = [...title.slice(at + wanted.length).slice(0, 2)][0] ?? '';
    if (word.test(before) || word.test(after)) continue;
    if (at === 0) return 2;
    whole = true;
  }
  return whole ? 3 : 4;
}

/** @typedef {[number, number, string]} Key */

/** @param {Row} row
 * @param {string} q
 * @returns {Key} */
const sortKey = (row, q) => [
  rank(row, q),
  -(Date.parse(String(row.created_at)) || 0),
  String(row.id)
];

/** @param {Key} a
 * @param {Key} b */
const compare = (a, b) =>
  a[0] - b[0] || a[1] - b[1] || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0);

const RANKED = 'ranked.';
/** Rows read to rank one search, in pages of 100. */
export const RANK_LIMIT = 500;

/** @param {string | undefined} cursor */
export const isRankedCursor = (cursor) => !!cursor?.startsWith(RANKED);

/**
 * A cursor holds the last row's sort key, not a position. Its parts do not
 * change as work moves on, so a task filed or closed between pages neither
 * repeats another row nor hides one.
 *
 * @param {string} cursor
 * @param {unknown} filters
 * @returns {Key | undefined}
 */
function readCursor(cursor, filters) {
  try {
    const [hash, ...key] = JSON.parse(
      Buffer.from(cursor.slice(RANKED.length), 'base64url').toString('utf8')
    );
    const [tier, created, id] = key;
    if (
      hash === digest(filters) &&
      typeof tier === 'number' &&
      typeof created === 'number' &&
      typeof id === 'string'
    )
      return [tier, created, id];
  } catch {
    // Not one of ours: refused below like a cursor from another search.
  }
}

/**
 * Order every match by relevance and return one page, or undefined when there
 * are too many to rank and core's own order has to do.
 *
 * @param {(cursor?: string) => Promise<unknown>} read - One core page of 100.
 * @param {{q: string, limit: number, cursor?: string, filters: unknown}} options
 * @param {(message: string) => Error} refuse
 */
export async function rankedPage(read, { q, limit, cursor, filters }, refuse) {
  const after = cursor ? readCursor(cursor, filters) : undefined;
  if (cursor && !after)
    throw refuse(
      'This cursor belongs to another search. Keep q and the filters unchanged, or start again without cursor.'
    );
  /** @type {Map<string, Row>} */
  const rows = new Map();
  let next;
  do {
    const page = await read(next);
    if (!isRow(page) || !Array.isArray(page.items)) return page;
    for (const row of page.items) if (isRow(row)) rows.set(String(row.id), row);
    next = typeof page.next_cursor === 'string' ? page.next_cursor : undefined;
    // A search that grew past the limit midway keeps going to finish its pages.
    if (next && rows.size >= RANK_LIMIT * (after ? 2 : 1)) {
      if (!after) return undefined;
      throw refuse(
        'This search now matches too many tasks to continue. Narrow q or the filters and start again.'
      );
    }
  } while (next);
  const sorted = [...rows.values()]
    .map((row) => ({ row, key: sortKey(row, q) }))
    .filter(({ key }) => !after || compare(key, after) > 0)
    .sort((a, b) => compare(a.key, b.key));
  const items = sorted.slice(0, limit);
  const has_more = sorted.length > limit;
  return {
    items: items.map(({ row }) => row),
    has_more,
    ...(has_more
      ? {
          next_cursor:
            RANKED +
            Buffer.from(
              JSON.stringify([digest(filters), ...items[limit - 1].key])
            ).toString('base64url')
        }
      : {})
  };
}

const TEXTS = /** @type {const} */ ([
  'description',
  'acceptance_criteria',
  'design',
  'notes'
]);
export const SECTIONS = /** @type {const} */ ([...TEXTS, 'comments']);
/** Characters of each text a compact task shows. */
const EXCERPT = 1500;
const RECENT_COMMENTS = 3;
const COMMENT_EXCERPT = 600;
const LINKS = 20;
/** Characters of one section page. A longer single comment still comes whole. */
const SECTION_PAGE = 8000;

/**
 * Move a cut off the middle of a surrogate pair.
 *
 * @param {string} text
 * @param {number} at
 */
function boundary(text, at) {
  const code = text.charCodeAt(at);
  return at > 0 && code >= 0xdc00 && code <= 0xdfff ? at - 1 : at;
}

/** @param {Row} issue
 * @returns {Row[]} Newest first, as core returns them oldest first. */
const newestComments = (issue) =>
  (Array.isArray(issue.comments) ? issue.comments : []).filter(isRow).reverse();

/** @param {Row} comment */
const commentRow = (comment) =>
  pick(comment, ['id', 'author', 'created_at', 'text']);

/** What a compact task states itself. Everything else it lists as omitted. */
const COMPACT = [
  ...BRIEF,
  'lease_expires_at',
  'updated_at',
  'close_reason',
  'revision'
];

/**
 * A task in a few thousand characters. Every cut is named in `truncated` with
 * how to read the rest, and every field left out is named in `omitted_fields`.
 *
 * @param {unknown} issue
 * @param {number} [now]
 */
export function compactIssue(issue, now = Date.now()) {
  if (!isRow(issue)) return issue;
  /** @type {Row} */
  const result = { ...pick(issue, COMPACT), ...claimState(issue, now) };
  /** @type {Row} */
  const truncated = {};
  for (const key of TEXTS) {
    const text = issue[key];
    if (typeof text !== 'string' || !text) continue;
    if (text.length <= EXCERPT) {
      result[key] = text;
      continue;
    }
    // Notes are appended to, so their end is the current state.
    const tail = key === 'notes';
    result[key] = tail
      ? text.slice(boundary(text, text.length - EXCERPT))
      : text.slice(0, boundary(text, EXCERPT));
    truncated[key] = {
      shown: tail ? 'end' : 'start',
      characters: String(result[key]).length,
      total_characters: text.length
    };
  }
  if (Array.isArray(issue.dependencies) && issue.dependencies.length) {
    const links = issue.dependencies.filter(isRow);
    // An open blocker matters more than a finished one.
    links.sort(
      (a, b) => Number(a.status === 'closed') - Number(b.status === 'closed')
    );
    result.dependencies = links
      .slice(0, LINKS)
      .map((link) => pick(link, ['id', 'title', 'status', 'dependency_type']));
    if (links.length > LINKS)
      truncated.dependencies = {
        shown: LINKS,
        total: links.length,
        read: 'view full'
      };
  }
  const comments = newestComments(issue);
  if (comments.length) {
    const recent = comments.slice(0, RECENT_COMMENTS);
    let cut = 0;
    result.recent_comments = recent.map((comment) => {
      const row = commentRow(comment);
      if (typeof row.text !== 'string' || row.text.length <= COMMENT_EXCERPT)
        return row;
      cut++;
      return {
        ...row,
        text: row.text.slice(0, boundary(row.text, COMMENT_EXCERPT)),
        total_characters: row.text.length
      };
    });
    if (cut || comments.length > recent.length)
      truncated.comments = {
        shown: recent.length,
        shortened: cut,
        total: comments.length
      };
  }
  if (Object.keys(truncated).length) {
    result.truncated = truncated;
    result.read_more =
      'Pass section with a name from truncated to page through its full text, or view "full" for everything.';
  }
  const omitted = Object.keys(issue).filter(
    (key) =>
      key !== 'comments' &&
      !COMPACT.includes(key) &&
      !Object.hasOwn(result, key)
  );
  if (omitted.length) result.omitted_fields = omitted;
  return result;
}

/**
 * One page of a task's full text or comments.
 *
 * @param {unknown} issue
 * @param {typeof SECTIONS[number]} section
 * @param {string | undefined} cursor
 * @param {(message: string) => Error} refuse
 */
export function sectionPage(issue, section, cursor, refuse) {
  if (!isRow(issue)) return issue;
  const head = { ...pick(issue, ['id', 'revision']), section };
  const restart = () =>
    refuse(
      `The ${section} changed or this cursor is not for it. Start again without cursor.`
    );
  if (section === 'comments') {
    const all = newestComments(issue);
    // A comment ID stays put when newer comments arrive.
    const start = cursor
      ? all.findIndex((comment) => comment.id === cursor) + 1
      : 0;
    if (cursor && !start) throw restart();
    const comments = [];
    let size = 0;
    for (const comment of all.slice(start)) {
      size += String(comment.text ?? '').length;
      if (comments.length && size > SECTION_PAGE) break;
      comments.push(commentRow(comment));
    }
    const more = start + comments.length < all.length;
    return {
      ...head,
      order: 'newest first',
      total: all.length,
      comments,
      ...(more ? { next_cursor: comments.at(-1)?.id } : {})
    };
  }
  const text = typeof issue[section] === 'string' ? issue[section] : '';
  const version = digest(text);
  const [offset, seen] = cursor?.split('.') ?? ['0', version];
  const start = Number(offset);
  if (
    !/^\d+$/.test(offset) ||
    seen !== version ||
    (cursor && start >= text.length)
  )
    throw restart();
  const end = Math.min(
    text.length,
    boundary(text, Math.min(text.length, start + SECTION_PAGE))
  );
  return {
    ...head,
    start,
    total_characters: text.length,
    text: text.slice(start, end),
    ...(end < text.length ? { next_cursor: `${end}.${version}` } : {})
  };
}
