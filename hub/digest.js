import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { decisionChannels, decisionNames } from './channels.js';

/**
 * @param {string} home
 * @param {Date} now
 * @param {(start:string,end:string)=>Promise<string>} collect
 * @param {typeof fetch} [send]
 */
export async function digest(home, now, collect, send = fetch) {
  const directory = join(home, '.config/beads-hub');
  if ((await decisionNames(directory))?.[0] !== 'telegram') return;
  const state = join(home, '.local/state/beads-hub');
  const channel = await decisionChannels.telegram({
    directory,
    stateDir: join(state, 'channels/telegram'),
    send
  });
  if (!channel?.notify) throw new Error('Telegram unavailable');
  const file = join(state, 'digest-through');
  const last = await readFile(file, 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  const end = now.toISOString();
  if (last && last.slice(0, 10) >= end.slice(0, 10)) return;
  const start = last ?? new Date(now.getTime() - 86400000).toISOString();
  const text = await collect(start, end);
  await mkdir(state, { recursive: true, mode: 0o700 });
  await writeFile(file + '.tmp', end, { mode: 0o600 });
  try {
    await channel.notify(text);
  } catch {
    throw new Error('Telegram digest delivery failed');
  }
  await rename(file + '.tmp', file);
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const script = fileURLToPath(new URL('../ops/digest.py', import.meta.url));
  await digest(homedir(), new Date(), async (start, end) => {
    const { stdout } = await promisify(execFile)('/usr/bin/python3', [
      script,
      start,
      end
    ]);
    return stdout.trim();
  });
}
