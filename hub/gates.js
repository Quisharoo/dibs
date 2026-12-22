// The open human gates: what is waiting on the owner.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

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
 */
export async function openHumanGates(
  directory,
  core = 'http://127.0.0.1:18131',
  send = fetch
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
  return list.items.filter(
    (g) => g.await_type === 'human' && g.status !== 'closed'
  );
}

/**
 * Two answers to one gate can race. Hold a process-independent SQLite write
 * lock across the fresh read and all writes to waiting beads.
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
