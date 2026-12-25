import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  appendFile,
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  stat,
  symlink,
  unlink,
  writeFile
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

/** @import { TestContext } from 'node:test' */

/**
 * Runs one release at a time; a held-lock run must not race another holder.
 *
 * @template T, R
 * @param {T[]} items
 * @param {(item: T) => Promise<R>} run
 */
async function inSequence(items, run) {
  /** @type {R[]} */
  const results = [];
  for (const item of items) results.push(await run(item));
  return results;
}

const SCRIPT = fileURLToPath(new URL('deploy.sh', import.meta.url));
const SHA = 'a'.repeat(40);
const REAL_FLOCK = spawnSync('flock', ['--version']).status === 0;
// Bounds a hung deploy.sh only. A run finishes when the script exits, so a
// slow machine never fails a run that would pass; this just stops a hang from
// holding CI until the job times out.
const HANG_MS = 120_000;

/** @param {TestContext} t */
async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'beads-release-test-'));
  const stubs = join(home, 'stubs.sh');
  const lock = join(home, 'services/example-sync/state/deploy.lock');
  const root = join(home, 'services/beads-hub');
  const config = join(home, '.config/beads-hub');
  const deploy_config = join(config, 'deploy.env');
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(config, { recursive: true });
  await writeFile(
    deploy_config,
    `BEADS_EXPECTED_HOST=hub.example.test\nBEADS_RELEASE_ORIGIN=https://git.example.test/org/beads-hub.git\nBEADS_SYNC_WINDOWS_UTC=0550-0700 1750-1900\nBEADS_SYNC_LOCK=${lock}\nBEADS_SYNC_UNIT=example-sync.service\n`,
    {
      mode: 0o600
    }
  );

  /**
   * @param {string} name
   * @param {string} content
   */
  async function stub(name, content) {
    // Bash reads these once at startup. A subshell keeps exit and shift local
    // to the stub without launching a new interpreter for every command.
    await appendFile(stubs, `${name}() (\n${content}\n)\n`);
  }

  await stub('uname', 'echo Linux');
  await stub('tailscale', 'echo "$TEST_HOST."');
  await stub('jq', 'cat');
  await stub('date', 'echo "$TEST_UTC"');
  await stub('git', 'echo reached-repo-check >&2; exit 42');
  await stub(
    'systemctl',
    '[[ "$*" == "--user show-environment" ]] && exit 0\n[[ "$*" == "--user is-active --quiet example-sync.service" ]] || exit 98\n[[ "$TEST_SYNC" == active ]]'
  );
  // A host that passes preflight: a lingering non-root user, ports free.
  await stub('id', '[[ $1 == -un ]] && echo operator || echo 1000');
  await stub('loginctl', 'echo yes');
  await stub('ss', ':');
  if (process.platform === 'darwin') {
    await stub('stat', 'exec /usr/bin/stat -f %Lp "$3"');
  }
  if (!REAL_FLOCK) {
    await stub('flock', '[[ $TEST_LOCK_HELD == 1 ]] && exit 75\nexit 0');
  }

  async function stubRepo() {
    await stub(
      'git',
      `
if [[ "$*" == 'rev-parse --show-toplevel' ]]; then echo "$HOME"; exit 0; fi
# A first deploy makes the workspace a repository.
if [[ "$*" == 'init -q' ]]; then exit 0; fi
[[ $1 == -C && $2 == "$HOME" ]] || exit 98
shift 2
case "$*" in
  'remote get-url origin') echo https://git.example.test/org/beads-hub.git ;;
  'symbolic-ref --quiet --short HEAD') echo "$TEST_BRANCH" ;;
  'fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main') ;;
  'rev-parse refs/remotes/origin/main') echo "$TEST_MAIN" ;;
  "merge-base --is-ancestor $TEST_MAIN refs/remotes/origin/main") ;;
  *) exit 98 ;;
esac
`
    );
  }

  /**
   * Runs deploy.sh and resolves when it exits. Rejects, killing the script, if
   * it hangs past HANG_MS or the test is cancelled.
   *
   * @param {{utc?: string, mode?: string, sha?: string, host?: string, branch?: string, sync?: string, held?: boolean, report?: string, proc?: string, enable_public?: boolean, migrate?: boolean}} [options]
   * @returns {Promise<{status: number | null, signal: NodeJS.Signals | null, stdout: string, stderr: string}>}
   */
  function release({
    utc = '0900',
    mode = 'deploy',
    sha = SHA,
    host = 'hub.example.test',
    branch = 'main',
    sync = 'inactive',
    held = false,
    report,
    proc,
    enable_public = false,
    migrate = false
  } = {}) {
    const args = [SCRIPT, mode, sha];
    if (enable_public) args.push('--enable-public');
    if (migrate) args.push('--migrate');
    if (held && REAL_FLOCK) {
      args.unshift(
        '-c',
        'exec 8<"$1"; flock -n -E 75 8 || exit $?; shift; bash "$@"',
        'hold-lock',
        lock
      );
    }
    const child = spawn('bash', args, {
      signal: AbortSignal.any([t.signal, AbortSignal.timeout(HANG_MS)]),
      env: {
        HOME: home,
        BEADS_HOOK_REPORT: report,
        BEADS_PREFLIGHT_PROC: proc,
        BASH_ENV: stubs,
        PATH: process.env.PATH,
        TEST_UTC: utc,
        TEST_SYNC: sync,
        TEST_HOST: host,
        TEST_BRANCH: branch,
        TEST_MAIN: SHA,
        TEST_LOCK_HELD: held ? '1' : '0'
      }
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
    return new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (status, signal) =>
        resolve({ status, signal, stdout, stderr })
      );
    });
  }
  return { config, deploy_config, lock, root, release, stub, stubRepo, stubs };
}

test('refuses releases when deploy.env is missing', async (t) => {
  const { deploy_config, release } = await fixture(t);
  await unlink(deploy_config);

  const result = await release();

  assert.equal(result.status, 2);
  assert.match(result.stderr, /mode 0600 deploy.env/);
});

test('refuses releases when deploy.env is readable by other users', async (t) => {
  const { deploy_config, release } = await fixture(t);
  await chmod(deploy_config, 0o644);

  const result = await release();

  assert.equal(result.status, 2);
  assert.match(result.stderr, /mode 0600 deploy.env/);
});

test('allows private releases without public settings and validates the public opt-in', async (t) => {
  const { deploy_config, release } = await fixture(t);

  for (const mode of ['deploy', 'rollback']) {
    assert.equal((await release({ mode })).status, 42);
  }

  const host = await readFile(deploy_config, 'utf8');
  const url = 'BEADS_PUBLIC_URL=https://hub.example.test\n';
  const owner = 'BEADS_GITHUB_OWNER_ID=' + String(1) + '\n';
  for (const settings of [url, owner]) {
    await writeFile(deploy_config, host + settings);
    const result = await release({ enable_public: true });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /--enable-public requires/);
  }

  await writeFile(deploy_config, host + url + owner);
  assert.equal((await release({ enable_public: true })).status, 42);
});

test('accepts every setting deploy.env.example documents', async (t) => {
  const { deploy_config, release } = await fixture(t);
  const base = await readFile(deploy_config, 'utf8');
  const example = await readFile(
    new URL('deploy.env.example', import.meta.url),
    'utf8'
  );
  const keys = [
    ...new Set(
      example
        .split('\n')
        .map(
          (line) => line.replace(/^#\s*/, '').match(/^(BEADS_[A-Z_]+)=/)?.[1]
        )
        .filter(Boolean)
    )
  ];
  assert.ok(keys.includes('BEADS_DEPLOY_DEFER_ALERT_SECONDS'));
  for (const key of keys) {
    if (base.includes(`${key}=`)) continue;
    await writeFile(deploy_config, `${base}${key}=x\n`);
    const result = await release();
    assert.doesNotMatch(result.stderr, /Unknown deploy.env setting/, key);
  }
});

test('a proxy front door deploys without Tailscale only with owner-key approval', async (t) => {
  const { config, deploy_config, release, stub } = await fixture(t);
  await stub('tailscale', 'echo "tailscale: command not found" >&2; exit 127');
  await stub(
    'jq',
    '[[ $1 == -e && $2 == \'.approval == "owner-key"\' ]] || exec cat\ngrep -q \'"approval": *"owner-key"\' "$3"'
  );
  const base = await readFile(deploy_config, 'utf8');

  assert.equal((await release()).status, 127, 'Tailscale stays the default');

  await writeFile(deploy_config, base + 'BEADS_FRONT_DOOR=funnel\n');
  const unknown = await release();
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /BEADS_FRONT_DOOR to tailscale or proxy/);

  await writeFile(deploy_config, base + 'BEADS_FRONT_DOOR=proxy\n');
  assert.equal((await release()).status, 42);

  const enroll = join(config, 'enroll.json');
  await writeFile(
    enroll,
    JSON.stringify({ host: 'hub.example.test', owner: 'operator' })
  );
  const header = await release();
  assert.equal(
    header.status,
    2,
    'A proxy must never front approvals that trust the Tailscale header (decision 0007)'
  );
  assert.match(header.stderr, /requires "approval": "owner-key"/);

  await writeFile(
    enroll,
    JSON.stringify(
      { host: 'hub.example.test', approval: 'owner-key' },
      null,
      1
    ).replace('":"', '": "')
  );
  assert.equal((await release()).status, 42);
});

test('refuses releases on a mismatched Tailscale node', async (t) => {
  const { release } = await fixture(t);

  const result = await release({ host: 'other.example.test' });

  assert.equal(result.status, 2);
  assert.match(result.stderr, /does not match deploy.env/);
});

test('a failing check names its line and command, so the incident says why', async (t) => {
  // hub-x062w: a deploy exited 1 with no output and filed an empty incident.
  const { release } = await fixture(t);

  const result = await release();

  assert.equal(result.status, 42);
  assert.match(
    result.stderr,
    /deploy\.sh failed at line \d+: .*git rev-parse --show-toplevel.* \(exit 42\)/
  );
});

test('refuses releases outside the main checkout', async (t) => {
  const { root, release, stubRepo } = await fixture(t);
  await stubRepo();

  const result = await release({ branch: 'feature' });

  assert.equal(result.status, 2);
  assert.match(result.stderr, /from a main checkout/);
  await assert.rejects(stat(root), { code: 'ENOENT' });
});

test('refuses a deploy SHA older than the fetched main SHA', async (t) => {
  const { root, release, stubRepo } = await fixture(t);
  await stubRepo();

  const result = await release({ sha: 'b'.repeat(40) });

  assert.equal(result.status, 2);
  assert.match(result.stderr, /current full origin\/main SHA/);
  await assert.rejects(stat(root), { code: 'ENOENT' });
});

test('refuses releases during both warehouse blackouts', async (t) => {
  const { release } = await fixture(t);

  const results = await inSequence(['0550', '0659', '1750', '1859'], (utc) =>
    release({ utc })
  );

  for (const result of results) {
    assert.equal(result.status, 75);
    assert.match(result.stderr, /configured sync window/);
  }
});

test('allows the times immediately outside both warehouse blackouts', async (t) => {
  const { lock, release } = await fixture(t);

  const results = await inSequence(['0549', '0700', '1749', '1900'], (utc) =>
    release({ utc })
  );

  for (const result of results) {
    assert.equal(result.status, 42);
  }
  await assert.rejects(stat(lock), { code: 'ENOENT' });
});

test('probes an unlocked existing warehouse lock without writing it', async (t) => {
  const { lock, release } = await fixture(t);
  await mkdir(join(lock, '..'), { recursive: true });
  await writeFile(lock, 'fixture');
  const before = await stat(lock);

  const result = await release();

  const after = await stat(lock);
  assert.equal(result.status, 42);
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(await readFile(lock, 'utf8'), 'fixture');
});

test('refuses deploy and rollback while the warehouse lock is held', async (t) => {
  const { lock, root, release } = await fixture(t);
  await mkdir(join(lock, '..'), { recursive: true });
  await writeFile(lock, 'fixture');

  const results = await inSequence(['deploy', 'rollback'], (mode) =>
    release({ mode, held: true })
  );

  for (const result of results) {
    assert.equal(result.status, 75);
    assert.match(result.stderr, /conflicting deploy is running/);
  }
  assert.equal(await readFile(lock, 'utf8'), 'fixture');
  await assert.rejects(stat(root), { code: 'ENOENT' });
});

test('refuses deploy and rollback while warehouse sync overruns its window', async (t) => {
  const { root, release } = await fixture(t);

  const results = await inSequence(['deploy', 'rollback'], (mode) =>
    release({ mode, sync: 'active' })
  );

  for (const result of results) {
    assert.equal(result.status, 75);
    assert.match(result.stderr, /conflicting sync is active/);
  }
  await assert.rejects(stat(root), { code: 'ENOENT' });
});

/** @param {TestContext} t */
async function preparedRelease(t) {
  const { config, root, release, stub, stubRepo } = await fixture(t);
  const binaries = join(root, 'bin');
  const prepared = join(root, 'releases', SHA);
  await mkdir(binaries, { recursive: true });
  await mkdir(prepared, { recursive: true });
  await writeFile(join(prepared, '.prepared'), '');
  // deploy.sh reads the work prefix from the release it activates.
  await mkdir(join(prepared, 'hub'), { recursive: true });
  await writeFile(
    join(prepared, 'hub/work-prefix'),
    await readFile(new URL('work-prefix', import.meta.url))
  );
  await writeFile(
    join(binaries, 'bd'),
    '#!/bin/bash\necho "bd version 1.4.0"\n',
    { mode: 0o700 }
  );
  await writeFile(
    join(binaries, 'dolt'),
    `#!/bin/bash
dolt_root="$HOME/.local/state/beads-hub/dolt-config"
case "$*" in
  'config --global --add metrics.disabled true')
    [[ $DOLT_ROOT_PATH == "$dolt_root" ]] || exit 98
    touch "$HOME/dolt-metrics-off"
    ;;
  'config --global --add versioncheck.disabled true')
    [[ $DOLT_ROOT_PATH == "$dolt_root" ]] || exit 98
    printf '%s\\n' true > "$dolt_root/versioncheck.disabled"
    ;;
  version)
    echo 'dolt version 2.7.5'
    if [[ $DOLT_ROOT_PATH != "$dolt_root" || ! -f $dolt_root/versioncheck.disabled ]]; then
      echo 'A newer Dolt version is available'
    fi
    ;;
  *) exit 98 ;;
esac
`,
    { mode: 0o700 }
  );
  for (const name of ['core-tokens', 'gateway-token', 'automation.json']) {
    await writeFile(join(config, name), 'fixture', { mode: 0o600 });
  }
  await stubRepo();
  return { config, root, release, stub, prepared };
}

test('a configured signer cannot silently fall back to an unsigned prepared release', async (t) => {
  const { config, root, release } = await preparedRelease(t);
  await writeFile(join(config, 'enroll.json'), '{}');
  const key = join(config, 'installer-signing.pem');
  await writeFile(key, 'fixture', { mode: 0o600 });
  const unsigned = await release();
  assert.equal(unsigned.status, 2, unsigned.stderr);
  assert.match(unsigned.stderr, /Installer signing configuration/);
  await chmod(key, 0o644);
  const unsafe = await release();
  assert.equal(unsafe.status, 2, unsafe.stderr);
  assert.match(unsafe.stderr, /unsafe installer-signing/);
  await unlink(key);
  await mkdir(join(root, 'current'));
  await writeFile(join(root, 'current', 'installer-proof.json'), '{}');
  const missing = await release();
  assert.equal(missing.status, 2, missing.stderr);
  assert.match(missing.stderr, /Missing or unsafe installer-signing/);
});

test('rejects a stale consumer before switching a prepared release', async (t) => {
  const { config, root, release, stub, prepared } = await preparedRelease(t);
  await writeFile(join(prepared, 'installer.sha256'), 'a'.repeat(64));
  await writeFile(join(prepared, 'node'), '#!/bin/bash\necho candidate\n', {
    mode: 0o700
  });
  await writeFile(join(config, 'enroll.json'), '{}');
  await writeFile(join(config, 'cloud-hook-repos'), 'org/first\norg/second');
  await stub(
    'gh',
    'if [[ $* == *org/first/* ]]; then echo candidate; else echo stale; fi'
  );
  const report = join(root, 'report');
  await mkdir(report);
  const result = await release({ report });
  assert.equal(result.status, 75, result.stderr);
  assert.match(result.stderr, /Stale cloud hook in org\/second/);
  await assert.rejects(stat(join(root, 'current')), { code: 'ENOENT' });
  // Auto-deploy lands the hook from these, then retries.
  assert.equal(
    await readFile(join(report, 'stale-hooks'), 'utf8'),
    'org/second\n'
  );
  assert.equal(
    await readFile(join(report, 'expected-hook'), 'utf8'),
    'candidate\n'
  );
});

test('refuses a prepared release pinned for another approval mode', async (t) => {
  const { config, root, release, stub, prepared } = await preparedRelease(t);
  await writeFile(join(prepared, 'installer.sha256'), 'a'.repeat(64));
  await writeFile(join(prepared, 'installer.approval'), 'tailscale\n');
  // The default jq stub echoes stdin; this read names the file instead.
  await stub(
    'jq',
    'if [[ $1 == -r && $3 == */enroll.json ]]; then echo owner-key; else cat; fi'
  );
  await writeFile(
    join(config, 'enroll.json'),
    JSON.stringify({ host: 'hub.example.test', approval: 'owner-key' })
  );
  const result = await release();
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /approval changed since this release/);
  await assert.rejects(stat(join(root, 'current')), { code: 'ENOENT' });
});

test('refuses a release that cannot read the live policy, before switching', async (t) => {
  const { config, root, release, stub, prepared } = await preparedRelease(t);
  await symlink(process.execPath, join(prepared, 'node'));
  const loader = join(prepared, 'hub/policy.js');
  // The next step after the policy check that both modes reach.
  await stub(
    'systemctl',
    `
[[ "$*" == "--user show-environment" ]] && exit 0
[[ "$*" == "--user is-active --quiet example-sync.service" ]] || exit 98
probes=$(cat "$HOME/probes" 2>/dev/null || echo 0)
echo $((probes + 1)) > "$HOME/probes"
(( probes % 2 )) && exit 0
exit 3
`
  );
  /** @param {string} mode */
  const run = async (mode) => {
    await rm(join(root, '..', '..', 'probes'), { force: true });
    return release({ mode });
  };
  // The hub's real loader, so the message matches what an operator sees.
  await writeFile(
    loader,
    `export { loadPolicy, policyPath } from ${JSON.stringify(new URL('policy.js', import.meta.url).href)};\n`
  );
  const work = join(config, 'policy.json');
  const space = join(config, 'space-garden-policy.json');

  assert.equal((await run('rollback')).status, 75, 'no policy proceeds');
  await writeFile(work, '{"require_acceptance": true}');
  assert.equal((await run('rollback')).status, 75, 'a known policy proceeds');

  for (const file of [work, space]) {
    await writeFile(file, '{"future_setting": {"a": 1}}');
    for (const mode of ['rollback', 'deploy']) {
      const result = await run(mode);
      assert.equal(result.status, 2, result.stderr);
      assert.ok(result.stderr.includes(`${file}: future_setting`));
      assert.match(result.stderr, /Nothing was switched/);
    }
    await writeFile(file, '{}');
  }
  await writeFile(work, '{');
  assert.equal((await run('rollback')).status, 2, 'broken JSON stops');

  await writeFile(loader, 'export {};\n');
  assert.equal((await run('rollback')).status, 75, 'no loader proceeds');
  await unlink(loader);
  assert.equal((await run('rollback')).status, 75, 'no policy.js proceeds');
  await assert.rejects(stat(join(root, 'current')), { code: 'ENOENT' });
});

test('rechecks warehouse sync before activating a prepared release', async (t) => {
  const { root, release, stub } = await preparedRelease(t);
  await stub(
    'systemctl',
    `
[[ "$*" == "--user show-environment" ]] && exit 0
[[ "$*" == "--user is-active --quiet example-sync.service" ]] || exit 98
[[ -e "$HOME/sync-probed" ]] && exit 0
touch "$HOME/sync-probed"
exit 3
`
  );

  const result = await release({ mode: 'rollback' });

  assert.equal(result.status, 75);
  assert.match(result.stderr, /conflicting sync is active/);
  await assert.rejects(stat(join(root, 'current')), { code: 'ENOENT' });
});

test('reclaim observes the release windows and uses twice the claim TTL', async (t) => {
  const { root, lock, stub, stubs } = await fixture(t);
  const reclaim = fileURLToPath(new URL('reclaim.sh', import.meta.url));

  await mkdir(join(root, 'bin'), { recursive: true });
  await mkdir(join(lock, '..'), { recursive: true });
  await writeFile(join(root, 'deploy.lock'), '');
  await writeFile(lock, '');
  await writeFile(join(root, 'bin', 'bd'), '#!/bin/sh\nprintf "%s\\n" "$*"\n', {
    mode: 0o700
  });
  await mkdir(join(root, 'current'), { recursive: true });
  await writeFile(
    join(root, 'current', 'node'),
    '#!/bin/sh\nprintf "node %s\\n" "${1##*/}"\n',
    { mode: 0o700 }
  );
  await stub(
    'flock',
    '[[ "$*" == "-sn -E 75 9" || "$*" == "-sn -E 75 8" ]] || exit 98\n[[ "$TEST_LOCK_HELD" == "$4" ]] && exit 75\nexit 0'
  );

  /**
   * @param {string} utc
   * @param {string} lockHeld
   * @param {string} sync
   */
  function run(utc, lockHeld = '', sync = 'inactive') {
    const { stdout, status, stderr } = spawnSync('bash', [reclaim], {
      encoding: 'utf8',
      timeout: 3000,
      env: {
        HOME: join(root, '..', '..'),
        BASH_ENV: stubs,
        PATH: process.env.PATH,
        BEADS_SYNC_WINDOWS_UTC: '0550-0700 1750-1900',
        BEADS_SYNC_LOCK: lock,
        BEADS_SYNC_UNIT: 'example-sync.service',
        TEST_UTC: utc,
        TEST_LOCK_HELD: lockHeld,
        TEST_SYNC: sync
      }
    });
    assert.equal(status, 0, stderr);
    return stdout.trim();
  }

  assert.equal(run('0550'), '');
  assert.equal(run('1859'), '');
  assert.equal(run('1900', '8'), '');
  assert.equal(run('1900', '9'), '');
  assert.equal(run('1900', '', 'active'), '');
  // Expired leases first, then claims a session left behind.
  assert.equal(run('1900'), 'reclaim --older-than 10m\nnode release-stale.js');
});

/**
 * A prepared release with a prior release and a hub workspace, whose stock
 * binary answers a read as `read` says.
 *
 * @param {TestContext} t
 * @param {string} read - bash run for `bd -C <workspace> list ...`
 */
async function upgradeWith(t, read) {
  const fixtureRelease = await preparedRelease(t);
  const { root } = fixtureRelease;
  const home = join(root, '..', '..');
  const prior = join(root, 'releases', 'a'.repeat(40));
  await mkdir(prior, { recursive: true });
  await writeFile(join(prior, '.prepared'), '');
  await symlink('releases/' + 'a'.repeat(40), join(root, 'current'));
  await mkdir(join(home, '.local/state/beads-hub/workspace/.beads'), {
    recursive: true
  });
  await writeFile(
    join(home, '.local/state/beads-hub/workspace/.beads/metadata.json'),
    '{}'
  );
  await writeFile(
    join(root, 'bin', 'bd'),
    `#!/bin/bash
if [[ $1 == --version ]]; then echo "bd version 1.4.0"; exit 0; fi
if [[ $* == 'metrics off' ]]; then touch "$HOME/bd-metrics-off"; exit 0; fi
[[ $1 == -C && $3 == list ]] || exit 98
${read}
`,
    { mode: 0o700 }
  );
  return fixtureRelease;
}

for (const pending of [false, true]) {
  const behavior = pending
    ? 'stops running ops-sync for migration'
    : 'leaves running ops-sync alone';
  test(`deploy disables the timer and ${behavior}`, async (t) => {
    const { root, prepared, release, stub } = await upgradeWith(
      t,
      pending ? "echo 'schema migration(s) pending' >&2; exit 1" : 'exit 0'
    );
    const home = join(root, '..', '..');
    const units = join(home, '.config/systemd/user');
    await mkdir(units, { recursive: true });
    await writeFile(join(units, 'beads-hub-ops-sync.timer'), '');
    await cp(new URL('units', import.meta.url), join(prepared, 'hub/units'), {
      recursive: true
    });
    if (process.platform === 'darwin') await stub('mv', 'exec gmv "$@"');
    // Fail at Dolt restart to exercise cleanup too, without needing a server.
    await stub(
      'systemctl',
      `
case "$*" in
  '--user is-active --quiet example-sync.service') exit 3 ;;
  '--user disable --now beads-hub-ops-sync.timer') touch "$HOME/timer-disabled" ;;
  '--user stop '*'beads-hub-ops-sync.service'*) touch "$HOME/job-stopped" ;;
  '--user restart beads-hub-dolt.service') exit 42 ;;
esac
`
    );
    const result = await release({ migrate: pending });
    assert.equal(result.status, 42, result.stderr);
    await stat(join(home, 'timer-disabled'));
    const stopped = stat(join(home, 'job-stopped'));
    if (pending) await stopped;
    else await assert.rejects(stopped, { code: 'ENOENT' });
  });
}

test('refuses pending schema migrations without --migrate, before switching', async (t) => {
  const { root, release } = await upgradeWith(
    t,
    `echo 'bd upgraded to v1.4.0: 8 schema migration(s) pending on this database — not auto-applying (#5920).' >&2; exit 1`
  );
  const result = await release();
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stderr, /Rerun with --migrate/);
  assert.equal(
    await readlink(join(root, 'current')),
    'releases/' + 'a'.repeat(40)
  );
});

test('refuses a deploy when the pinned Beads cannot read the hub database', async (t) => {
  const { root, release } = await upgradeWith(
    t,
    `echo 'Dolt server unreachable' >&2; exit 1`
  );
  const result = await release();
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Dolt server unreachable/);
  assert.match(result.stderr, /Nothing was switched/);
  assert.equal(
    await readlink(join(root, 'current')),
    'releases/' + 'a'.repeat(40)
  );
});

test('units that need Dolt keep retrying while it starts', async () => {
  for (const unit of ['core', 'household']) {
    const text = await readFile(
      new URL(`units/beads-hub-${unit}.service`, import.meta.url),
      'utf8'
    );
    assert.match(text, /^StartLimitIntervalSec=0$/m, unit);
    assert.match(text, /^RestartSec=\d+$/m, unit);
  }
});

test('a deploy sets the saved Dolt root password before Beads reads the database', async (t) => {
  const password = 'f'.repeat(48);
  // The stock binary presents the saved credential, as Beads does.
  const { root, release, prepared, config } = await upgradeWith(
    t,
    `[[ $(< "$HOME/server-password") == ${password} ]] || { echo "Access denied for user 'root'" >&2; exit 1; }`
  );
  const home = join(root, '..', '..');
  await mkdir(join(prepared, 'hub'), { recursive: true });
  await writeFile(
    join(prepared, 'hub/dolt-root.sh'),
    await readFile(new URL('dolt-root.sh', import.meta.url))
  );
  await writeFile(
    join(config, 'dolt-credentials'),
    `[127.0.0.1:18130]\npassword = ${password}\n`,
    { mode: 0o600 }
  );
  // An existing hub: root still has Dolt's default empty password.
  await writeFile(join(home, 'server-password'), '');
  await writeFile(
    join(root, 'bin', 'dolt'),
    `#!/bin/bash
case "$*" in
  'config --global --add versioncheck.disabled true') exit 0 ;;
  'config --global --add metrics.disabled true') exit 0 ;;
  version) echo 'dolt version 2.7.5'; exit 0 ;;
  '--host 127.0.0.1 --port 18130 --no-tls -u root sql') ;;
  *) exit 98 ;;
esac
[[ $DOLT_CLI_PASSWORD == "$(< "$HOME/server-password")" ]] || exit 1
while IFS= read -r line; do
  if [[ $line =~ ^ALTER\\ USER\\ IF\\ EXISTS\\ \\'root\\'@\\'localhost\\'\\ IDENTIFIED\\ BY\\ \\'([0-9a-f]+)\\'\\;$ ]]; then
    printf '%s' "\${BASH_REMATCH[1]}" > "$HOME/server-password"
  fi
done
`,
    { mode: 0o700 }
  );

  const result = await release();

  assert.doesNotMatch(result.stderr, /Could not read|Access denied/);
  assert.equal(
    await readFile(join(home, 'server-password'), 'utf8'),
    password,
    'Dolt root must not have an empty password (one owner for core credentials): deploy.sh runs dolt-root.sh ensure before Beads connects'
  );
  assert.equal(
    await readlink(join(root, 'current')),
    'releases/' + 'a'.repeat(40)
  );
});

/**
 * A first deploy on a fresh host that runs through activation: fake Dolt and
 * Beads binaries, a listener on Dolt's port, and every systemctl call recorded
 * in systemctl.log under the returned home.
 *
 * @param {TestContext} t
 */
async function firstDeploy(t) {
  const { config, root, release, prepared, stub } = await preparedRelease(t);
  const home = join(root, '..', '..');
  // Activation uses GNU mv -T.
  if (process.platform === 'darwin') await stub('mv', 'exec gmv "$@"');
  // Units start and pass their checks; each call is recorded.
  await stub(
    'systemctl',
    'echo "$*" >> "$HOME/systemctl.log"\n[[ "$*" == "--user is-active --quiet example-sync.service" ]] && exit 1\nexit 0'
  );
  await stub(
    'curl',
    '[[ " $* " == *" --config - "* ]] && cat >/dev/null\n[[ " $* " == *" -w "* ]] && echo 401\nexit 0'
  );
  // Deploy waits for something to accept on Dolt's port. Release preparation
  // runs these tests on the hub itself, where the real Dolt already does.
  const dolt = createServer((socket) => socket.end());
  const listening = await new Promise((resolve, reject) =>
    dolt
      .once('error', (/** @type {NodeJS.ErrnoException} */ error) =>
        error.code === 'EADDRINUSE' ? resolve(false) : reject(error)
      )
      .listen(18130, '127.0.0.1', () => resolve(true))
  );
  if (listening) t.after(() => dolt.close());
  await mkdir(join(prepared, 'hub'), { recursive: true });
  await writeFile(
    join(prepared, 'hub/dolt-root.sh'),
    await readFile(new URL('dolt-root.sh', import.meta.url))
  );
  await cp(new URL('units', import.meta.url), join(prepared, 'hub/units'), {
    recursive: true
  });
  // A fresh Dolt: root starts with the default empty password.
  await writeFile(join(home, 'server-password'), '');
  await writeFile(
    join(root, 'bin', 'dolt'),
    `#!/bin/bash
case "$*" in
  'config --global --add versioncheck.disabled true') exit 0 ;;
  'config --global --add metrics.disabled true') exit 0 ;;
  version) echo 'dolt version 2.7.5'; exit 0 ;;
  '--host 127.0.0.1 --port 18130 --no-tls -u root sql') ;;
  config*) exit 0 ;;
  *) exit 98 ;;
esac
[[ $DOLT_CLI_PASSWORD == "$(< "$HOME/server-password")" ]] || exit 1
while IFS= read -r line; do
  if [[ $line =~ ^ALTER\\ USER\\ IF\\ EXISTS\\ \\'root\\'@\\'localhost\\'\\ IDENTIFIED\\ BY\\ \\'([0-9a-f]+)\\'\\;$ ]]; then
    printf '%s' "\${BASH_REMATCH[1]}" > "$HOME/server-password"
  fi
done
`,
    { mode: 0o700 }
  );
  // bd init reads no credentials file; it must be given the password.
  await writeFile(
    join(root, 'bin', 'bd'),
    `#!/bin/bash
if [[ $1 == --version ]]; then echo "bd version 1.4.0"; exit 0; fi
if [[ $* == 'metrics off' ]]; then touch "$HOME/bd-metrics-off"; exit 0; fi
[[ $1 == init ]] || exit 98
[[ \${BEADS_DOLT_PASSWORD-} == "$(< "$HOME/server-password")" ]] || { echo "Access denied for user 'root'" >&2; exit 1; }
touch "$HOME/initialized"
`,
    { mode: 0o700 }
  );
  return { config, home, release };
}

/**
 * The timers a deploy enabled, from the recorded systemctl calls.
 *
 * @param {string} home
 */
async function enabledTimers(home) {
  const log = await readFile(join(home, 'systemctl.log'), 'utf8');
  return log
    .split('\n')
    .filter((line) => line.startsWith('--user enable '))
    .flatMap((line) => line.split(' '))
    .filter((word) => word.endsWith('.timer'))
    .sort();
}

test('a default install schedules only the jobs that work without setup', async (t) => {
  const { home, release } = await firstDeploy(t);

  const result = await release();

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    await enabledTimers(home),
    ['beads-hub-backup.timer', 'beads-hub-reclaim.timer'],
    'An optional job is on only once its configuration exists (one small core): name the file it needs as ConditionPathExists in its .timer, which deploy.sh start_jobs reads'
  );
});

test('a deploy turns on the optional jobs whose configuration exists', async (t) => {
  const { config, home, release } = await firstDeploy(t);
  await writeFile(join(config, 'ops.json'), '{}');
  await writeFile(join(config, 'handoff-wake.json'), '{}');
  await appendFile(
    join(config, 'deploy.env'),
    'BEADS_DEPLOY_ALLOWED_SIGNERS=/tmp/allowed-signers\n'
  );

  const result = await release();

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(await enabledTimers(home), [
    'beads-hub-autodeploy.timer',
    'beads-hub-backup.timer',
    'beads-hub-handoff-wake.timer',
    'beads-hub-ops-sync.timer',
    'beads-hub-reclaim.timer',
    'beads-hub-weekly.timer'
  ]);
});

test('a deploy stops and removes units no release ships any more', async (t) => {
  const { home, release } = await firstDeploy(t);
  const units = join(home, '.config/systemd/user');
  await mkdir(units, { recursive: true });
  const retired = [
    'beads-hub-telegram.service',
    'beads-hub-digest.timer',
    'beads-hub-digest.service',
    'beads-hub-activity-feed.timer',
    'beads-hub-activity-feed.service',
    'beads-hub-gate-alerts.timer',
    'beads-hub-gate-alerts.service'
  ];
  for (const unit of retired) await writeFile(join(units, unit), '');

  const result = await release();

  assert.equal(result.status, 0, result.stderr);
  const log = await readFile(join(home, 'systemctl.log'), 'utf8');
  const left = await readdir(units);
  for (const unit of retired) {
    assert.match(log, new RegExp(`--user disable --now ${unit}`));
    assert.ok(!left.includes(unit), unit + ' must not stay installed');
  }
});

test('a first deploy initializes the workspace as Dolt root with the saved password', async (t) => {
  const { home, release } = await firstDeploy(t);

  const result = await release();

  assert.doesNotMatch(
    result.stderr,
    /Access denied/,
    'deploy.sh must run bd init through dolt-root.sh with-password (one owner for core credentials)'
  );
  for (const off of ['bd-metrics-off']) await stat(join(home, off));
  await stat(join(home, 'initialized')).catch(() =>
    assert.fail('bd init did not run:\n' + result.stderr)
  );
});

test('preflight names every host problem at once, before changing anything', async (t) => {
  // hub-zr7gi, hub-yrnaf: a fresh host failed one problem at a time, late.
  const { config, root, release, stub } = await preparedRelease(t);
  const home = join(root, '..', '..');
  await stub('id', '[[ $1 == -un ]] && echo root || echo 0');
  await stub(
    'systemctl',
    '[[ "$*" == "--user show-environment" ]] && exit 1\n[[ "$*" == "--user is-active --quiet example-sync.service" ]] && exit 3\nexit 98'
  );
  await stub('loginctl', 'echo no');
  // Another user's listener: ss shows no process for it.
  await stub('ss', "echo 'LISTEN 0 4096 127.0.0.1:18131 0.0.0.0:*'");
  await unlink(join(config, 'gateway-token'));

  const result = await release();

  assert.equal(result.status, 2, result.stderr);
  for (const problem of [
    /Running as root.*Fix: create a dedicated non-root user/,
    /systemd user bus is unreachable/,
    /Fix: sudo loginctl enable-linger root/,
    /gateway-token is missing/,
    /Port 18131 is held by another program/
  ]) {
    assert.match(result.stderr, problem);
  }
  assert.match(
    result.stderr,
    /Preflight found 5 problem\(s\)\. Nothing was changed\./
  );
  for (const untouched of [
    join(root, 'deploy.lock'),
    join(home, '.local/state'),
    join(home, '.config/systemd')
  ]) {
    await assert.rejects(stat(untouched), { code: 'ENOENT' }, untouched);
  }
});

test('preflight passes ports held by this hub and refuses ones held by others', async (t) => {
  const { release, stub } = await preparedRelease(t);
  const proc = await mkdtemp(join(tmpdir(), 'beads-preflight-proc-'));
  t.after(() => rm(proc, { recursive: true, force: true }));
  const unit = '0::/user.slice/user-1000.slice/user@1000.service';
  for (const [pid, cgroup] of [
    ['111', `${unit}/beads-hub.slice/beads-hub-dolt.service`],
    ['222', `${unit}/app.slice/other.service`]
  ]) {
    await mkdir(join(proc, pid));
    await writeFile(join(proc, pid, 'cgroup'), cgroup + '\n');
  }
  const hub =
    'LISTEN 0 4096 127.0.0.1:18130 0.0.0.0:* users:(("dolt",pid=111,fd=7))';
  await stub(
    'ss',
    `printf '%s\\n' '${hub}' 'LISTEN 0 511 127.0.0.1:18133 0.0.0.0:* users:(("node",pid=222,fd=20))' 'LISTEN 0 511 [::1]:18135 [::]:*' 'LISTEN 0 511 127.0.0.1:18134 0.0.0.0:*'`
  );

  const refused = await release({ proc });

  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /Port 18133 is held by another program/);
  assert.match(refused.stderr, /Port 18135 is held by another program/);
  assert.doesNotMatch(refused.stderr, /Port 1813[04]/);

  // A redeploy: the live hub holds its own ports, and preflight lets it on.
  await stub('ss', `printf '%s\\n' '${hub}'`);
  const redeploy = await release({ proc });
  assert.doesNotMatch(redeploy.stderr, /Preflight/);
});
