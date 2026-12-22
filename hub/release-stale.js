// A claim exists only while its task is in progress. Whatever wrote the task,
// clear a holder left on an open, blocked or deferred one. Each release is
// fenced on the holder and the last write (claims.js releaseClaim), so a task
// claimed again meanwhile is left alone. Runs after the native reclaim, which
// returns lapsed in-progress claims (reclaim.sh).
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { heldClaims, releaseClaim } from './claims.js';

/**
 * @param {string} directory
 * @param {{list?: typeof heldClaims, release?: typeof releaseClaim}} [deps]
 * @returns {Promise<string[]>} The released task ids.
 */
export async function releaseStale(
  directory,
  { list = heldClaims, release = releaseClaim } = {}
) {
  const released = [];
  for (const c of await list(directory, '')) {
    if (c.status === 'in_progress' || !c.updated) continue;
    const result = await release(
      directory,
      '',
      {
        id: c.id,
        holder: c.holder,
        updated: c.updated,
        reason: `${c.status}, so nobody is working on it`
      },
      undefined,
      undefined,
      'hub reclaim',
      // Not the owner's actor: owner attention counts owner/admin writes.
      'hub-reaper'
    );
    if (result === 'released') released.push(c.id);
  }
  return released;
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const ids = await releaseStale(
    process.env.BEADS_CONFIG_DIR ?? join(homedir(), '.config/beads-hub')
  );
  if (ids.length)
    console.info('released stale_claims=%d %s', ids.length, ids.join(' '));
}
