// The open human gates: what is waiting on the owner.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { coreTransport, gateTargets } from './inbox.js';
import { people } from './people.js';

const gates = z.object({
  has_more: z.boolean(),
  items: z.array(
    z.object({
      id: z.string(),
      status: z.string(),
      await_type: z.string().optional(),
      description: z.string().optional()
    })
  )
});

/**
 * @param {string} directory - Hub configuration directory.
 * @param {string} [core]
 * @param {typeof fetch} [send]
 * @param {string} [only] - Recheck just this gate during resolution.
 */
export async function openHumanGates(
  directory,
  core = 'http://127.0.0.1:18131',
  send = fetch,
  only
) {
  const token = (
    await readFile(join(directory, 'gateway-token'), 'utf8')
  ).trim();
  const result = await send(core + '/v0/beads/issues?type=gate&limit=1000', {
    headers: { Authorization: 'Bearer ' + token },
    redirect: 'error',
    signal: AbortSignal.timeout(10000)
  });
  if (!result.ok)
    throw new Error('Core refused the gate list: ' + result.status);
  const list = gates.parse(await result.json());
  if (list.has_more)
    throw new Error('Over 1000 open gates. Resolve stale ones: dibs gate list');
  const open = list.items.filter(
    (g) =>
      (only === undefined || g.id === only) &&
      g.await_type === 'human' &&
      g.status !== 'closed'
  );

  const two = people(directory)?.approvals_required === 2;
  const transport = coreTransport({ token, core, send });
  const rows = [];
  for (const gate of open) {
    // External owners must be able to revisit the channel thread. Two-person
    // decisions need the inbox's independent votes.
    try {
      const channelOnly =
        two || (await gateTargets(transport, gate.id)).external.size > 0;
      rows.push({ ...gate, channelOnly, unavailable: false });
    } catch (error) {
      // Keep the id visible to sync so it never retires a live card on a
      // transient read failure. Neither create a card nor accept a page answer.
      console.error('Cannot read waiting work for %s', gate.id, error);
      rows.push({ ...gate, channelOnly: false, unavailable: true });
    }
  }
  return rows;
}

/**
 * The alert timer and the owner page can race. Hold a process-independent
 * SQLite write lock across the fresh read and all writes to waiting beads.
 * Closing the connection (including on process exit) releases it.
 *
 * @param {string} directory
 * @param {()=>Promise<boolean>} apply
 */
export async function withGateLock(directory, apply) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(directory, 'gate-resolution.sqlite'));
  try {
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (/** @type {{errcode?:number}} */ (error).errcode === 5) return false;
      throw error;
    }
    return await apply();
  } finally {
    db.close();
  }
}
