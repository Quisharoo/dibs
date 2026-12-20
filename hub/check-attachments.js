import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { loadSpaces } from './spaces.js';
import { ToolError, invokeTool } from './tools.js';

const directory = process.env.BEADS_CONFIG_DIR;
const args = process.argv.slice(2);
if (
  !directory ||
  args.length > 1 ||
  (args.length && args[0] !== '--clean-pending')
)
  throw new Error(
    'Set BEADS_CONFIG_DIR and run node hub/check-attachments.js [--clean-pending] with uploads paused.'
  );
try {
  const { spaces } = await loadSpaces(
    join(homedir(), '.local/state/beads-hub'),
    directory,
    true
  );
  for (const { name, gateway } of spaces) {
    if (!gateway.attachments) continue;
    const report = await gateway.attachments.reconcile(async (id) => {
      try {
        const issue = await invokeTool(gateway, 'show', 'attachment-audit', {
          id
        });
        return Boolean(
          issue &&
          typeof issue === 'object' &&
          'id' in issue &&
          issue.id === id &&
          (!('status' in issue) || issue.status !== 'tombstone')
        );
      } catch (error) {
        if (error instanceof ToolError && error.status === 404) return false;
        throw error;
      }
    }, args.includes('--clean-pending'));
    console.log(JSON.stringify({ space: name, ...report }));
  }
} catch {
  console.error(
    'Attachment audit incomplete. Check the hub, object store and configuration.'
  );
  process.exitCode = 1;
}
