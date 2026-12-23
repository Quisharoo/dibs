import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile
} from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { format } from 'node:util';
import { workQueueOnly } from '../scripts/docs-gen.js';
import { approvePage } from './approval-page.js';
import {
  NO_CONVENTIONS,
  PRIVATE_CA_NOTE,
  clientRelease,
  enrollment
} from './enroll.js';
import { LOOPBACK, createGatewayApp, createGatewayServer } from './http.js';
import { stampRelease } from './installer-fixture.js';
import { projectLabelRule, refusal } from './policy.js';

test('one-time enrollment separates public requests from owner consent', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'enroll-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { assets, setupSource, hub, checksum } = await stampRelease(directory);
  /** @type {typeof import('./enroll.js')} */
  const candidate = await import(join(hub, 'enroll.js'));
  const file = join(directory, 'cli.json');
  await writeFile(file, '{}');
  const privateApp = createGatewayApp();
  privateApp.locals.coreVersion = '1.4.0';
  let time = 0;
  const host = 'hub.example.test';
  const owner = 'operator@example.test';
  const origin = 'https://' + host + ':10000';
  const app = candidate.enrollment(
    privateApp,
    directory,
    'workspace',
    { host, owner },
    () => time
  );
  /** @param {typeof privateApp} listener */
  async function start(listener) {
    const server = createGatewayServer(listener).listen(0, LOOPBACK);
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
    await once(server, 'listening');
    const addr = server.address();
    assert(addr && typeof addr === 'object');
    return 'http://' + LOOPBACK + ':' + addr.port;
  }
  const gateway = await start(app);
  const tcp = await start(privateApp);
  const admin = 'http://localhost';
  const socketPath = join(directory, 'serve.sock');
  const unix = await candidate.listenPrivate(privateApp, directory);
  await once(unix, 'listening');
  t.after(() => {
    unix.close();
    unix.closeAllConnections();
  });
  const script = await (await fetch(gateway + '/install')).text();
  assert.match(script, /host=hub\.example\.test/);
  assert.match(script, /self-check/);
  assert.equal(spawnSync('bash', ['-n'], { input: script }).status, 0);
  const portable = await (await fetch(gateway + '/install/v2')).text();
  assert.ok(!portable.includes(host));
  assert.equal(createHash('sha256').update(portable).digest('hex'), checksum);
  const hook = spawnSync(process.execPath, [setupSource, 'print-cloud-hook'], {
    encoding: 'utf8'
  });
  assert.equal(hook.status, 0, hook.stderr);
  const setupHash = createHash('sha256')
    .update(await readFile(setupSource))
    .digest('hex');
  const manifest = setupHash + '  beads-agent-setup.js';
  assert.ok(portable.includes(manifest) && hook.stdout.includes(manifest));
  const canonical = portable.replace(setupHash, '0'.repeat(64));
  assert.ok(
    hook.stdout.includes(
      `digest = "${createHash('sha256').update(canonical).digest('hex')}"`
    )
  );
  assert.match(portable, /tar --no-same-owner -xzf/);
  const missing = spawnSync(
    '/bin/bash',
    ['-c', portable, 'install', '--dry-run'],
    {
      env: { HOME: directory, PATH: directory, BEADS_HUB_HOST: host },
      encoding: 'utf8'
    }
  );
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /Missing: curl python3 node tar sha256sum/);
  assert.match(missing.stderr, /export PATH/);
  const dry = spawnSync('bash', ['-c', portable, 'install', '--dry-run'], {
    env: { ...process.env, HOME: directory, BEADS_HUB_HOST: host },
    encoding: 'utf8'
  });
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /bd-hub/);
  await assert.rejects(
    readFile(join(directory, '.config/beads-hub/enrolling.token')),
    { code: 'ENOENT' }
  );
  // Execute the served installer twice without network or a real credential.
  const bin = join(directory, '.local/bin');
  await mkdir(bin, { recursive: true });
  await writeFile(
    join(bin, 'bd-hub'),
    `#!/bin/bash
case $1 in
  --version) echo "bd version 1.4.2" ;;
  metrics) if [[ $2 == off ]]; then touch "$HOME/off"; else [[ -e $HOME/off ]] && echo 'Anonymous usage metrics: OFF'; fi ;;
  connect) [[ -n $HTTPS_PROXY && $HTTPS_PROXY == "$BEADS_HUB_PROXY" && -z \${NO_PROXY:-} ]] || exit 10; [[ -z \${TEST_PROXY:-} || $HTTPS_PROXY == "$TEST_PROXY" ]] || exit 11; mkdir -p "$BEADS_DIR"; touch "$BEADS_DIR/http_target.json"; printf '%s %s\\n' "$2" "$BEADS_DIR" >> "$HOME/connects" ;;
  ready) printf '%s\\n' "$BEADS_DIR" >> "$HOME/ready-dirs"; exit 10 ;;
  help|--help) echo native-help ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o700 }
  );
  await writeFile(
    join(bin, 'curl'),
    `#!/bin/bash
set -eu
[[ $https_proxy == "$BEADS_HUB_PROXY" && -z \${no_proxy:-} ]]
if [[ $* == *"https://hub.example.test/install/v2" ]]; then
  [[ ! \${BEADS_CLOUD_TOKEN+x} ]]
  echo fetch >> "$HOME/downloads"
  while [[ ! -e $HOME/release && $SECONDS -lt 10 ]]; do /bin/sleep 0.05; done
  [[ -e $HOME/release ]]
  cat "$HOME/portable"
  exit
fi
if [[ \${@: -1} == "https://hub.example.test/install" ]]; then
  [[ -z \${FAIL_INSTALL:-} ]] || exit 22
  if [[ -f $HOME/upgrade ]]; then cat "$HOME/upgrade"; exit; fi
  echo 'echo "reinstall $*" >> "$HOME/reinstalls"'
  exit
fi
if [[ $* == *"https://hub.example.test/enroll"* ]]; then
  if [[ -n \${TEST_SESSION:-} ]]; then
    [[ $* == *"X-Beads-Kind: session"* ]]
    [[ $* =~ X-Beads-Client:.([^[:space:]]+) ]]
    echo "\${BASH_REMATCH[1]}" > "$HOME/session-name"
  fi
  touch "$HOME/requested"
  [[ ! -e $HOME/approved ]]
  touch "$HOME/approved"
  while [[ $1 != -o ]]; do shift; done
  echo https://hub.example.test:10000/approve/0123456789abcdef0123456789abcdef > "$2"
  echo 200
  exit
fi
read -r header
[[ $header =~ ^Authorization:.Bearer.[a-f0-9]{64}$ ]]
if [[ -n \${EXPECTED_KEY:-} ]]; then
  [[ $header == "Authorization: Bearer $EXPECTED_KEY" && ! \${BEADS_CLOUD_TOKEN+x} ]]
fi
if [[ $* == *"/identity?"* ]]; then echo "\${@: -1}" >> "$HOME/probes"; fi
# Only version 4 identity pins the installer, as on the hub.
pin=
if [[ $* == *"/identity?versions=4&"* && -n \${TEST_INSTALLER:-} ]]; then pin="installer=$TEST_INSTALLER "; fi
# Only a client that asks is told the owner page, as on the hub.
owner=
if [[ $* == *"/identity?"*"owner=1"* && -n \${TEST_OWNER:-} ]]; then owner="owner=$TEST_OWNER "; fi
if [[ $* == *"/conventions"* ]]; then
  printf 'This hub publishes no conventions.\\n404'
  exit
fi
if [[ $* == *"/v0/beads/ready?limit=1"* ]]; then
  [[ $* == *"--max-time 3"* && $* == *"BD-Project-ID: workspace"* && $* == *"exclude_type=epic"* ]]
  if [[ -n \${DENY_READY:-} ]]; then echo '{}'; exit; fi
  echo '{"items":[{"id":"hub-1","priority":2,"issue_type":"bug","title":"Example"}]}'
  exit
fi
out=/dev/stdout
while (( $# )); do
  if [[ $1 == -o ]]; then out=$2; fi
  shift
done
if [[ \${out##*/} == beads-* ]]; then
  cp "$ASSETS/\${out##*/}" "$out"
  if [[ -e $HOME/tamper ]]; then echo changed >> "$out"; fi
  exit 0
fi
if [[ $out == */identity ]]; then
  if [[ -e $HOME/approved || -n \${EXPECTED_KEY:-} ]]; then echo 200; else echo 401; fi
fi
if [[ -f $HOME/session-name ]]; then TEST_NAME=$(cat "$HOME/session-name"); fi
echo "\${TEST_NAME:-test-client} workspace context ready.list issues.update \${TEST_SPACES:-}\${owner}core=\${TEST_CORE:-1.4.0} \${pin}client=\${TEST_RELEASE:-}" > "$out"
`,
    { mode: 0o700 }
  );
  await writeFile(join(bin, 'sleep'), '#!/bin/bash\nexit 0\n', {
    mode: 0o700
  });
  const env = {
    ASSETS: assets,
    HOME: directory,
    // A host with Dibs installed has its own dibs on PATH, which the installer
    // rightly refuses to replace. Keep the host's tools but not its dibs.
    PATH: [
      bin,
      ...(process.env.PATH ?? '')
        .split(':')
        .filter((dir) => dir && !existsSync(join(dir, 'dibs')))
    ].join(':'),
    // IPv6, so the saved default must round-trip shell quoting (hub-18hr0).
    BEADS_HUB_PROXY: 'http://[::1]:8080',
    TEST_PROXY: 'http://[::1]:8080',
    HTTPS_PROXY: 'http://default.test',
    no_proxy: '*',
    NO_PROXY: '*',
    BEADS_CLIENT_NAME: 'workstation',
    // Background update checks are exercised explicitly below.
    BEADS_HUB_NO_AUTO_UPDATE: '1',
    TEST_RELEASE: await clientRelease(),
    // The fake /install stub's digest, as an authenticated hub pins it.
    TEST_INSTALLER: createHash('sha256')
      .update('echo "reinstall $*" >> "$HOME/reinstalls"\n')
      .digest('hex')
  };
  const key = randomBytes(32).toString('hex');
  const cloud = (value = key, expected = '', name = 'cloud-default') =>
    spawnSync('bash', ['-c', script, 'install', '--no-wait'], {
      encoding: 'utf8',
      env: {
        ...env,
        BEADS_CLOUD_TOKEN: value,
        EXPECTED_KEY: expected,
        TEST_NAME: name
      }
    });
  const saved = join(
    directory,
    '.config/beads-hub/cloud-default.gateway.token'
  );
  for (const result of [
    cloud(''),
    cloud('invalid'),
    cloud(),
    cloud(key, key, 'pro')
  ]) {
    assert.equal(result.status, 1);
    assert.match(result.stderr, /BEADS_CLOUD_TOKEN/);
    assert.ok(!(result.stdout + result.stderr).includes(key));
  }
  await assert.rejects(readFile(saved), { code: 'ENOENT' });
  // Generate the hooks just as
  // an installed client would, in a checkout separate from the client home.
  const checkout = join(directory, 'checkout');
  await mkdir(checkout);
  assert.equal(
    spawnSync('git', ['init', '-q', '--template='], { cwd: checkout }).status,
    0
  );
  const setup = join(bin, 'beads-agent-setup.mjs');
  await copyFile(setupSource, setup);
  const generated = spawnSync(process.execPath, [setup, 'setup'], {
    cwd: checkout,
    env,
    encoding: 'utf8'
  });
  assert.equal(generated.status, 0, generated.stderr);
  await writeFile(join(directory, 'portable'), portable);
  const startHook = (/** @type {string} */ file, token = key) => {
    const settings = JSON.parse(readFileSync(join(checkout, file), 'utf8'));
    const { command } = settings.hooks.SessionStart[0].hooks[0];
    const run = spawnSync('/bin/sh', ['-c', command], {
      encoding: 'utf8',
      cwd: checkout,
      timeout: 5000,
      env: {
        ...env,
        BEADS_HUB_HOST: host,
        BEADS_CLOUD_TOKEN: token,
        EXPECTED_KEY: key,
        TEST_NAME: 'cloud-default'
      }
    });
    assert.equal(run.status, 0);
    assert.equal(run.stderr, '');
    if (token === 'invalid')
      assert.match(run.stdout, /^Dibs skipped\. [^\n]+\n$/);
    else assert.equal(run.stdout, '');
  };
  const claude = '.claude/settings.json';
  const codex = '.codex/hooks.json';
  startHook(claude, '');
  startHook(codex, 'invalid');
  await assert.rejects(readFile(join(directory, 'downloads')), {
    code: 'ENOENT'
  });
  startHook(claude);
  startHook(codex);
  await writeFile(join(directory, 'release'), '');
  const wrapper = join(bin, 'bdh');
  for (let i = 0; i < 100 && !existsSync(join(bin, 'dibs')); i++)
    await delay(50);
  assert.ok(existsSync(wrapper));
  assert.ok((await readFile(saved, 'utf8')).trim() === key);
  startHook(codex);
  startHook(claude, key);
  assert.deepEqual(await readFile(join(bin, 'dibs')), await readFile(wrapper));
  await rm(join(bin, 'dibs'));
  await writeFile(join(bin, 'dibs'), 'other client');
  assert.match(cloud(key, key).stderr, /Another dibs command/);
  assert.equal(await readFile(join(bin, 'dibs'), 'utf8'), 'other client');
  await rm(join(bin, 'dibs'));
  assert.equal(cloud(key, key).status, 0);
  assert.ok(existsSync(join(bin, 'dibs')));
  assert.equal(await readFile(join(directory, 'downloads'), 'utf8'), 'fetch\n');
  await writeFile(join(directory, 'tamper'), '');
  assert.match(cloud(key, key).stderr, /checksum mismatch/);
  await rm(join(directory, 'tamper'));
  for (let i = 0; i < 2; i++) {
    const run = cloud(key, key);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /connected=true identity=cloud-default/);
    assert.ok(!(run.stdout + run.stderr).includes(key));
  }
  assert.match(cloud().stderr, /refused/);
  assert.match(cloud(randomBytes(32).toString('hex')).stderr, /conflicts/);
  assert.equal((await readFile(saved, 'utf8')).trim(), key);
  await assert.rejects(readFile(join(directory, 'requested')), {
    code: 'ENOENT'
  });
  await rm(saved);
  // A fresh disposable agent discovers the owner's private directory, waits
  // for approval, then finishes on its own using the pinned installer.
  const agentHome = join(directory, 'disposable');
  await mkdir(join(agentHome, '.local/bin'), { recursive: true });
  await copyFile(join(bin, 'bd-hub'), join(agentHome, '.local/bin/bd-hub'));
  await writeFile(join(agentHome, 'portable'), portable);
  await writeFile(join(agentHome, 'release'), '');
  await writeFile(join(bin, 'tailscale'), '#!/bin/sh\nexit 1\n', {
    mode: 0o700
  });
  await writeFile(
    join(bin, 'gh'),
    `#!/bin/bash
case "\${@: -1}" in
  user) echo '{"login":"example","id":123}' ;;
  repos/example/dibs-home) echo '{"full_name":"example/dibs-home","private":true,"fork":false,"owner":{"id":123},"homepage":"https://hub.example.test/join"}' ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o700 }
  );
  const agent = spawnSync(
    'python3',
    ['-I', join(checkout, '.claude/hooks/beads-cloud.py'), '--pair-session'],
    {
      env: { ...env, HOME: agentHome, TEST_SESSION: 'yes' },
      timeout: 15000,
      encoding: 'utf8'
    }
  );
  assert.equal(agent.status, 0, agent.stderr);
  assert.match(
    agent.stdout,
    /status=pending machine=session-([a-f0-9]{12}) approval_url=https:\/\/hub\.example\.test:10000\/approve\/[a-f0-9]{32} match_code=\1/
  );
  assert.match(agent.stdout, /connected=true/);
  assert.ok(existsSync(join(agentHome, '.local/bin/bdh')));
  // Run as the join guide runs it, the installer keeps itself and names the
  // one command that finishes pairing once the owner approves.
  const finish = join(directory, '.config/beads-hub/finish-pairing');
  const pending = spawnSync('bash', ['-c', script, 'install', '--no-wait'], {
    encoding: 'utf8',
    env
  });
  assert.equal(pending.status, 75, pending.stderr);
  assert.match(
    pending.stdout,
    /^status=pending machine=workstation approval_url=\S+ match_code=[a-f0-9]{12}\n$/
  );
  assert.ok(
    pending.stderr.includes(
      `After the owner approves, finish with: bash ${finish} install --no-wait\n`
    ),
    pending.stderr
  );
  for (let i = 0; i < 2; i++) {
    const run = spawnSync(
      'bash',
      i ? ['-c', script] : [finish, 'install', '--no-wait'],
      { encoding: 'utf8', env }
    );
    assert.ok(!existsSync(finish), 'pairing finished, so the copy is gone');
    assert.equal(run.status, 0, run.stderr);
    assert.match(
      run.stdout,
      /connected=true identity=test-client project=workspace read=ok write=ok delete=no sweep=no metrics=off/
    );
    assert.doesNotMatch(run.stdout, /pending/);
  }
  const rc = join(directory, '.bashrc');
  await assert.rejects(readFile(rc), { code: 'ENOENT' });
  const dryPath = spawnSync(
    'bash',
    ['-c', script, 'install', '--setup-path', '--dry-run'],
    {
      env: { ...env, SHELL: '/bin/bash' },
      encoding: 'utf8'
    }
  );
  assert.equal(dryPath.status, 0, dryPath.stderr);
  await assert.rejects(readFile(rc), { code: 'ENOENT' });
  const setupPath = () =>
    spawnSync('bash', ['-c', script, 'install', '--no-wait', '--setup-path'], {
      env: { ...env, SHELL: '/bin/bash' },
      encoding: 'utf8'
    });
  const first = setupPath();
  assert.equal(first.status, 0, first.stderr);
  const installed = await readFile(rc, 'utf8');
  assert.match(installed, /# beads-hub PATH/);
  const fresh = spawnSync('/bin/bash', ['-ic', 'command -v bdh'], {
    env: { HOME: directory, PATH: '/usr/bin:/bin' },
    encoding: 'utf8'
  });
  assert.equal(fresh.stdout.trim(), join(bin, 'bdh'));
  const repeat = setupPath();
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.equal(await readFile(rc, 'utf8'), installed);
  const existing = 'export PATH="${HOME}/.local/bin:$PATH"';
  await writeFile(rc, existing);
  const configured = setupPath();
  assert.equal(configured.status, 0, configured.stderr);
  assert.equal(await readFile(rc, 'utf8'), existing);
  const comment = '# .local/bin';
  await writeFile(rc, comment);
  await chmod(rc, 0o444);
  const locked = setupPath();
  assert.equal(locked.status, 1, locked.stderr);
  assert.match(locked.stderr, /\.bashrc.*export PATH/);
  assert.equal(await readFile(rc, 'utf8'), comment);
  await chmod(rc, 0o600);
  const unattended = spawnSync('bash', ['-c', script, 'install', '--no-wait'], {
    env: { ...env, SHELL: '/bin/bash' },
    encoding: 'utf8'
  });
  assert.equal(unattended.status, 0, unattended.stderr);
  assert.match(unattended.stderr, /--setup-path.*export PATH/);
  assert.equal(await readFile(rc, 'utf8'), comment);
  // A saved credential must not reach a hub that did not issue it.
  const elsewhere = () =>
    spawnSync('bash', ['-c', portable, 'install', '--no-wait'], {
      encoding: 'utf8',
      env: { ...env, BEADS_HUB_HOST: 'other.example.test' }
    });
  const issuer = join(directory, '.config/beads-hub/issuer');
  assert.equal(await readFile(issuer, 'utf8'), host + '\n');
  for (const record of ['pin', 'legacy', 'none']) {
    if (record === 'legacy') {
      await rm(issuer);
      await writeFile(
        join(
          directory,
          '.local/share/beads-hub/client/.beads/http_target.json'
        ),
        JSON.stringify({ url: 'https://' + host })
      );
    }
    if (record === 'none') {
      await rm(
        join(directory, '.local/share/beads-hub/client/.beads/http_target.json')
      );
      await rm(issuer, { force: true });
    }
    const run = elsewhere();
    assert.equal(run.status, 1, record);
    assert.match(run.stderr, /Nothing was sent to other\.example\.test/);
  }
  await writeFile(issuer, host + '\n');
  const compact = spawnSync(join(bin, 'bdh'), ['ready'], {
    env,
    encoding: 'utf8'
  });
  assert.equal(compact.status, 0, compact.stderr);
  assert.match(compact.stdout, /hub-1 .*Example/);
  const native = spawnSync(join(bin, 'bdh'), ['ready', '--claim'], {
    env,
    encoding: 'utf8'
  });
  assert.equal(native.status, 10, native.stderr);
  const listed = spawnSync(join(bin, 'bdh'), ['health'], {
    env: { ...env, TEST_SPACES: 'space=house:yes space=garden:no ' },
    encoding: 'utf8'
  });
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(
    listed.stdout,
    /^spaces=house:yes,garden:no .*dibs --space NAME COMMAND.*hub\/grant-space\.sh test-client NAME/m
  );
  assert.match(listed.stdout, /connected=true .* write=ok /);
  const unlisted = spawnSync(join(bin, 'bdh'), ['health'], {
    env,
    encoding: 'utf8'
  });
  assert.match(
    unlisted.stdout,
    /^spaces=none This hub endpoint .* lists no spaces/m
  );
  // The owner page is one command away (hub-39zd9.9). The hub names the
  // address; the client prints it and hands it to the desktop's opener.
  assert.doesNotMatch(unlisted.stdout, /owner_page=/);
  for (const opener of ['open', 'xdg-open'])
    await writeFile(
      join(bin, opener),
      '#!/bin/bash\nprintf \'%s\\n\' "$*" >> "$HOME/opened"\n',
      { mode: 0o700 }
    );
  const opened = async () =>
    (await readFile(join(directory, 'opened'), 'utf8').catch(() => ''))
      .split('\n')
      .filter(Boolean);
  for (const config of [
    { host, owner },
    { host, approval: 'owner-key', owner_key_sha256: 'a'.repeat(64) }
  ]) {
    const page = candidate.ownerPage(config);
    assert.equal(page, 'https://hub.example.test:10000/admin');
    const desktop = { ...env, TEST_OWNER: page, DISPLAY: ':0' };
    await rm(join(directory, 'opened'), { force: true });
    const shown = spawnSync(join(bin, 'bdh'), ['open'], {
      env: desktop,
      encoding: 'utf8'
    });
    assert.equal(shown.status, 0, shown.stderr);
    assert.equal(shown.stdout, page + '\n');
    assert.deepEqual(await opened(), [page]);
    // Over SSH there is no browser to open: the address alone must do.
    const remote = spawnSync(join(bin, 'bdh'), ['open'], {
      env: { ...desktop, SSH_CONNECTION: 'client 1 server 22' },
      encoding: 'utf8'
    });
    assert.equal(remote.stdout, page + '\n');
    assert.deepEqual(await opened(), [page]);
    const checked = spawnSync(join(bin, 'bdh'), ['health', '--verbose'], {
      env: desktop,
      encoding: 'utf8'
    });
    assert.equal(checked.status, 0, checked.stderr);
    assert.match(checked.stdout, new RegExp('^owner_page=' + page + '$', 'm'));
    assert.match(checked.stdout, /^scope=context ready\.list issues\.update$/m);
    assert.deepEqual(await opened(), [page], 'dibs health opened a browser');
  }
  // A hub with no owner page to name says so instead of guessing an address.
  const none = spawnSync(join(bin, 'bdh'), ['open'], { env, encoding: 'utf8' });
  assert.equal(none.status, 1);
  assert.equal(none.stdout, '');
  assert.match(none.stderr, /This hub names no owner page/);
  const spaced = spawnSync(join(bin, 'bdh'), ['--space', 'house', 'open'], {
    env,
    encoding: 'utf8'
  });
  assert.equal(spaced.status, 2);
  // dibs --space runs the native client in a workspace of its own, connected
  // once to the space's route on the hub (hub-25ctn).
  const inSpace = () =>
    spawnSync(join(bin, 'bdh'), ['--space', 'house', 'ready'], {
      env,
      encoding: 'utf8'
    });
  assert.equal(inSpace().status, 10);
  assert.equal(inSpace().status, 10);
  const connects = (await readFile(join(directory, 'connects'), 'utf8'))
    .split('\n')
    .filter((line) => line.includes('/house '));
  assert.equal(connects.length, 1, 'A space connects once');
  assert.match(
    connects[0],
    /^https:\/\/[^ ]+\/house .*\/spaces\/house\/\.beads$/
  );
  assert.match(
    await readFile(join(directory, 'ready-dirs'), 'utf8'),
    /\/spaces\/house\/\.beads\n$/
  );
  // The install's hub proxy is saved, so a shell without it still reaches
  // the hub through it (hub-18hr0).
  assert.match(
    await readFile(join(bin, 'bdh'), 'utf8'),
    /^if \[\[ -z \$\{BEADS_HUB_PROXY:-\} \]\]; then BEADS_HUB_PROXY=/m
  );
  const unproxied = Object.fromEntries(
    Object.entries(env).filter(([name]) => name !== 'BEADS_HUB_PROXY')
  );
  const proxied = spawnSync(join(bin, 'bdh'), ['--space', 'shop', 'ready'], {
    env: unproxied,
    encoding: 'utf8'
  });
  assert.equal(proxied.status, 10, proxied.stderr);
  // Help names the wrapper's --space before the native help (hub-oover).
  for (const flag of ['help', '--help']) {
    const help = spawnSync(join(bin, 'dibs'), [flag], {
      env,
      encoding: 'utf8'
    });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /^dibs --space NAME COMMAND .*\n\nnative-help$/m);
  }
  // Every work-queue command is refused in a space, read from the wrapper's
  // one list of them.
  for (const args of [
    ...(await workQueueOnly(fileURLToPath(new URL('..', import.meta.url)))).map(
      (command) => ['--space', 'house', command]
    ),
    ['--space', 'House', 'ready'],
    ['--space', 'house']
  ]) {
    const refused = spawnSync(join(bin, 'bdh'), args, {
      env,
      encoding: 'utf8'
    });
    assert.equal(refused.status, 2, args.join(' '));
    assert.match(refused.stderr, /without --space|Usage: dibs --space/);
  }
  const quick = spawnSync(join(bin, 'bdh'), ['ready', '--limit', '1'], {
    env,
    encoding: 'utf8'
  });
  assert.equal(quick.status, 0, quick.stderr);
  assert.match(quick.stdout, /hub-1 .*Example/);
  const denied = spawnSync(join(bin, 'bdh'), ['health'], {
    env: { ...env, DENY_READY: '1' },
    encoding: 'utf8'
  });
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /connected=false/);
  const mismatch = spawnSync(join(bin, 'bdh'), ['health'], {
    encoding: 'utf8',
    env: { ...env, TEST_CORE: '9.9.9' }
  });
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /version=mismatch/);
  const timed = spawnSync(join(bin, 'bdh'), ['health'], {
    env,
    encoding: 'utf8'
  });
  assert.equal(timed.status, 0, timed.stderr);
  assert.match(timed.stdout, / wrapper=current$/m);
  assert.match(
    timed.stderr,
    /^timing identity=\d+\.\d\ds local=\d+\.\d\ds ready=\d+\.\d\ds$/m
  );
  const conventions = spawnSync(join(bin, 'bdh'), ['conventions'], {
    env,
    encoding: 'utf8'
  });
  assert.equal(conventions.status, 1);
  assert.equal(conventions.stderr, 'This hub publishes no conventions.\n');
  const stale = spawnSync(join(bin, 'bdh'), ['health'], {
    env: { ...env, TEST_RELEASE: 'newer' },
    encoding: 'utf8'
  });
  assert.equal(stale.status, 0, stale.stderr);
  assert.match(stale.stdout, / wrapper=stale$/m);
  assert.match(
    stale.stderr,
    /wrapper=stale .*curl -qfsS --retry 5 --retry-delay 2 --retry-connrefused https:\/\/hub\.example\.test\/install\)/
  );
  // A hub restart (every deploy) must read as slow, not down (hub-segw.9).
  assert.match(
    await readFile(join(bin, 'bdh'), 'utf8'),
    /hub_curl -fsS --connect-timeout 2 --max-time 3 --retry 3 --retry-delay 1 --retry-connrefused -H @-/
  );
  // Health reports this machine's client so the hub can list machines behind.
  const release = await clientRelease();
  assert.match(
    await readFile(join(directory, 'probes'), 'utf8'),
    new RegExp(`identity\\?versions=3&owner=1&client=${release}$`, 'm')
  );
  // Session-start self-update (hub-jsx3.15): match the hub in either direction.
  const reinstalls = join(directory, 'reinstalls');
  const stamp = join(
    directory,
    '.local/share/beads-hub/client/self-update.stamp'
  );
  const update = (/** @type {Record<string,string>} */ extra, due = true) =>
    spawnSync(join(bin, 'bdh'), ['self-update', ...(due ? ['--if-due'] : [])], {
      env: { ...env, BEADS_HUB_NO_AUTO_UPDATE: '', ...extra },
      encoding: 'utf8'
    });
  const reinstalled = async () =>
    (await readFile(reinstalls, 'utf8').catch(() => ''))
      .trim()
      .split('\n')
      .filter(Boolean).length;
  assert.equal(update({}).status, 0);
  assert.equal(await reinstalled(), 0, 'a current client reinstalled');
  assert.equal(update({ TEST_RELEASE: 'newer' }).status, 0);
  assert.equal(await reinstalled(), 0, 'a check within the hour was repeated');
  for (const [hub, expected] of [
    ['newer', 1],
    ['older', 2]
  ]) {
    await rm(stamp);
    const run = update({ TEST_RELEASE: String(hub) });
    assert.equal(run.status, 0, run.stderr);
    assert.match(
      run.stdout,
      new RegExp(`updating client ${release} -> ${hub}`)
    );
    assert.equal(await reinstalled(), expected, `hub release ${hub}`);
  }
  assert.equal(
    (await readFile(reinstalls, 'utf8')).split('\n')[0],
    'reinstall --no-wait'
  );
  assert.match(
    await readFile(join(directory, 'probes'), 'utf8'),
    new RegExp(`identity\\?versions=4&client=${release}$`, 'm')
  );
  // Self-update runs only the installer the authenticated hub pins
  // (hub-8j7jw): a mismatched download or a hub naming no digest is refused
  // and nothing runs.
  for (const { pin, reason } of [
    {
      pin: 'f'.repeat(64),
      reason:
        /has digest [a-f0-9]{64}, but the hub pins f{64}\. Nothing was run/
    },
    { pin: '', reason: /names no installer digest/ }
  ]) {
    await rm(stamp);
    const refused = update({ TEST_RELEASE: 'newer', TEST_INSTALLER: pin });
    assert.equal(refused.status, 1, pin);
    assert.match(refused.stderr, reason);
    assert.equal(await reinstalled(), 2, 'a refused installer ran');
  }
  assert.deepEqual(
    (await readdir(join(directory, '.local/share/beads-hub/client'))).filter(
      (name) => name.startsWith('installer.')
    ),
    [],
    'a refused download was left behind'
  );
  await rm(stamp);
  const failed = update({ TEST_RELEASE: 'newer', FAIL_INSTALL: '1' });
  assert.equal(failed.status, 0);
  assert.match(
    failed.stderr,
    /could not download https:\/\/hub\.example\.test\/install through BEADS_HUB_PROXY=http:\/\/\[::1\]:8080\./
  );
  // A proxy's credentials never reach stderr, which background updates log.
  await rm(stamp);
  const secret = update({
    TEST_RELEASE: 'newer',
    FAIL_INSTALL: '1',
    BEADS_HUB_PROXY: 'http://user:hunter2@hub-proxy.test:8080'
  });
  assert.match(
    secret.stderr,
    /BEADS_HUB_PROXY=http:\/\/<credentials>@hub-proxy\.test:8080/
  );
  assert.doesNotMatch(secret.stdout + secret.stderr, /hunter2/);
  assert.equal(
    update({ TEST_RELEASE: 'newer', BEADS_HUB_NO_AUTO_UPDATE: '1' }, false)
      .status,
    0
  );
  assert.equal(
    await reinstalled(),
    2,
    'a failed or opted-out update reinstalled'
  );
  // Any ordinary command starts the check, for agents without session hooks.
  await rm(stamp);
  const ordinary = spawnSync(join(bin, 'bdh'), ['conventions'], {
    env: { ...env, BEADS_HUB_NO_AUTO_UPDATE: '', TEST_RELEASE: 'newer' },
    encoding: 'utf8'
  });
  assert.equal(ordinary.stderr, 'This hub publishes no conventions.\n');
  for (let i = 0; i < 100 && (await reinstalled()) < 3; i++) await delay(50);
  assert.equal(await reinstalled(), 3, 'an ordinary command did not update');
  // Simulate an existing bdh-only machine downloading the real installer.
  await rm(join(bin, 'dibs'));
  await writeFile(join(directory, 'upgrade'), script);
  const upgrade = update(
    {
      TEST_RELEASE: 'newer',
      TEST_INSTALLER: createHash('sha256').update(script).digest('hex')
    },
    false
  );
  assert.equal(upgrade.status, 0, upgrade.stderr);
  assert.ok(existsSync(join(bin, 'dibs')));
  const localConfig = join(directory, '.config/beads-hub');
  await writeFile(join(localConfig, 'core-tokens'), '');
  await writeFile(join(localConfig, 'cli.json'), '{}');
  // The hub side of disconnect-machine.sh locks cli.json with flock, which
  // Linux hubs have and macOS lacks (hub-77xlf). Nothing else holds the lock
  // here, so on a host without flock a stand-in that grants it is enough.
  let disconnectEnv = env;
  if (spawnSync('flock', ['--version']).status !== 0) {
    const tools = join(directory, 'no-flock');
    await mkdir(tools);
    await writeFile(join(tools, 'flock'), '#!/bin/bash\nexit 0\n', {
      mode: 0o700
    });
    disconnectEnv = { ...env, PATH: tools + ':' + env.PATH };
  }
  for (const machine of ['other', 'test-client']) {
    const disconnected = spawnSync(
      'bash',
      [
        new URL('../scripts/disconnect-machine.sh', import.meta.url).pathname,
        machine
      ],
      { env: disconnectEnv, encoding: 'utf8' }
    );
    assert.equal(disconnected.status, 0, disconnected.stderr);
    for (const entry of ['bdh', 'dibs'])
      assert.equal(existsSync(join(bin, entry)), machine === 'other');
  }
  const token = randomBytes(32).toString('hex');
  const digest = createHash('sha256').update(token).digest('hex');
  const headers = { Authorization: 'Bearer ' + token };
  const identity = () => fetch(gateway + '/identity', { headers });
  assert.equal((await identity()).status, 401);
  assert.equal(
    (await fetch(gateway + '/tools/issues.list', { method: 'POST' })).status,
    404
  );
  assert.equal(
    (await fetch(gateway + '/client/beads-attribution.py')).status,
    401
  );
  assert.equal(
    (await fetch(gateway + '/enroll', { method: 'POST', body: 'bad' })).status,
    400
  );
  async function enroll() {
    const link = await (
      await fetch(gateway + '/enroll', { method: 'POST', body: digest })
    ).text();
    assert.equal(new URL(link).origin, origin);
    return new URL(link).pathname;
  }
  const status = () =>
    fetch(gateway + '/enroll/status', { method: 'POST', body: digest });
  let path = await enroll();
  assert.equal((await status()).status, 202);
  assert.equal(await enroll(), path);
  assert.equal(
    (
      await fetch(gateway + '/enroll', {
        method: 'POST',
        headers: { 'X-Beads-Client': '<evil>' },
        body: digest
      })
    ).status,
    400
  );
  /** @param {string} url */
  function approve(
    url,
    login = owner,
    from = origin,
    method = 'POST',
    authority = host + ':10000'
  ) {
    return new Promise((resolve, reject) => {
      request(
        url + path,
        {
          socketPath: url === admin ? socketPath : undefined,
          method,
          headers: {
            Host: 'localhost',
            'X-Forwarded-Host': authority,
            Origin: from,
            'Tailscale-User-Login': login
          }
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        }
      )
        .on('error', reject)
        .end(method === 'POST' ? 'work=context&work=issues.update' : undefined);
    });
  }
  assert.equal(await approve(gateway), 404);
  assert.equal(await approve(tcp), 403);
  assert.equal(
    await approve(admin, owner, origin, 'GET', 'other.example.test:10000'),
    403
  );
  assert.equal(await approve(admin, 'other'), 403);
  assert.equal(await approve(admin, owner, 'https://other.example.test'), 403);
  assert.equal(await approve(admin, owner, origin, 'GET'), 200);
  assert.equal(await approve(admin, owner, 'null'), 403);
  const page = await new Promise((resolve, reject) => {
    request(
      admin + path,
      {
        socketPath,
        headers: {
          Host: 'localhost',
          'X-Forwarded-Host': host + ':10000',
          'Tailscale-User-Login': owner
        }
      },
      (res) => {
        let html = '';
        res.on('data', (chunk) => {
          html += chunk;
        });
        res.on('end', () => {
          assert.match(
            html,
            /from 127\.0\.0\.1 · <time datetime="1970-01-01T00:00:00\.000Z">1 Jan 1970, 00:00 UTC<\/time>/
          );
          resolve(res.headers['referrer-policy']);
        });
      }
    )
      .on('error', reject)
      .end();
  });
  // no-referrer makes browsers post `Origin: null`, which the check refuses.
  assert.equal(page, 'same-origin');
  assert.equal((await identity()).status, 401);
  time = 600000;
  assert.equal((await status()).status, 410);
  assert.equal(await approve(admin), 410);
  if (spawnSync('flock', ['--version']).status !== 0) return;
  path = new URL(
    await (
      await fetch(gateway + '/enroll', {
        method: 'POST',
        headers: { 'X-Beads-Client': 'workstation.local' },
        body: digest
      })
    ).text()
  ).pathname;
  assert.equal(await approve(admin), 200);
  assert.equal(await approve(admin), 410);
  const info = await (await identity()).text();
  assert.match(info, /^workstation\.local workspace context /);
  // Version 4 pins the exact bytes /install serves; older versions are as before.
  const pinned = await (
    await fetch(gateway + '/identity?versions=4&client=x', { headers })
  ).text();
  assert.match(
    pinned,
    new RegExp(
      ` core=1\\.4\\.0 installer=${createHash('sha256').update(script).digest('hex')} client=[a-f0-9]{64}$`
    )
  );
  assert.doesNotMatch(
    await (
      await fetch(gateway + '/identity?versions=3&client=x', { headers })
    ).text(),
    /installer=|owner=/
  );
  // The hub tells a client that asks where its owner page is, before core=
  // so every client still reads the version fields (hub-39zd9.9).
  assert.match(
    await (
      await fetch(gateway + '/identity?versions=3&owner=1&client=x', {
        headers
      })
    ).text(),
    / owner=https:\/\/hub\.example\.test:10000\/admin core=1\.4\.0 client=[a-f0-9]{64}$/
  );
  assert.match(info, /issues.update/);
  assert.doesNotMatch(info, /delete|sweep/);
  assert.ok(!(await readFile(file, 'utf8')).includes(token));
  assert.equal(
    (await fetch(gateway + '/client/beads-attribution.py', { headers })).status,
    200
  );
  path = await enroll();
  assert.equal(await approve(admin), 409);
  assert.match(await (await status()).text(), /BEADS_CLIENT_NAME/);
  assert.equal(await (await identity()).text(), info);

  const sessionKey = randomBytes(32).toString('hex');
  const hash = createHash('sha256').update(sessionKey).digest('hex');
  const sessionIdentity = () =>
    fetch(gateway + '/identity', {
      headers: { Authorization: 'Bearer ' + sessionKey }
    });
  path = new URL(
    await (
      await fetch(gateway + '/enroll', {
        method: 'POST',
        headers: { 'X-Beads-Kind': 'session', 'X-Beads-Client': 'ignored' },
        body: hash
      })
    ).text()
  ).pathname;
  assert.equal((await sessionIdentity()).status, 401);
  assert.equal(await approve(admin, 'other'), 403);
  const started = Date.now();
  assert.equal(await approve(admin), 200);
  assert.equal(await approve(admin), 410);
  const actor = 'session-' + hash.slice(0, 12);
  assert.ok(
    (await (await sessionIdentity()).text()).startsWith(actor + ' workspace ')
  );
  const entries = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(entries[actor].sha256, undefined);
  assert.equal(entries[actor].session_sha256, hash);
  assert.ok(
    entries[actor].expires_at >= started + 86400000 &&
      entries[actor].expires_at <= Date.now() + 86400000
  );
  entries[actor].expires_at = 1;
  await writeFile(file, JSON.stringify(entries));
  assert.equal((await sessionIdentity()).status, 401);
  assert.equal((await identity()).status, 200);

  const config = join(directory, '.config/beads-hub');
  const registry = join(config, 'cli.json');
  await writeFile(join(config, 'core-tokens'), '');
  await writeFile(
    registry,
    JSON.stringify({
      'workstation.local': entries['workstation.local'],
      other: { tools: [] }
    })
  );
  const revoke = spawnSync(
    'bash',
    [
      new URL('../scripts/disconnect-machine.sh', import.meta.url).pathname,
      'workstation.local'
    ],
    { env: { ...process.env, HOME: directory }, encoding: 'utf8' }
  );
  assert.equal(revoke.status, 0, revoke.stderr);
  assert.deepEqual(JSON.parse(await readFile(registry, 'utf8')), {
    other: { tools: [] }
  });
});

/**
 * @param {import('node:test').TestContext} t
 * @param {object} [extra] - More enroll.json settings.
 */
async function queue(t, extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'queue-'));
  await writeFile(join(dir, 'cli.json'), '{"Desk":{}}');
  const app = enrollment(createGatewayApp(), dir, 'workspace', {
    host: 'hub.example.test',
    owner: 'owner',
    ...extra
  });
  // The installer listener sits behind Funnel, which sets X-Forwarded-For.
  const server = createGatewayServer(app, undefined, { fronted: true }).listen(
    0,
    LOOPBACK
  );
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await rm(dir, { recursive: true });
  });
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  const base = 'http://' + LOOPBACK + ':' + addr.port;
  const submit = (n = 0, ip = '2001:db8::1', name = 'client') =>
    fetch(base + '/enroll', {
      method: 'POST',
      headers: { 'X-Forwarded-For': ip, 'X-Beads-Client': name },
      body: String(n).padStart(64, '0')
    });
  /** @param {number} n */
  const status = (n) =>
    fetch(base + '/enroll/status', {
      method: 'POST',
      body: String(n).padStart(64, '0')
    });
  return { submit, status };
}

test('enrollment budgets group networks, preserve retries and refuse when full', async (t) => {
  const { submit, status } = await queue(t);
  for (const name of ['CLOUD-test', 'OAuth-test'])
    assert.equal((await submit(0, '2001:db8:ffff::1', name)).status, 400);
  const first = await (await submit()).text();
  for (let n = 1; n < 3; n++) assert.equal((await submit(n)).status, 200);
  assert.equal((await submit(3, '2001:db8::2')).status, 429);
  for (let n = 4; n < 10; n++)
    assert.equal(await (await submit()).text(), first);
  assert.equal((await submit()).status, 429);
  for (let n = 3; n < 256; n++)
    assert.equal((await submit(n, '2001:db8:' + n + '::1')).status, 200);
  const full = await submit(256, '2001:db8:fffe::1');
  assert.equal(
    full.status,
    429,
    'A full enrollment queue must refuse new requests, not evict waiting ones (turn failures into tests): enqueue() refuses at 256'
  );
  assert.match(await full.text(), /too many pending requests/);
  assert.equal(full.headers.get('retry-after'), '60');
  assert.equal(
    (await status(0)).status,
    202,
    'A flood of requests evicted the oldest pending approval: enqueue() must refuse at 256 instead'
  );
});

test('an IPv6 flood counts against its /48 and alerts once per network', async (t) => {
  const { submit } = await queue(t);
  /** @type {string[]} */
  const logged = [];
  const original = console.error;
  console.error = (...args) => logged.push(format(...args));
  t.after(() => {
    console.error = original;
  });
  for (let n = 0; n < 3; n++)
    assert.equal((await submit(n, `2001:db8:7:${n}::1`)).status, 200);
  for (let n = 3; n < 6; n++)
    assert.equal(
      (await submit(n, `2001:db8:7:${n}::1`)).status,
      429,
      'Each /64 of one /48 must share the per-network budget, or one IPv6 tenant fills the 256-request queue alone: enroll.js network() groups by /48'
    );
  assert.equal((await submit(6, '2001:db8:8::1')).status, 200);
  const alerts = logged.filter((line) => line.includes('enrollment_flood'));
  assert.equal(alerts.length, 1, 'Alert once per flooding network');
  assert.match(alerts[0], /limit=network network=2001:db8:7::\/48 waiting=3/);
});

test('the approval page names the source network and its other waiting requests', () => {
  const entry = {
    actor: 'desk-1',
    kind: 'machine',
    source: '2001:db8:9:0::/64',
    created: 0,
    digest: 'a'.repeat(64)
  };
  const page = (/** @type {number} */ others) =>
    approvePage({
      id: 'b'.repeat(32),
      entry,
      choices: { work: ['context'] },
      checked: true,
      cli: true,
      read: () => true,
      nav: { passkeys: false },
      others
    });
  assert.match(
    page(0),
    /<p class="warn">Sent from <strong>2001:db8:9:0::\/64<\/strong>\. Approve only/
  );
  assert.match(
    page(2),
    /Sent from <strong>2001:db8:9:0::\/64<\/strong>, with <strong>2 other requests<\/strong> from that network waiting\./,
    'Look-alike names queued from one network must be visible on the approval page (hub-7ejop)'
  );
});

test('the per-network pending limit is an enroll.json setting the refusal names', async (t) => {
  const standard = await queue(t);
  for (let n = 0; n < 3; n++)
    assert.equal((await standard.submit(n)).status, 200);
  const refused = await standard.submit(3);
  assert.equal(refused.status, 429);
  assert.match(
    await refused.text(),
    /\(3 may wait at once\).*pending_per_network in enroll\.json/,
    'The per-network refusal must name the setting that raises it (hub-162sj)'
  );

  const team = await queue(t, { pending_per_network: 5 });
  for (let n = 0; n < 5; n++)
    assert.equal((await team.submit(n)).status, 200, `request ${n + 1} of 5`);
  assert.equal((await team.submit(5)).status, 429);

  const dir = await mkdtemp(join(tmpdir(), 'queue-limit-'));
  t.after(() => rm(dir, { recursive: true }));
  for (const bad of [0, 2.5, 257, '9'])
    assert.throws(
      () =>
        enrollment(createGatewayApp(), dir, 'workspace', {
          host: 'hub.example.test',
          owner: 'owner',
          pending_per_network: bad
        }),
      /pending_per_network/,
      `pending_per_network ${JSON.stringify(bad)} must be refused`
    );
});

test('enrollment does not reveal which machine names are registered', async (t) => {
  const { submit } = await queue(t);
  const taken = await submit(1, '2001:db8:1::1', 'desk');
  const fresh = await submit(2, '2001:db8:2::1', 'fresh');
  const shape = async (/** @type {Response} */ res) => ({
    status: res.status,
    type: res.headers.get('content-type'),
    body: (await res.text()).replace(/[0-9a-f]{32}$/, '<id>')
  });
  assert.deepEqual(
    await shape(taken),
    await shape(fresh),
    'POST /enroll must answer a registered name exactly as a new one (one owner: register.sh refuses duplicates at approval)'
  );
});

test('the hub serves its own join guide and owner conventions', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'join-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const token = randomBytes(32).toString('hex');
  const sha256 = createHash('sha256').update(token).digest('hex');
  await writeFile(
    join(directory, 'cli.json'),
    JSON.stringify({ laptop: { sha256, tools: ['context'] } })
  );
  const privateApp = createGatewayApp();
  privateApp.locals.coreVersion = '1.4.0';
  const app = enrollment(privateApp, directory, 'workspace', {
    host: 'hub.owner.test',
    owner: 'operator@example.test'
  });
  const server = createGatewayServer(app).listen(0, LOOPBACK);
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  const gateway = 'http://' + LOOPBACK + ':' + addr.port;

  const guide = await (await fetch(gateway + '/join')).text();
  assert.match(guide, /export BEADS_HUB_HOST=hub\.owner\.test/);
  assert.ok(!guide.includes('hub.example.test'));
  assert.match(guide, /dibs conventions/);
  // A hub without a private CA serves the guide unchanged but for its name.
  const client = await readFile(
    new URL('../docs/client.md', import.meta.url),
    'utf8'
  );
  assert.equal(guide, client.replaceAll('hub.example.test', 'hub.owner.test'));
  assert.ok(!guide.includes(PRIVATE_CA_NOTE));

  const headers = { Authorization: 'Bearer ' + token };
  assert.equal((await fetch(gateway + '/conventions')).status, 401);
  // A default hub still tells agents how to raise a gate.
  const none = await fetch(gateway + '/conventions', { headers });
  assert.equal(none.status, 200);
  const defaults = await none.text();
  assert.ok(defaults.startsWith(NO_CONVENTIONS));
  assert.match(
    defaults,
    /dibs gate create --type=human --blocks <id> --reason '<JSON>'/
  );
  assert.match(defaults, /"kind":"decision"/);
  assert.match(defaults, /"kind":"task"/);
  // Principle: policy.json is the one owner of workflow rules (hub-0fyi.54).
  // A hub whose operator configured none must not tell agents to follow any.
  assert.doesNotMatch(
    defaults,
    /acceptance|project label/i,
    'Default conventions state a rule policy.json does not enforce. Take create rules from createRules(policy) in policy.js only.'
  );
  await writeFile(
    join(directory, 'policy.json'),
    JSON.stringify({ projects: ['team:*', 'shared'] })
  );
  const labelled = await (
    await fetch(gateway + '/conventions', { headers })
  ).text();
  assert.match(labelled, /project label.*exactly one of team:\*, shared/);
  assert.doesNotMatch(labelled, /acceptance/i);
  const policy = { require_acceptance: true, projects: ['repo:*'] };
  await writeFile(join(directory, 'policy.json'), JSON.stringify(policy));
  const configured = await fetch(gateway + '/conventions', { headers });
  assert.equal(configured.status, 200);
  const rules = await configured.text();
  // The page states each rule in the words the gateway refuses a create with.
  const noAcceptance = refusal(policy, 'issues.create', {
    title: 't',
    labels: ['repo:a']
  });
  assert.ok(noAcceptance && rules.includes(noAcceptance));
  assert.ok(
    refusal(policy, 'issues.create', {
      title: 't',
      acceptance_criteria: 'done when'
    })?.includes(projectLabelRule(policy.projects))
  );
  assert.ok(rules.includes(projectLabelRule(policy.projects)));
  await writeFile(
    join(directory, 'policy.json'),
    JSON.stringify({ ...policy, human_gate: false })
  );
  const plain = await (
    await fetch(gateway + '/conventions', { headers })
  ).text();
  assert.match(plain, /plain-text reason/);
  assert.doesNotMatch(plain, /irreversible_risk/);
  assert.ok(plain.includes(projectLabelRule(policy.projects)));
  await copyFile(
    new URL('conventions.md.example', import.meta.url),
    join(directory, 'conventions.md')
  );
  const published = await fetch(gateway + '/conventions', { headers });
  assert.equal(published.status, 200);
  assert.match(await published.text(), /^# Conventions/);
});

test('a private-CA hub leads its join guide with the pinned-CA block', async (t) => {
  const privateApp = createGatewayApp();
  privateApp.locals.coreVersion = '1.4.0';
  const app = enrollment(privateApp, tmpdir(), 'workspace', {
    host: 'hub.owner.test',
    approval: 'owner-key',
    owner_key_sha256: 'a'.repeat(64),
    private_ca: true
  });
  const server = createGatewayServer(app).listen(0, LOOPBACK);
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  const guide = await (
    await fetch('http://' + LOOPBACK + ':' + addr.port + '/join')
  ).text();
  assert.ok(!/hub\.example\.(test|lan)/.test(guide));
  const note = guide.indexOf(PRIVATE_CA_NOTE);
  const first = guide.indexOf('export BEADS_HUB_HOST=hub.owner.test');
  assert.ok(note > 0 && note < first, 'the note precedes the first block');
  const block = guide.slice(first, guide.indexOf('```', first));
  assert.match(block, /export BEADS_HUB_CA=/);
  assert.match(block, /export BEADS_HUB_CA_SHA256=/);
  assert.match(block, /curl -qfsS --cacert "\$BEADS_HUB_CA"/);
  // The hub never hands out a CA: the guide names no certificate bytes.
  assert.ok(!guide.includes('BEGIN CERTIFICATE'));
});
