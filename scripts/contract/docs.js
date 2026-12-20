// Contract test: run every command the docs mark with <!-- doc-test --> (see
// scripts/doc-commands.js) against a throwaway local hub started by
// scripts/dev.sh, whose default policy requires acceptance criteria and a
// project label. Fails when a documented command is refused or does not do what
// the doc says, so a doc can't tell agents to run what the hub refuses.
//
// Usage: node scripts/contract/docs.js <core bd> <client bd> <dolt>
// Linux or macOS. Needs node, git, jq, openssl, python3 and free loopback
// ports 28160-28162.
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { repoDocBlocks } from '../doc-commands.js';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const [core, client, dolt] = process.argv.slice(2);
if (!core || !client || !dolt) {
  console.error(
    'Usage: node scripts/contract/docs.js <core bd> <client bd> <dolt>'
  );
  process.exit(2);
}

// The installed dibs wrapper serves these itself over HTTPS; the loopback
// hub's client has no wrapper, so they cannot run here. Named, never silent.
const WRAPPER_ONLY = new Set([
  'conventions',
  'health',
  'setup',
  'doctor',
  'self-update',
  'self-check'
]);
const VALUES = {
  '<repo>': 'doctest',
  '<outcome>': 'doc test',
  '<note>': 'doc test note'
};

const blocks = await repoDocBlocks(repo);
// Core refuses workspaces under macOS /private/var/folders.
const work = mkdtempSync(join(homedir(), 'beads-doc-test.'));
const bin = join(work, 'path');
const dev = spawn('bash', [join(repo, 'scripts', 'dev.sh')], {
  env: {
    ...process.env,
    BEADS_DEV_DIR: work,
    BEADS_DEV_PORT: '28160',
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
  // `dibs` is the dev hub's client, as a fresh install names it.
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'dibs'),
    `#!/usr/bin/env bash\nexec ${JSON.stringify(join(work, 'bdh'))} "$@"\n`
  );
  chmodSync(join(bin, 'dibs'), 0o700);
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
      const run = spawnSync('bash', ['-c', command], {
        cwd: work,
        encoding: 'utf8',
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }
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
