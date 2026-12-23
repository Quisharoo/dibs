import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('installed doctor diagnoses failures without updates or disclosing credentials', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'doctor-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, 'bin');
  const client = join(home, 'client');
  const token = join(home, 'machine.gateway.token');
  const secret = randomBytes(32).toString('hex');
  const env = {
    HOME: home,
    PATH: bin + ':' + process.env.PATH,
    BEADS_HUB_PROXY: 'https://user:' + secret + '@proxy.example.test'
  };
  await mkdir(bin);
  await mkdir(join(client, '.beads'), { recursive: true });
  await writeFile(token, secret + '\n', { mode: 0o600 });
  await writeFile(
    join(bin, 'bd-hub'),
    `#!/bin/bash
case $1 in
  connect) echo '{"url":"https://hub.example.test","expect_project_id":"work"}' > "$BEADS_DIR/http_target.json" ;;
  --version) echo 'bd version 1.4.2' ;;
  metrics) echo 'Anonymous usage metrics: OFF' ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o700 }
  );
  await writeFile(
    join(bin, 'curl'),
    `#!/bin/bash
read -r header
[[ $header == "Authorization: Bearer $(<"$HOME/machine.gateway.token")" && $https_proxy == "$BEADS_HUB_PROXY" && $* != *"$header"* ]] || exit 1
case \${@: -1} in
  */identity)
    echo "$header $https_proxy" >&2
    case $FAULT in
      gateway) exit 7 ;;
      credentials) printf '%s\\n401' "$header" ;;
      remote-project) printf 'desk wrong\\n200' ;;
      *) printf 'desk work context ready.list %s\\n200' "$header" ;;
    esac ;;
  */identity\\?*) echo 'desk work context ready.list core=1.4.0 client=fixture' ;;
  */v0/beads/ready*) echo '{"items":[]}' ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o700 }
  );
  const install = spawnSync(
    '/bin/bash',
    [
      '-ec',
      `
scripts=$PWD/scripts
bin=$HOME/bin client=$HOME/client stage=$HOME token_file=$HOME/machine.gateway.token
name=desk endpoint=hub.example.test project_id=work hub_ca= setup_path=no
git() { :; }
use_hub_proxy() { export https_proxy="$BEADS_HUB_PROXY"; }
hub_curl() { curl -q "$@"; }
. scripts/install-wrapper.sh
`
    ],
    { encoding: 'utf8', env: { ...env, BEADS_HUB_NO_AUTO_UPDATE: '1' } }
  );
  assert.equal(install.status, 0, install.stderr);
  const target = join(client, '.beads/http_target.json');
  const original = await readFile(target, 'utf8');
  const before = await readdir(client, { recursive: true });
  let localHub = false;
  const run = (/** @type {string} */ fault, json = true) => {
    const result = spawnSync(
      '/bin/bash',
      [join(bin, 'bdh'), 'doctor', ...(json ? ['--json'] : [])],
      {
        encoding: 'utf8',
        env: {
          ...env,
          FAULT: fault,
          PATH: fault === 'dependencies' ? bin : env.PATH
        }
      }
    );
    assert.ok(!(result.stdout + result.stderr).includes(secret));
    assert.equal(result.stderr, '');
    assert.equal(result.status, fault ? 1 : 0, result.stdout);
    if (!json) return result.stdout;
    const { exit_code, checks } = JSON.parse(result.stdout);
    assert.equal(exit_code, result.status);
    assert.deepEqual(Object.keys(checks), [
      'dependencies',
      'permissions',
      'gateway',
      'credentials',
      'project',
      'services'
    ]);
    for (const name of Object.keys(checks)) {
      if (name === fault.replace('remote-', '')) {
        assert.equal(checks[name].status, 'fail');
        assert.ok(checks[name].remedy.length > 10);
      } else if (!fault) {
        assert.equal(
          checks[name].status,
          name === 'services' && !localHub ? 'skipped' : 'ok'
        );
      }
    }
    return result.stdout;
  };
  run('');
  assert.match(run('', false), /project: ok/);
  for (const fault of ['credentials', 'gateway', 'remote-project']) {
    run(fault);
    assert.match(
      run(fault, false),
      new RegExp(fault.replace('remote-', '') + ': fail .+')
    );
  }
  assert.equal(await readFile(target, 'utf8'), original);
  assert.equal(await readFile(token, 'utf8'), secret + '\n');
  await writeFile(token, secret + '-invalid');
  assert.equal(JSON.parse(run('credentials')).checks.gateway.status, 'skipped');
  await writeFile(token, secret + '\n');
  await writeFile(target, '{}');
  run('project');
  await writeFile(target, original);
  await chmod(token, 0o644);
  run('permissions');
  await chmod(token, 0o600);
  assert.match(run('dependencies'), /python3/);
  await mkdir(join(home, '.config/systemd/user'), { recursive: true });
  await writeFile(
    join(home, '.config/systemd/user/beads-hub-core.service'),
    ''
  );
  await writeFile(join(bin, 'systemctl'), '#!/bin/bash\nexit 3\n', {
    mode: 0o700
  });
  localHub = true;
  run('services');
  await writeFile(
    join(bin, 'systemctl'),
    '#!/bin/bash\n[[ $1 == --user && $2 == is-active ]]\n'
  );
  run('');
  assert.equal(await readFile(token, 'utf8'), secret + '\n');
  assert.equal(await readFile(target, 'utf8'), original);
  assert.deepEqual(await readdir(client, { recursive: true }), before);
});
