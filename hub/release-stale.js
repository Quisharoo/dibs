// Release claims a session left behind: an open task, no lease, and a holder
// shaped like a session (machine/tool/12 hex). Bare names such as `pro` or a
// person are deliberate assignments and stay. Each release is fenced on the
// holder and the last write (claims.js releaseClaim), so a task claimed again
// meanwhile is left alone. Runs after the native reclaim (reclaim.sh).
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { heldClaims, releaseClaim } from './claims.js';

export const SESSION_HOLDER = /^[a-z\d][\w.-]*\/[a-z\d][\w.-]*\/[a-f\d]{12}$/i;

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
    if (c.status !== 'open' || c.expires || !c.updated) continue;
    if (!SESSION_HOLDER.test(c.holder)) continue;
    const result = await release(
      directory,
      '',
      {
        id: c.id,
        holder: c.holder,
        updated: c.updated,
        reason: 'open with no lease; the session left without releasing it'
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
