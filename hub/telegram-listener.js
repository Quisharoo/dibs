import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { decisionNames } from './channels.js';
import { listenOnce, telegramConfig } from './inbox-telegram.js';

/**
 * Long-poll for as long as channels.json lists Telegram. Until it does, wait:
 * the owner page lists it on pairing, and answers must then arrive without a
 * deploy or restart. Listed without telegram.env is a fault, so it throws.
 *
 * @param {object} options
 * @param {string} options.directory - Hub configuration directory.
 * @param {string} options.stateDir
 * @param {typeof fetch} [options.send]
 * @param {number} [options.idle] - Milliseconds between looks while unlisted.
 * @param {AbortSignal} [options.signal] - Ends the loop, for tests.
 */
export async function listen({
  directory,
  stateDir,
  send = fetch,
  idle = 5000,
  signal
}) {
  while (!signal?.aborted) {
    if (!(await decisionNames(directory))?.includes('telegram')) {
      await sleep(idle, undefined, { signal }).catch(() => undefined);
      continue;
    }
    const config = await telegramConfig(directory);
    if (!config) throw new Error('Missing telegram.env');
    await listenOnce(config, stateDir, send);
  }
}

// The unit runs this through the `current` symlink, so compare real paths.
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    await listen({
      directory: join(homedir(), '.config/beads-hub'),
      stateDir: join(homedir(), '.local/state/beads-hub/channels/telegram')
    });
  } catch {
    // Fetch errors can include the token. Let systemd retry with fresh config.
    console.error(
      'Telegram listener failed. Check channel configuration and Bot API connectivity.'
    );
    process.exitCode = 1;
  }
}
