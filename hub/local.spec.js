import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

/**
 * A private state directory and a fake Dolt whose sql-server runs SERVER.
 *
 * @param {import('node:test').TestContext} t
 * @param {string} server
 */
function fixture(t, server) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'local-start-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'dolt'),
    `#!/usr/bin/env bash\n[[ $1 == config ]] && { echo 'harmless first-run note'; exit 0; }\n${server}\n`,
    { mode: 0o700 }
  );
  writeFileSync(join(bin, 'bd'), '#!/usr/bin/env bash\nexit 1\n', {
    mode: 0o700
  });
  const state = join(root, 'state');
  mkdirSync(state, { mode: 0o700 });
  return { root, bin, state };
}

/**
 * Source the launcher and run start_local on spare ports.
 *
 * @param {{ bin: string, state: string }} f
 * @param {Record<string, string>} env
 */
function start(f, env) {
  const began = Date.now();
  const result = spawnSync(
    'bash',
    [
      '-c',
      `source hub/local.sh
prepare_local "$1" "$2/bd" "$2/bd" "$2/dolt"
name=hub dolt_port=28180 core_port=28181 gateway_port=28182
trap stop_local EXIT
start_local`,
      'test',
      f.state,
      f.bin
    ],
    {
      encoding: 'utf8',
      // The fixtures live in the system temp directory, which the launcher
      // refuses for real use.
      env: { ...process.env, DIBS_LOCAL_TMP_OK: '1', ...env }
    }
  );
  return { ...result, seconds: (Date.now() - began) / 1000 };
}

test('local workspace init explicitly disables prompts and cannot read launcher input', (t) => {
  const f = fixture(t, 'exit 0');
  mkdirSync(join(f.state, 'workspace'));
  writeFileSync(
    join(f.bin, 'bd'),
    `#!/usr/bin/env bash
[[ $1 == init ]] || exit 3
if read -r -t 1 incoming; then
  echo 'workspace init consumed launcher input' >&2
  exit 4
fi
for arg; do
  [[ $arg == --non-interactive ]] && exit 0
done
echo 'missing bd init --non-interactive' >&2
exit 5
`,
    { mode: 0o700 }
  );
  const run = spawnSync(
    'bash',
    [
      '-c',
      `source hub/local.sh
work=$1 client_bin=$2 name=hub stage='creating the workspace (first start only)'
root_wrapper() { shift; "$@"; }
root=(root_wrapper)
init_workspace`,
      'test',
      f.state,
      join(f.bin, 'bd')
    ],
    { encoding: 'utf8', input: 'unexpected input\n', timeout: 5000 }
  );
  assert.equal(run.error, undefined);
  assert.equal(run.status, 0, run.stderr);
});

test('a service that never listens fails within DIBS_START_TIMEOUT, naming the step and log', (t) => {
  const f = fixture(t, 'exec sleep 30');
  const run = start(f, { DIBS_START_TIMEOUT: '2' });
  assert.notEqual(run.status, 0);
  assert.ok(run.seconds < 10, `took ${run.seconds}s`);
  assert.match(run.stdout, /Local hub: starting Dolt/);
  assert.match(
    run.stderr,
    /failed while starting Dolt\. Dolt did not open port 28180 within DIBS_START_TIMEOUT=2s/
  );
  assert.match(run.stderr, new RegExp(`${f.state}/dolt\\.log`));
  assert.doesNotMatch(run.stderr, /harmless first-run note/);
  assert.match(
    readFileSync(join(f.state, 'startup'), 'utf8'),
    /^(failed while starting Dolt|stopped)/
  );
});

test('a service that exits fails at once and shows its log', (t) => {
  const f = fixture(t, 'echo "dolt: cannot bind" >&2; exit 3');
  const run = start(f, { DIBS_START_TIMEOUT: '60' });
  assert.notEqual(run.status, 0);
  assert.ok(run.seconds < 10, `took ${run.seconds}s`);
  assert.match(run.stderr, /failed while starting Dolt\. Dolt exited\./);
  assert.match(run.stderr, /dolt: cannot bind/);
});

test('the client says the hub is still starting before it is configured', (t) => {
  const f = fixture(t, 'exec sleep 30');
  const run = start(f, { DIBS_START_TIMEOUT: '1' });
  assert.match(run.stdout, /Local hub: starting in/);
  assert.doesNotMatch(run.stdout + run.stderr, /Local hub ready/);
  const client = spawnSync(join(f.state, 'client/bdh'), ['ready'], {
    encoding: 'utf8'
  });
  assert.equal(client.status, 75);
  assert.match(client.stderr, /not ready yet .*Wait for the launcher/);
  assert.doesNotMatch(client.stderr, /Local hub ready|starting: starting/);
});

test('shutdown stops this instance’s detached database proxy and no other', async (t) => {
  const f = fixture(t, 'exit 0');
  const other = join(f.root, 'other');
  /** @param {string} root */
  const proxy = (root) => {
    mkdirSync(root, { recursive: true });
    const child = spawn(
      process.execPath,
      [
        '-e',
        'setInterval(() => {}, 1000)',
        'db-proxy-child',
        '--root',
        root,
        '--port',
        '0'
      ],
      { detached: true, stdio: 'ignore' }
    );
    t.after(() => {
      try {
        process.kill(/** @type {number} */ (child.pid));
      } catch {
        // already stopped
      }
    });
    writeFileSync(join(root, 'proxy.pid'), JSON.stringify({ pid: child.pid }));
    let exited = false;
    child.on('exit', () => (exited = true));
    return () => exited;
  };
  const mine = proxy(join(f.state, 'workspace/.beads/dolt'));
  const theirs = proxy(join(other, 'workspace/.beads/dolt'));
  await new Promise((resolve) => setTimeout(resolve, 300));
  // Asynchronous, so this process reaps the proxy it parents meanwhile.
  await promisify(execFile)('bash', [
    '-c',
    'source hub/local.sh; work=$1; stop_local',
    'test',
    f.state
  ]);
  assert.equal(mine(), true);
  assert.equal(theirs(), false);
});

test('slow workspace initialization cannot use up the next listener wait', () => {
  const run = spawnSync(
    'bash',
    [
      '-c',
      `
    source hub/local.sh
    work=$(mktemp -d)
    DIBS_START_TIMEOUT=2
    start_deadline=$((SECONDS + DIBS_START_TIMEOUT))
    step 'creating the workspace'
    sleep 3
    step 'starting the core'
    python3 -c 'import socket,time
s=socket.socket()
s.bind(("127.0.0.1",28181))
s.listen()
s.accept()
time.sleep(10)' &
    child=$!
    trap 'kill "$child" 2>/dev/null || true; wait "$child" || true; rm -rf "$work"' EXIT
    wait_port core 28181 /dev/null
  `
    ],
    { encoding: 'utf8' }
  );
  assert.equal(run.status, 0, run.stderr);
});

test('the launcher refuses root before starting anything, saying why', (t) => {
  const f = fixture(t, 'exit 1');
  writeFileSync(join(f.bin, 'id'), '#!/usr/bin/env bash\necho 0\n', {
    mode: 0o700
  });
  const run = start(f, { PATH: `${f.bin}:${process.env.PATH}` });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /regular user, not root/);
  assert.doesNotMatch(run.stdout, /Local hub:/);
});

test('the launcher refuses a state directory under /tmp before starting anything, saying what to use', (t) => {
  const f = fixture(t, 'exit 1');
  const state = mkdtempSync('/tmp/local-state-');
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const trial = join(state, 'dibs-state');
  const run = start(
    { ...f, state: trial },
    { HOME: state, DIBS_LOCAL_TMP_OK: '' }
  );
  assert.equal(run.status, 1);
  assert.match(run.stderr, /under a temporary directory, and Beads refuses/);
  assert.equal(existsSync(trial), false);
  assert.match(run.stderr, /outside temporary directories/);
  assert.doesNotMatch(run.stdout, /Local hub:/);
});

test("a failed step leads with the log's Error lines, not the usage text after them", (t) => {
  const usage = Array.from({ length: 30 }, (_, i) => `  usage line ${i}`).join(
    '\\n'
  );
  const f = fixture(
    t,
    `echo "Error: BEADS_DIR points to unsafe location: x" >&2; printf '${usage}\\n' >&2; exit 3`
  );
  const run = start(f, { DIBS_START_TIMEOUT: '60' });
  assert.notEqual(run.status, 0);
  assert.match(
    run.stderr,
    /Errors in .*dolt\.log:\n {2}Error: BEADS_DIR points to unsafe location/
  );
  assert.doesNotMatch(run.stderr, /usage line 29/);
});
