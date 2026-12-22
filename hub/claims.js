// Held claims, and the owner's release of an abandoned one from /admin
// (decision 0004). The page reads and writes core over loopback with the
// gateway token, so this module builds every request body itself and takes
// only the bead id, holder, claim start and reason from the owner's form.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

/** The actor core records for a release from /admin. No machine is named so. */
export const OWNER_RELEASE_ACTOR = 'owner/admin';
// Every page reads at most this many unclosed beads.
const PAGE = 500;
const PAGES = 4;

const row = z.object({
  id: z.string(),
  title: z.string().optional(),
  status: z.string(),
  issue_type: z.string().optional(),
  assignee: z.string().nullish(),
  started_at: z.string().nullish(),
  heartbeat_at: z.string().nullish(),
  lease_expires_at: z.string().nullish(),
  updated_at: z.string().nullish(),
  labels: z.array(z.string()).nullish(),
  metadata: z.record(z.string(), z.unknown()).nullish()
});
const page = z.object({
  items: z.array(row),
  has_more: z.boolean().optional(),
  next_cursor: z.string().nullish()
});

/**
 * @typedef {object} Claim
 * @property {string} id
 * @property {string} title
 * @property {string} status
 * @property {string} holder
 * @property {string} started - When the claim started.
 * @property {string} [heartbeat] - Last lease renewal, if the claim has a lease.
 * @property {string} [expires] - When the lease lapses without a renewal.
 * @property {string} [updated] - The last real write; the page's fence on release.
 * @property {boolean} dispatched - Dispatched beads go straight back to the queue.
 * @property {string} [pr] - The PR the bead names, which can still merge itself.
 */

/**
 * @param {string} directory
 * @param {string} project
 * @param {string} core
 * @param {typeof fetch} send
 */
function client(directory, project, core, send) {
  /**
   * @param {string} path - Under /v0/beads/.
   * @param {object} [body] - A write's JSON body.
   * @param {string} [method]
   */
  return async (path, body, method = body ? 'POST' : 'GET') => {
    const token = (
      await readFile(join(directory, 'gateway-token'), 'utf8')
    ).trim();
    return send(core + '/v0/beads/' + path, {
      method,
      body: body && JSON.stringify(body),
      headers: {
        Authorization: 'Bearer ' + token,
        // Core serves one project; the scheduled job need not name it.
        ...(project ? { 'Bd-Project-Id': project } : {}),
        'Content-Type': 'application/json'
      },
      redirect: 'error',
      signal: AbortSignal.timeout(10000)
    });
  };
}

/** @param {z.infer<typeof row>} item - @returns {Claim} */
function claim(item) {
  const meta = item.metadata ?? {};
  const pr = meta.pr ?? meta.verify_pr;
  return {
    id: item.id,
    title: item.title ?? '',
    status: item.status,
    holder: item.assignee ?? '',
    started: item.started_at ?? '',
    heartbeat: item.heartbeat_at ?? undefined,
    expires: item.lease_expires_at ?? undefined,
    updated: item.updated_at ?? undefined,
    dispatched: (item.labels ?? []).includes('dispatch'),
    pr:
      typeof pr === 'string' || typeof pr === 'number' ? String(pr) : undefined
  };
}

/**
 * Beads someone holds: an assignee on any unclosed bead. Stalest
 * renewal first, so an abandoned claim sits at the top.
 *
 * @param {string} directory
 * @param {string} project
 * @param {string} [core]
 * @param {typeof fetch} [send]
 * @returns {Promise<Claim[]>}
 */
export async function heldClaims(
  directory,
  project,
  core = 'http://127.0.0.1:18131',
  send = fetch
) {
  const call = client(directory, project, core, send);
  /** @type {Claim[]} */
  const claims = [];
  let cursor = '';
  for (let i = 0; i < PAGES; i++) {
    const query = new URLSearchParams([
      ['status', 'in_progress'],
      ['status', 'open'],
      ['status', 'blocked'],
      ['status', 'deferred'],
      ['limit', String(PAGE)]
    ]);
    if (cursor) query.set('cursor', cursor);
    const result = await call('issues?' + query);
    if (!result.ok)
      throw new Error('Core refused the claim list: ' + result.status);
    const list = page.parse(await result.json());
    for (const item of list.items)
      if (item.assignee && item.issue_type !== 'gate') claims.push(claim(item));
    if (!list.has_more || !list.next_cursor) break;
    cursor = list.next_cursor;
  }
  const renewed = (/** @type {Claim} */ c) =>
    Date.parse(c.heartbeat ?? c.updated ?? c.started) || 0;
  return claims.sort((a, b) => renewed(a) - renewed(b));
}

/**
 * Release one claim the owner chose on /admin, in one atomic write.
 *
 * The page's form carries the holder and the bead's `updated_at`. Lease
 * renewals leave both alone; any real write, a release and re-claim included,
 * moves `updated_at`. The hub re-reads the bead and writes nothing if either
 * differs. It then sends one update that clears the holder, reopens a bead in
 * progress and adds the note, fenced by core on the revision it just read
 * (`expected_version`) and on the holder (`expected_assignee`). So a claim
 * that moved or was taken again at any point since the page loaded is left
 * alone. Never `force`.
 *
 * @param {string} directory
 * @param {string} project
 * @param {{id: string, holder: string, updated: string, reason?: string}} choice
 * @param {string} [core]
 * @param {typeof fetch} [send]
 * @param {string} [by] - Who released it, for the bead's note.
 * @param {string} [actor] - Core's actor: the owner's, unless a job releases it.
 * @returns {Promise<'released'|'moved'|'missing'>}
 */
export async function releaseClaim(
  directory,
  project,
  choice,
  core = 'http://127.0.0.1:18131',
  send = fetch,
  by = 'owner via /admin',
  actor = OWNER_RELEASE_ACTOR
) {
  const { id, holder, updated } = choice;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id) || !holder.trim() || !updated)
    return 'missing';
  const call = client(directory, project, core, send);
  const path = 'issues/' + encodeURIComponent(id);
  const shown = await call(path);
  if (shown.status === 404) return 'missing';
  if (!shown.ok) throw new Error('Core refused the bead read: ' + shown.status);
  const current = row
    .extend({ revision: z.string() })
    .parse(await shown.json());
  if (
    current.assignee !== holder ||
    (current.updated_at ?? '') !== updated ||
    current.status === 'closed'
  )
    return 'moved';
  const reason =
    (choice.reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 500) ||
    'abandoned';
  const released = await call(
    path,
    {
      actor,
      expected_version: current.revision,
      expected_assignee: holder,
      patch: {
        assignee: '',
        ...(current.status === 'in_progress' ? { status: 'open' } : {}),
        append_notes: `Released ${holder}'s claim (${by}): ${reason}`
      }
    },
    'PATCH'
  );
  if (released.status === 409) return 'moved';
  if (!released.ok)
    throw new Error('Core refused the release: ' + released.status);
  return 'released';
}
