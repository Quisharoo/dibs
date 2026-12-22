import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// Grok Bot on a fresh Ubuntu client: `dibs ready | head` printed a Python
// BrokenPipeError traceback, and "More available" ran into an item line.
test('dibs ready piped to head stops quietly and keeps the notice on its own line', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'ready-pipe-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, 'bin');
  const client = join(home, 'client');
  await mkdir(bin);
  await mkdir(join(client, '.beads'), { recursive: true });
  await writeFile(join(home, 'machine.gateway.token'), 'secret\n', {
    mode: 0o600
  });
  await writeFile(
    join(bin, 'bd-hub'),
    `#!/bin/bash
case $1 in
  connect) echo '{"url":"https://hub.example.test","expect_project_id":"work"}' > "$BEADS_DIR/http_target.json" ;;
  --version) echo 'bd version 1.4.0' ;;
  metrics) echo 'Anonymous usage metrics: OFF' ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o700 }
  );
  const items = Array.from({ length: 5000 }, (_, i) => ({
    id: `hub-${i}`,
    priority: 2,
    issue_type: 'task',
    title: 'A task with a reasonably long title so output exceeds a pipe buffer'
  }));
  await writeFile(
    join(home, 'ready.json'),
    JSON.stringify({ items, has_more: true })
  );
  await writeFile(
    join(bin, 'curl'),
    `#!/bin/bash
read -r _
case \${@: -1} in
  */identity) printf 'desk work context ready.list\\n200' ;;
  */identity\\?*) echo 'desk work context ready.list core=1.4.0 client=fixture' ;;
  */v0/beads/ready*exclude_type=epic*exclude_label=parked*) cat "$HOME/ready.json" ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o700 }
  );
  const env = {
    HOME: home,
    PATH: bin + ':' + process.env.PATH,
    BEADS_HUB_NO_AUTO_UPDATE: '1'
  };
  const install = spawnSync(
    '/bin/bash',
    [
      '-ec',
      `
scripts=$PWD/scripts
bin=$HOME/bin client=$HOME/client stage=$HOME token_file=$HOME/machine.gateway.token
name=desk endpoint=hub.example.test project_id=work hub_ca= setup_path=no
git() { :; }
use_hub_proxy() { :; }
hub_curl() { curl -q "$@"; }
. scripts/install-wrapper.sh
`
    ],
    { encoding: 'utf8', env }
  );
  assert.equal(install.status, 0, install.stderr);

  const piped = spawnSync(
    '/bin/bash',
    ['-c', `"$HOME/bin/bdh" ready -n 99 | head -1`],
    {
      encoding: 'utf8',
      env
    }
  );
  assert.equal(
    piped.stdout,
    'hub-0 [P2] [task] A task with a reasonably long title so output exceeds a pipe buffer\n'
  );
  assert.doesNotMatch(piped.stderr, /Traceback|BrokenPipe/);

  const full = spawnSync('/bin/bash', [join(bin, 'bdh'), 'ready', '-n', '99'], {
    encoding: 'utf8',
    env
  });
  assert.equal(full.status, 0, full.stderr);
  assert.equal(
    full.stderr,
    'More available. Use dibs ready --limit 0 for all.\n'
  );
  assert.ok(full.stdout.endsWith('\n'));

  // pickup releases what its dead agent held, so it needs unclaim's hub access
  // (hub-h3p95). Other commands do not get it.
  await writeFile(
    join(bin, 'beads-attribution.py'),
    'import os\nprint(os.environ.get("BEADS_HUB_URL"), os.path.basename(os.environ.get("BEADS_HUB_TOKEN_FILE", "")))\n'
  );
  for (const [command, expected] of [
    ['unclaim', 'https://hub.example.test machine.gateway.token\n'],
    ['pickup', 'https://hub.example.test machine.gateway.token\n'],
    ['show', 'None \n']
  ]) {
    const run = spawnSync('/bin/bash', [join(bin, 'bdh'), command, 'hub-1'], {
      encoding: 'utf8',
      env
    });
    assert.equal(run.stdout, expected, command + run.stderr);
  }
});
