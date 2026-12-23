// Run only against the pinned client and the disposable contract hub.
import { execFileSync } from 'node:child_process';
import console from 'node:console';
import process from 'node:process';
import { URL, fileURLToPath } from 'node:url';
import { cliTools } from '../../hub/cli.js';
import { registerTools, workTools } from '../../hub/tools.js';
import { compare, outside } from './capabilities.mjs';

// For a raw inventory, run node scripts/contract/parity.mjs PATH_TO_PINNED_BD --strict
const [, , binary] = process.argv;
const observed = new Set();
const record = (key, fields) => {
  observed.add(key);
  for (const field of fields) observed.add(key + '.' + field);
};
record('route', cliTools);

function discover(command = '') {
  const help = execFileSync(
    binary,
    [...(command ? command.split('/') : []), '--help'],
    {
      encoding: 'utf8',
      env: { ...process.env, BD_DISABLE_METRICS: '1', NO_COLOR: '1' }
    }
  );
  const flags = help.split('\nFlags:\n')[1]?.split('\nGlobal Flags:')[0] ?? '';
  record(
    command || 'global',
    Array.from(
      flags.matchAll(/^ {2}(?:-., | {4})--([\w-]+)/gm),
      (m) => m[1]
    ).filter((x) => x !== 'help')
  );
  const commands = help.split('\nUsage:\n')[1]?.split('\nFlags:')[0] ?? '';
  for (const [, name] of commands.matchAll(/^ {2}([a-z][\w-]*) +\S/gm)) {
    if (name === 'bd') continue;
    const child = command ? command + '/' + name : name;
    if (outside.split(/\s+/).includes(child)) observed.add(child);
    else discover(child);
  }
}
discover();
function fields(schema, prefix = '') {
  if (schema.items) return fields(schema.items, prefix);
  if (schema.anyOf)
    return schema.anyOf.flatMap((branch) => fields(branch, prefix));
  return Object.entries(schema.properties ?? {}).flatMap(([name, value]) => {
    const key = prefix + name;
    return [key, ...fields(value, key + '.')];
  });
}
await registerTools(
  {
    registerTool(name, { inputSchema }) {
      record('mcp:' + name, fields(inputSchema.toJSONSchema({ io: 'input' })));
    }
  },
  {},
  'contract',
  workTools,
  '',
  {}
);
// Dibs-specific arguments come from the shipping wrapper's public help.
for (const cmd of ['activity', 'groom', 'pickup', 'wait', 'gate/create']) {
  const help = execFileSync(
    'python3',
    [
      fileURLToPath(new URL('../beads-attribution.py', import.meta.url)),
      binary,
      ...cmd.split('/'),
      '--help'
    ],
    { encoding: 'utf8', env: { ...process.env, BEADS_HUB_MACHINE: 'ct' } }
  );
  const usage =
    cmd === 'gate/create'
      ? help.split('  Example:')[0]
      : cmd === 'groom' || cmd === 'activity'
        ? help.split('\n\n')[0]
        : help.split('\n')[0];
  record(
    cmd,
    Array.from(usage.matchAll(/--([\w-]+)/g), (m) => m[1])
  );
}
const problems = compare(observed, !process.argv.includes('--strict'));
if (problems.length) {
  console.error(problems.join('\n'));
  console.error(
    problems.length +
      ' differences. Pair each capability or explain the exception in capabilities.mjs.'
  );
  process.exitCode = 1;
}
