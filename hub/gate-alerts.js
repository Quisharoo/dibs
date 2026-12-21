// Sync open human gates with the decision inbox. Polling recovers missed runs.
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { configuredChannels, missingChannelsMessage } from './channels.js';
import { openHumanGates, withGateLock } from './gates.js';
import { resolveWithCore, syncInbox } from './inbox.js';
import { people } from './people.js';

/**
 * @param {object} options
 * @param {string} options.directory - Hub configuration directory.
 * @param {string} [options.core]
 * @param {typeof fetch} [options.send]
 * @param {string} options.inboxFile - Gate id to inbox issue number.
 * @param {(id:string, reason:string, receipt:string, outcome?:import('./inbox.js').Outcome)=>Promise<void>} [options.resolve]
 * @param {Record<string, import('./channels.js').ChannelFactory>} [options.known] - Channel registry, for tests.
 */
export async function gateAlerts({
  directory,
  core = 'http://127.0.0.1:18131',
  send = fetch,
  inboxFile,
  resolve,
  known
}) {
  const channels = await configuredChannels({
    directory,
    stateDir: join(dirname(inboxFile), 'channels'),
    send,
    known
  });
  if (!channels.length) {
    console.error(await missingChannelsMessage(directory));
    return 0;
  }
  const open = await openHumanGates(directory, core, send);
  const [opened, answered] = await syncInbox({
    team: people(directory),
    channels,
    open,
    stateFile: inboxFile,
    resolve: async (id, reason, receipt, outcome) => {
      const applied = await withGateLock(directory, async () => {
        const [fresh] = await openHumanGates(directory, core, send, id);
        if (
          !fresh ||
          fresh.unavailable ||
          fresh.description !== open.find((g) => g.id === id)?.description
        )
          return false;
        if (resolve) await resolve(id, reason, receipt, outcome);
        else
          await resolveWithCore(
            { directory, core, send },
            id,
            reason,
            receipt,
            outcome
          );
        return true;
      });
      if (!applied)
        throw new Error('Gate changed or busy. Refresh on next sync.');
    }
  });
  if (answered) console.info('answered human_gates=%d', answered);
  return opened;
}

// The unit runs this through the `current` symlink, so compare real paths.
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const sent = await gateAlerts({
    directory: join(homedir(), '.config/beads-hub'),
    inboxFile: join(homedir(), '.local/state/beads-hub/gate-alerts-inbox.json')
  });
  if (sent) console.info('alerted new_human_gates=%d', sent);
}
