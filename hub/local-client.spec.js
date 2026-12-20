import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { authenticate } from './automation.js';
import { RELEASE_ANY } from './cli.js';
import { configureClient } from './local-client.js';

/** @param {import('node:test').TestContext} t */
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'local-hub-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'config'));
  mkdirSync(join(root, 'client/.beads'), { recursive: true });
  return {
    setup: (project = 'original') =>
      configureClient(root, 'hub', project, 'http://127.0.0.1:28132'),
    core: join(root, 'config/core-tokens'),
    gateway: join(root, 'config/gateway-token'),
    registry: join(root, 'config/cli.json'),
    machine: join(root, 'client/token'),
    target: join(root, 'client/.beads/http_target.json')
  };
}

test('partial setup resumes from private credentials and pins the same project', async (t) => {
  const { setup, core, gateway, registry, machine, target } = fixture(t);
  setup();
  const files = [core, gateway, registry, machine, target];
  const before = files.map((file) => readFileSync(file, 'utf8'));
  unlinkSync(core);
  unlinkSync(registry);
  unlinkSync(target);
  setup();
  setup();
  for (const [i, file] of files.entries()) {
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(readFileSync(file, 'utf8'), before[i]);
  }
  const token = readFileSync(machine, 'utf8');
  assert.equal(await authenticate(registry, undefined), undefined);
  assert.equal(
    await authenticate(registry, readFileSync(gateway, 'utf8')),
    undefined
  );
  const identity = await authenticate(registry, token);
  assert.equal(identity?.actor, 'hub');
  assert.ok(identity?.tools.includes('ready.list'));
  assert.ok(!identity.tools.includes(RELEASE_ANY));
  assert.throws(() => setup('different'), /Project changed/);
  assert.equal(
    JSON.parse(readFileSync(target, 'utf8')).expect_project_id,
    'original'
  );
});

test('reruns respect reduced grants and refuse unsafe or mismatched credentials', (t) => {
  const { setup, registry, machine, core } = fixture(t);
  setup();
  const clients = JSON.parse(readFileSync(registry, 'utf8'));
  clients.hub.tools = ['ready.list'];
  writeFileSync(registry, JSON.stringify(clients));
  setup();
  assert.deepEqual(JSON.parse(readFileSync(registry, 'utf8')), clients);
  chmodSync(machine, 0o644);
  assert.throws(() => setup(), /0600/);
  chmodSync(machine, 0o600);
  writeFileSync(core, 'different');
  assert.throws(() => setup(), /disagree/);
  unlinkSync(core);
  unlinkSync(registry);
  assert.throws(() => setup(), /missing client registry/);
});

test('generated bdh sends the client lease through the token command', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'local hub-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'workspace/.beads'), { recursive: true });
  mkdirSync(join(root, 'client/.beads'), { recursive: true });
  mkdirSync(join(root, 'config'));
  writeFileSync(
    join(root, 'workspace/.beads/metadata.json'),
    JSON.stringify({ project_id: 'original' })
  );
  writeFileSync(
    join(root, 'native'),
    `#!/usr/bin/env bash
set -eu
[[ $1 == ready && $BEADS_HUB_PROJECT == original && $BEADS_HUB_MACHINE == hub ]]
[[ $BEADS_HTTP_TOKEN_COMMAND == 127.0.0.1:28132=* ]]
[[ $BEADS_HUB_LEASE == .claude.* ]]
[[ $(sh -c "\${BEADS_HTTP_TOKEN_COMMAND#*=}") == "$(cat "$BEADS_HUB_TOKEN_FILE")$BEADS_HUB_LEASE" ]]
`,
    { mode: 0o700 }
  );
  execFileSync('bash', [
    '-c',
    `source hub/local.sh
work=$1
name=hub
client_bin=$work/native
placeholder_client
configure_client
set_status 'starting the core'
rc=0
"$work/client/dibs" create early 2>"$work/early" || rc=$?
[[ $rc == 75 ]]
grep -q 'not ready yet (starting the core)' "$work/early"
DIBS_LOCAL_PROBE=1 BEADS_CALLER=claude BEADS_CALLER_SESSION=demo quiet "$work/client/bdh" ready
set_status ready
BEADS_CALLER=claude BEADS_CALLER_SESSION=demo "$work/client/dibs" ready
placeholder_client
configure_client
BEADS_CALLER=claude BEADS_CALLER_SESSION=demo "$work/client/bdh" ready`,
    'test',
    root
  ]);
});
