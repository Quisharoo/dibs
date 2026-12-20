import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { readFile, rename } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { definition, loadSpaces, spaceName } from './spaces.js';

process.umask(0o077);
const [raw, port, ...tools] = process.argv.slice(2);
const name = spaceName.parse(raw);
const space = definition.parse({ port: Number(port), tools });
const state = join(homedir(), '.local/state/beads-hub');
const root = join(state, 'spaces');
const cwd = join(root, name);
const database = 'beads_space_' + name;
const unit = 'beads-hub-space@' + name + '.service';
const bd = join(homedir(), 'services/beads-hub/current/core/bd');
const options = { cwd, stdio: /** @type {const} */ ('inherit') };
if (existsSync(join(state, 'dolt', database)))
  throw new Error('Database already exists');
const directory = join(homedir(), '.config/beads-hub');
const { ports } = await loadSpaces(state, directory, true);
if (ports.has(space.port)) throw new Error('Port already assigned');
const probe = createServer().listen(space.port, '127.0.0.1');
await once(probe, 'listening');
probe.close();
mkdirSync(root, { recursive: true });
mkdirSync(cwd);
execFileSync('git', ['init', '-q'], options);
// bd init reads the Dolt password only from BEADS_DOLT_PASSWORD, not the
// credentials file the running cores use, so dolt-root.sh supplies it.
const doltRoot = fileURLToPath(new URL('dolt-root.sh', import.meta.url));
execFileSync(
  doltRoot,
  [
    'with-password',
    bd,
    'init',
    '--server',
    '--external',
    '--server-port',
    '18130',
    '--skip-hooks',
    '--skip-agents',
    '--non-interactive',
    '--prefix',
    name,
    '--database',
    database
  ],
  options
);
writeFileSync(
  join(directory, 'space-' + name + '-token'),
  randomBytes(32).toString('hex') + '\n',
  {
    flag: 'wx'
  }
);
writeFileSync(join(cwd, 'port.env'), 'PORT=' + space.port + '\n', {
  flag: 'wx'
});
execFileSync('systemctl', ['--user', 'enable', '--now', unit], options);
// Publish only after the new core accepts its own key and project.
const { project_id, dolt_database } = JSON.parse(
  await readFile(join(cwd, '.beads/metadata.json'), 'utf8')
);
if (dolt_database !== database || !project_id)
  throw new Error('Unexpected database');
const token = (
  await readFile(join(directory, 'space-' + name + '-token'), 'utf8')
).trim();
for (let attempt = 0; ; attempt++) {
  const result = await fetch(
    'http://127.0.0.1:' + space.port + '/v0/beads/ready?limit=1',
    {
      headers: {
        Authorization: 'Bearer ' + token,
        'Bd-Project-Id': project_id
      },
      redirect: 'error',
      signal: AbortSignal.timeout(2000)
    }
  ).catch(() => undefined);
  if (result?.ok) break;
  if (attempt >= 9) throw new Error('Check the new core before publishing');
  await delay(500);
}
writeFileSync(join(cwd, 'space.pending'), JSON.stringify(space) + '\n', {
  flag: 'wx'
});
await rename(join(cwd, 'space.pending'), join(cwd, 'space.json'));
execFileSync(
  'systemctl',
  ['--user', 'restart', 'beads-hub-automation.service'],
  options
);
