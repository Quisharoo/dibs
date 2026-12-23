// Contract test: run every command the docs mark with <!-- doc-test --> (see
// scripts/doc-commands.js) against a throwaway local hub started by
// scripts/dev.sh, whose default policy requires acceptance criteria and a
// project label. Fails when a documented command is refused or does not do what
// the doc says, so a doc can't tell agents to run what the hub refuses.
// `dibs` is the wrapper scripts/install-wrapper.sh installs, reaching the hub
// over a temporary loopback HTTPS listener with the installed client's routes,
// so `dibs conventions` and `dibs health` run as an agent's would (hub-2h3aa).
//
// Usage: node scripts/contract/docs.js <core bd> <client bd> <dolt>
// Linux or macOS. Needs node, git, jq, openssl, python3 and free loopback
// ports 28160-28162.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { createServer } from 'node:https';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { mountCli } from '../../hub/cli.js';
import {
  clientRelease,
  conventionsRoute,
  identityRoute
} from '../../hub/enroll.js';
import { LOOPBACK, createGatewayApp } from '../../hub/http.js';
import { repoDocBlocks } from '../doc-commands.js';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const [core, client, dolt] = process.argv.slice(2);
if (!core || !client || !dolt) {
  console.error(
    'Usage: node scripts/contract/docs.js <core bd> <client bd> <dolt>'
  );
  process.exit(2);
}

// These install, pair or replace the wrapper itself, which a throwaway
// install cannot exercise. Named, never silent.
const WRAPPER_ONLY = new Set(['setup', 'doctor', 'self-update', 'self-check']);
const VALUES = {
  '<repo>': 'doctest',
  '<outcome>': 'doc test',
  '<note>': 'doc test note'
};

// The trial launcher has its own policy and persistent shell (local-trial.sh).
const blocks = (await repoDocBlocks(repo)).filter(
  (block) => block.file !== 'docs/core-setup.md'
);
// Core refuses workspaces under macOS /private/var/folders.
const work = mkdtempSync(join(homedir(), 'beads-doc-test.'));
const port = 28160;
// Where scripts/install-wrapper.sh puts `dibs` for HOME=work.
const bin = join(work, 'bin');
// The installer keeps an existing dibs on PATH. Never run the documented
// writes through a host installation when the trial alias is missing.
const trialPath = [
  bin,
  ...(process.env.PATH ?? '')
    .split(':')
    .filter((dir) => dir && !existsSync(join(dir, 'dibs')))
].join(':');
/** @type {import('node:https').Server | undefined} */
let https;
const dev = spawn('bash', [join(repo, 'scripts', 'dev.sh')], {
  env: {
    ...process.env,
    BEADS_DEV_DIR: work,
    BEADS_DEV_PORT: String(port),
    BEADS_DEV_CORE: core,
    BEADS_DEV_CLIENT: client,
    BEADS_DEV_DOLT: dolt
  },
  stdio: ['ignore', 'pipe', 'pipe']
});
let devOut = '';
dev.stdout.on('data', (chunk) => (devOut += chunk));
dev.stderr.on('data', (chunk) => (devOut += chunk));
const exited = new Promise((resolve) => dev.on('exit', resolve));
let failures = 0;
try {
  await ready();
  https = await installWrapper();
  /** @type {string | undefined} */
  let id;
  let file = '';
  for (const block of blocks) {
    const where = `${block.file}:${block.line}`;
    if (block.file !== file) {
      // Each file starts fresh. One that claims or closes <id> before it creates
      // a task gets a fixture, so `dibs ready` can show it first.
      file = block.file;
      id = undefined;
      const rest = blocks
        .filter((b) => b.file === file)
        .flatMap((b) => b.commands);
      const firstId = rest.findIndex((command) => command.includes('<id>'));
      const firstCreate = rest.findIndex((command) =>
        /^dibs create\s/.test(command)
      );
      if (firstId >= 0 && (firstCreate < 0 || firstId < firstCreate)) {
        id = bdh(
          'create',
          'doc-test fixture',
          '--silent',
          '-l',
          'repo:doctest',
          '--acceptance',
          'Doc commands ran'
        ).trim();
      }
    }
    for (const documented of block.commands) {
      const verb = documented.split(/\s+/)[1];
      if (WRAPPER_ONLY.has(verb)) {
        console.log(
          `skip ${where} ${documented} (wrapper-only, not on the loopback hub)`
        );
        continue;
      }
      if (documented.includes('<id>') && !id) {
        fail(
          where,
          documented,
          'needs <id>, but no task exists: an earlier create in this file failed.'
        );
        continue;
      }
      const command = substitute(documented, id);
      if (command === undefined) {
        fail(
          where,
          documented,
          'uses an unknown <placeholder>; add it to VALUES in scripts/contract/docs.js.'
        );
        continue;
      }
      const run = await bash(['-c', command], {
        cwd: work,
        env: {
          ...process.env,
          HOME: work,
          BEADS_HUB_NO_AUTO_UPDATE: '1',
          PATH: trialPath
        }
      });
      const out = `${run.stdout}${run.stderr}`;
      if (run.status !== 0) {
        fail(where, command, `exited ${run.status}:\n${out}`);
        continue;
      }
      const problem = check(command, run.stdout, id);
      if (problem.id) id = problem.id;
      if (problem.error) fail(where, command, `${problem.error}\n${out}`);
      else console.log(`ok   ${where} ${command}`);
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  console.error(devOut.split('\n').slice(-15).join('\n'));
  failures++;
} finally {
  https?.close();
  dev.kill('SIGTERM');
  await exited;
  for (let n = 0; n < 5; n++) {
    try {
      rmSync(work, { recursive: true, force: true });
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}
if (failures) {
  console.error(
    `doc commands: ${failures} failed. Fix the doc so it names a command the hub accepts, or the hub.`
  );
  process.exit(1);
}
console.log(`doc commands: all passed (${blocks.length} marked blocks)`);

async function ready() {
  for (let n = 0; n < 240; n++) {
    if (devOut.includes('dev: hub ready')) return;
    if (dev.exitCode !== null)
      throw new Error('dev.sh exited before the hub was ready');
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('dev.sh never reported the hub ready');
}

/**
 * Serve the installed client's routes (identity, conventions, the CLI gateway)
 * over loopback HTTPS for the dev core, and install the dibs wrapper against
 * it in the throwaway home, as scripts/install.sh would.
 */
async function installWrapper() {
  const config = join(work, 'config');
  const { project_id: project } = JSON.parse(
    readFileSync(join(work, 'workspace/.beads/metadata.json'), 'utf8')
  );
  const app = createGatewayApp();
  app.locals.coreVersion = execFileSync(core, ['--version'], {
    encoding: 'utf8'
  })
    .trim()
    .split(/\s+/)[2];
  identityRoute(app, config, project);
  conventionsRoute(app, config);
  mountCli(app, config, project, fetch, `http://${LOOPBACK}:${port + 1}`);
  const cert = join(work, 'docs.pem');
  const key = join(work, 'docs.key');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:P-256',
      '-nodes',
      '-keyout',
      key,
      '-out',
      cert,
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      `subjectAltName=IP:${LOOPBACK}`
    ],
    { stdio: 'ignore' }
  );
  const server = createServer(
    { cert: readFileSync(cert), key: readFileSync(key) },
    app
  );
  server.listen(0, LOOPBACK);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address !== 'object')
    throw new Error('the HTTPS listener has no address');
  const scripts = join(repo, 'scripts');
  writeFileSync(
    join(work, 'install-wrapper.sh'),
    readFileSync(join(scripts, 'install-wrapper.sh'), 'utf8').replace(
      'CLIENT_RELEASE_PLACEHOLDER',
      await clientRelease()
    )
  );
  const install = await bash(
    [
      join(scripts, 'contract', 'docs.sh'),
      scripts,
      project,
      `${LOOPBACK}:${address.port}`
    ],
    {
      env: {
        ...process.env,
        HOME: work,
        PATH: trialPath,
        BEADS_DEV_CLIENT: client,
        BEADS_HUB_NO_AUTO_UPDATE: '1'
      }
    }
  );
  if (install.status !== 0 || !existsSync(join(bin, 'dibs'))) {
    server.close();
    throw new Error(
      `installing the dibs wrapper failed:\n${install.stdout}${install.stderr}`
    );
  }
  return server;
}

/**
 * Run bash without blocking the event loop, which serves the wrapper's HTTPS.
 *
 * @param {string[]} args
 * @param {{ cwd?: string, env: NodeJS.ProcessEnv }} options
 */
async function bash(args, options) {
  const child = spawn('bash', args, {
    ...options,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const [status] = await once(child, 'close');
  return { status, stdout, stderr };
}

/** @param {string[]} args */
function bdh(...args) {
  const run = spawnSync(join(work, 'bdh'), args, {
    cwd: work,
    encoding: 'utf8'
  });
  if (run.status !== 0)
    throw new Error(
      `setup bdh ${args.join(' ')} failed:\n${run.stdout}${run.stderr}`
    );
  return run.stdout;
}

/** @param {string} id */
function show(id) {
  return JSON.parse(bdh('show', id, '--json'))[0];
}

/**
 * @param {string} command
 * @param {string | undefined} id
 */
function substitute(command, id) {
  let out = command;
  for (const [key, value] of Object.entries(VALUES))
    out = out.replaceAll(key, value);
  if (id) out = out.replaceAll('<id>', id);
  return /<[a-z][\w -]*>/i.test(out) ? undefined : out;
}

/**
 * Whether the command did what the docs say it does.
 *
 * @param {string} command
 * @param {string} stdout
 * @param {string | undefined} id
 * @returns {{ error?: string, id?: string }}
 */
function check(command, stdout, id) {
  const words = command.split(/\s+/);
  const verb = words[1];
  if (verb === 'create' && words.includes('--silent')) {
    const created = stdout.trim();
    if (!/^[a-z0-9]+-[a-z0-9.]+$/.test(created))
      return {
        error: `--silent should print only the new id, printed: ${created}`
      };
    return { id: created };
  }
  if (verb === 'conventions' && !stdout.includes('## Needing the owner'))
    return { error: 'dibs conventions did not serve the gate syntax' };
  if (
    verb === 'health' &&
    !/^connected=true .*\bread=ok .*\bwrapper=current\b/m.test(stdout)
  )
    return {
      error:
        'dibs health should report connected=true, read=ok and wrapper=current'
    };
  if (!id) return {};
  const issue = show(id);
  if (
    verb === 'ready' &&
    issue.status === 'open' &&
    !(issue.dependencies ?? []).length &&
    !stdout.includes(id)
  )
    return {
      error: `${id} is open and unblocked but dibs ready did not list it`
    };
  if (
    verb === 'update' &&
    words.includes('--claim') &&
    issue.status !== 'in_progress'
  )
    return {
      error: `${id} is ${issue.status} after the claim, not in_progress`
    };
  if (verb === 'close' && issue.status !== 'closed')
    return { error: `${id} is ${issue.status} after close, not closed` };
  if (verb === 'gate' && words[2] === 'create' && !words.includes('--help')) {
    const gate = (issue.dependencies ?? []).find(
      (/** @type {{ issue_type?: string, status?: string }} */ dep) =>
        dep.issue_type === 'gate' && dep.status === 'open'
    );
    if (!gate) return { error: `${id} has no open gate after gate create` };
  }
  return {};
}

/**
 * @param {string} where
 * @param {string} command
 * @param {string} why
 */
function fail(where, command, why) {
  failures++;
  console.log(
    `FAIL ${where} ${command}\n${why
      .trimEnd()
      .split('\n')
      .map((line) => `     ${line}`)
      .join('\n')}`
  );
}
