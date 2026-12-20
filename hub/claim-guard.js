import { z } from 'zod';

const issue = z.object({
  id: z.string(),
  status: z.string(),
  assignee: z.string().nullish(),
  revision: z.string().min(1)
});
export class ClaimConflict extends Error {
  constructor() {
    super('Claim changed. Read the issue and check ownership before retrying.');
  }
}

/**
 * Bind a gateway write to the snapshot it authorized. Core evaluates both
 * predicates in the write transaction. Never replace a client's older revision.
 * Claim itself already performs its own compare-and-set. Comments and dependency
 * links are collaborative, not edits to the holder's issue fields.
 *
 * @param {string} path - Core path after /v0/beads.
 * @param {Record<string, unknown>} body
 * @param {(id:string)=>Promise<unknown>} read
 */
export async function guardClaim(path, body, read) {
  /**
   * @param {unknown} id
   * @param {Record<string,unknown>} edit
   * @param {boolean} close
   */
  async function guard(id, edit, close) {
    if (
      typeof id !== 'string' ||
      !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,254}$/.test(id)
    )
      throw new ClaimConflict();
    const row = issue.parse(await read(id));
    if (row.id !== id) throw new ClaimConflict();
    // ops-sync explicitly closes merged claims against its own snapshot.
    const override =
      close &&
      path.endsWith(':close') &&
      edit.force === true &&
      typeof edit.expected_version === 'string';
    if (
      !override &&
      row.status === 'in_progress' &&
      row.assignee &&
      row.assignee !== body.actor
    )
      throw new ClaimConflict();
    // Reopening one's own claim gives it up. Without the holder cleared in
    // the same write, the task is open with no lease yet still assigned, so
    // no other session can claim or close it (hub-dk0c3).
    const patch = /** @type {Record<string, unknown> | undefined} */ (
      edit.patch && typeof edit.patch === 'object' ? edit.patch : undefined
    );
    if (
      !close &&
      patch?.status === 'open' &&
      !('assignee' in patch) &&
      row.status === 'in_progress' &&
      row.assignee &&
      row.assignee === body.actor
    )
      patch.assignee = '';
    if (!close) edit.expected_assignee ??= row.assignee ?? '';
    edit.expected_version ??= row.revision;
  }
  if (path === '/issues:batchApply') {
    if (!Array.isArray(body.items) || body.items.length > 1000)
      throw new ClaimConflict();
    // Core resolves key references only to creates in this transaction.
    // Fence each existing row on its first edit. Later edits (e.g. rename
    // then close) see the preceding edit's revision inside the atomic batch.
    const checked = new Set();
    for (const item of body.items) {
      const edit = item?.update ?? item?.close;
      if (!edit) continue;
      const target = edit.target;
      if (target?.key && !target.id) continue;
      if (!target?.id) throw new ClaimConflict();
      if (checked.has(target.id)) continue;
      await guard(target.id, edit, !!item.close);
      checked.add(target.id);
    }
  } else if (path === '/issues:batchClose') {
    // Native batch close enforces each assignee but has no revision field.
    if (body.force === true) throw new ClaimConflict();
  } else if (path.endsWith(':casMetadata')) {
    // Native metadata CAS accepts only a key and value predicate. Never
    // change its equality semantics by converting it to a whole issue edit.
    await guard(
      path.slice('/issues/'.length, -':casMetadata'.length),
      {},
      false
    );
  } else if (path.endsWith(':close')) {
    await guard(path.slice('/issues/'.length, -':close'.length), body, true);
  } else if (/^\/issues\/[^:]+$/.test(path) && body.claim !== true) {
    await guard(path.slice('/issues/'.length), body, false);
  }
}
