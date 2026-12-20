import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { decisionNames } from './channels.js';
import { listenOnce, telegramConfig } from './inbox-telegram.js';

const directory = join(homedir(), '.config/beads-hub');
const stateDir = join(homedir(), '.local/state/beads-hub/channels/telegram');

try {
  while ((await decisionNames(directory))?.includes('telegram')) {
    const config = await telegramConfig(directory);
    if (!config) throw new Error('Missing telegram.env');
    await listenOnce(config, stateDir);
  }
} catch {
  // Fetch errors can include the token. Let systemd retry with fresh config.
  console.error(
    'Telegram listener failed. Check channel configuration and Bot API connectivity.'
  );
  process.exitCode = 1;
}
