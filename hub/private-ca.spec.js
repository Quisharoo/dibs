import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile
} from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { stampRelease } from './installer-fixture.js';

// Decision 0007: a hub on a private CA. The client trusts the owner's CA for
// hub traffic only, after checking it against a pin given out of band.
const host = 'hub.example.test';

/** @param {string} bytes */
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** @param {string} directory */
async function release(directory) {
  const { assets, hub } = await stampRelease(directory);
  /** @type {typeof import('./enroll.js')} */
  const candidate = await import(join(hub, 'enroll.js'));
  return {
    assets,
    installer: await candidate.renderInstaller(host),
    client: await candidate.clientRelease()
  };
}

// Stands in for bd and logs every connect.
const fakeBd = `#!/bin/bash
case $1 in
  --version) echo "bd version 1.4.2" ;;
  metrics) [[ $2 == off ]] || echo 'Anonymous usage metrics: OFF' ;;
  connect) printf '%s\\n' "$*" >> "$HOME/bd.log"; mkdir -p "$BEADS_DIR"; touch "$BEADS_DIR/http_target.json" ;;
  *) exit 1 ;;
esac
`;

/**
 * Run without blocking, so an in-process server can answer.
 *
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 * @param {string} [file]
 * @returns {Promise<{status: number|null, stdout: string, stderr: string}>}
 */
async function run(args, env, file = 'bash') {
  const child = spawn(file, args, { env });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const [status] = await once(child, 'close');
  return { status, stdout, stderr };
}

/** A home with the pinned bd already installed. */
async function newHome() {
  const home = await mkdtemp(join(tmpdir(), 'ca-home-'));
  const config = join(home, '.config/beads-hub');
  await mkdir(config, { recursive: true, mode: 0o700 });
  await mkdir(join(home, '.local/bin'), { recursive: true });
  await writeFile(join(home, '.local/bin/bd-hub'), fakeBd, { mode: 0o700 });
  return { home, config, ca: join(config, 'ca.pem') };
}

/**
 * A curl that logs every call and answers as a hub would.
 *
 * @param {string} bin
 */
async function fakeCurl(bin) {
  await mkdir(bin, { recursive: true });
  await writeFile(
    join(bin, 'curl'),
    `#!/bin/bash
printf '%s\\n' "$*" >> "$HOME/curl.log"
for arg; do
  # Like curl -H @-, consume the header before the writer can hit a broken pipe.
  if [[ $arg == @- ]]; then
    IFS= read -r header && [[ $header == "Authorization: Bearer "* ]] || exit 1
  fi
  [[ $arg != https://* ]] || url=$arg
done
out=/dev/stdout
args=("$@")
for ((i = 0; i < \${#args[@]}; i++)); do [[ \${args[i]} != -o ]] || out=\${args[i+1]}; done
answer="test-client workspace context ready.list issues.update core=1.4.0 client=$TEST_RELEASE"
case $url in
  */identity) echo "$answer" > "$out"; echo 200 ;;
  */identity\\?*) echo "$answer" ;;
  */client/*) cp "$ASSETS/\${url##*/}" "$out" ;;
  */v0/beads/ready\\?*) echo '{"items":[{"id":"hub-1","priority":2,"issue_type":"bug","title":"Example"}]}' ;;
  *) exit 22 ;;
esac
`,
    { mode: 0o700 }
  );
}

/** A home with an approved machine credential for the hub. */
async function enrolledHome() {
  const created = await newHome();
  await writeFile(join(created.config, 'issuer'), host + '\n');
  await writeFile(
    join(created.config, 'test-client.gateway.token'),
    randomBytes(32).toString('hex') + '\n'
  );
  return created;
}

/** @param {string} home */
const lines = async (home, /** @type {string} */ log) =>
  (await readFile(join(home, log), 'utf8').catch(() => ''))
    .split('\n')
    .filter(Boolean);

/**
 * @param {string} cwd
 * @param {string[]} args
 */
function openssl(cwd, args) {
  const result = spawnSync('openssl', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}

/**
 * A private root and a leaf for the hub name, as Caddy's internal CA or
 * step-ca would issue.
 *
 * @param {string} directory
 */
async function privateCa(directory) {
  const ec = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes'];
  openssl(directory, [
    'req',
    '-x509',
    ...ec,
    '-keyout',
    'ca.key',
    '-out',
    'ca.pem',
    '-days',
    '2',
    '-subj',
    '/CN=Example Private Root',
    '-addext',
    'basicConstraints=critical,CA:true',
    '-addext',
    'keyUsage=critical,keyCertSign'
  ]);
  openssl(directory, [
    'req',
    ...ec,
    '-keyout',
    'leaf.key',
    '-out',
    'leaf.csr',
    '-subj',
    '/CN=' + host
  ]);
  await writeFile(
    join(directory, 'ext'),
    `subjectAltName=DNS:${host}\nextendedKeyUsage=serverAuth\n`
  );
  openssl(directory, [
    'x509',
    '-req',
    '-in',
    'leaf.csr',
    '-CA',
    'ca.pem',
    '-CAkey',
    'ca.key',
    '-CAcreateserial',
    '-out',
    'leaf.pem',
    '-days',
    '2',
    '-extfile',
    'ext'
  ]);
  return join(directory, 'ca.pem');
}

test('the SSH connector installs and checks bdh with system trust', async (t) => {
  const { home } = await enrolledHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, 'bin');
  await fakeCurl(bin);
  const fakeSsh = '#!/bin/bash\ncat >/dev/null\necho workspace\n';
  await writeFile(join(bin, 'ssh'), fakeSsh, { mode: 0o700 });
  const args = ['scripts/connect-machine.sh', 'test-client'];
  const result = spawnSync('bash', args, {
    encoding: 'utf8',
    env: {
      HOME: home,
      PATH: bin + ':' + process.env.PATH,
      BEADS_HUB_HOST: host,
      BEADS_HUB_SSH_TARGET: 'example',
      BEADS_HUB_NO_AUTO_UPDATE: '1'
    }
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /connected=true identity=test-client/);
  assert.deepEqual(await lines(home, 'bd.log'), [
    `connect https://${host}:10000 --expect-project-id workspace`
  ]);
});

test('installer and bdh trust a pinned private CA for hub traffic only', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'private-ca-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { assets, installer, client } = await release(directory);
  const bin = join(directory, 'bin');
  await fakeCurl(bin);
  const ownerCa = join(directory, 'owner-ca.pem');
  const pem =
    '-----BEGIN CERTIFICATE-----\nZXhhbXBsZQ==\n-----END CERTIFICATE-----\n';
  await writeFile(ownerCa, pem);
  /**
   * @param {string} home
   * @param {Record<string, string>} [extra]
   * @param {string[]} [args]
   */
  const install = (home, extra = {}, args = ['install', '--no-wait']) =>
    spawnSync('bash', ['-c', installer, ...args], {
      encoding: 'utf8',
      env: {
        ASSETS: assets,
        HOME: home,
        PATH: bin + ':' + process.env.PATH,
        BEADS_HUB_NO_AUTO_UPDATE: '1',
        TEST_RELEASE: client,
        ...extra
      }
    });

  // No CA: the requests and the bd connection are exactly as before.
  const plain = await enrolledHome();
  t.after(() => rm(plain.home, { recursive: true, force: true }));
  const first = install(plain.home);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /connected=true identity=test-client/);
  const plainCalls = await lines(plain.home, 'curl.log');
  assert.ok(plainCalls.length > 3);
  for (const call of plainCalls) {
    assert.match(call, /^-q -f?sS /);
    assert.doesNotMatch(call, /--cacert/);
  }
  const plainConnect = await lines(plain.home, 'bd.log');
  assert.deepEqual(plainConnect, [
    `connect https://${host} --expect-project-id workspace`
  ]);
  await assert.rejects(stat(plain.ca), { code: 'ENOENT' });

  // A CA without its pin, or with the wrong one, sends nothing to the hub.
  for (const [pin, status, message] of /** @type {const} */ ([
    ['', 2, /Set BEADS_HUB_CA_SHA256/],
    ['0'.repeat(64), 1, /Nothing was sent to hub\.example\.test/]
  ])) {
    const refused = await enrolledHome();
    t.after(() => rm(refused.home, { recursive: true, force: true }));
    const result = install(refused.home, {
      BEADS_HUB_CA: ownerCa,
      BEADS_HUB_CA_SHA256: pin
    });
    assert.equal(result.status, status, result.stderr);
    assert.match(result.stderr, message);
    assert.deepEqual(await lines(refused.home, 'curl.log'), []);
    await assert.rejects(stat(refused.ca), { code: 'ENOENT' });
  }

  // The pinned CA is saved privately and used for every hub request.
  const pinned = await enrolledHome();
  t.after(() => rm(pinned.home, { recursive: true, force: true }));
  const trusted = install(pinned.home, {
    BEADS_HUB_CA: ownerCa,
    BEADS_HUB_CA_SHA256: sha256(pem)
  });
  assert.equal(trusted.status, 0, trusted.stderr);
  assert.match(trusted.stdout, /connected=true identity=test-client/);
  assert.equal(await readFile(pinned.ca, 'utf8'), pem);
  assert.equal((await stat(pinned.ca)).mode & 0o777, 0o600);
  const cacert = `-q --cacert ${pinned.ca} `;
  const pinnedCalls = await lines(pinned.home, 'curl.log');
  assert.ok(pinnedCalls.length > 3);
  for (const call of pinnedCalls) assert.ok(call.startsWith(cacert), call);
  assert.deepEqual(await lines(pinned.home, 'bd.log'), [
    `connect https://${host} --expect-project-id workspace --ca-file ${pinned.ca}`
  ]);

  // Later calls and self-update reinstalls keep the CA without the variables.
  const health = spawnSync(join(pinned.home, '.local/bin/bdh'), ['health'], {
    encoding: 'utf8',
    env: {
      HOME: pinned.home,
      PATH: bin + ':' + process.env.PATH,
      BEADS_HUB_NO_AUTO_UPDATE: '1',
      TEST_RELEASE: 'newer'
    }
  });
  assert.equal(health.status, 0, health.stderr);
  assert.match(
    health.stderr,
    new RegExp(`wrapper=stale .*curl -qfsS --cacert ${pinned.ca} --retry`)
  );
  const rerun = install(pinned.home);
  assert.equal(rerun.status, 0, rerun.stderr);
  const allCalls = await lines(pinned.home, 'curl.log');
  assert.ok(allCalls.length > pinnedCalls.length);
  for (const call of allCalls) assert.ok(call.startsWith(cacert), call);
  assert.match(
    (await lines(pinned.home, 'bd.log')).at(-1) ?? '',
    / --ca-file /
  );
});

test('join.sh trusts BEADS_HUB_CA only when it matches its pin', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'private-ca-join-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bin = join(directory, 'bin');
  await mkdir(bin);
  // Logs each call and the CA it was given; answers as /enroll would.
  await writeFile(
    join(bin, 'curl'),
    `#!/bin/bash
cat >/dev/null
printf '%s\\n' "$*" >> "$HOME/curl.log"
while (($#)); do [[ $1 == --cacert ]] && cat -- "$2" > "$HOME/cacert.seen"; shift; done
printf 'https://${host}:10000/approve/%s' "$(printf a%.0s {1..32})"
`,
    { mode: 0o700 }
  );
  const pem =
    '-----BEGIN CERTIFICATE-----\nZXhhbXBsZQ==\n-----END CERTIFICATE-----\n';
  const ownerCa = join(directory, 'owner-ca.pem');
  await writeFile(ownerCa, pem);
  /** @param {Record<string, string>} extra */
  const join_ = async (extra) => {
    await rm(join(directory, 'curl.log'), { force: true });
    return spawnSync(
      'bash',
      ['scripts/join.sh', 'cloud', join(directory, 'key')],
      {
        encoding: 'utf8',
        env: {
          HOME: directory,
          PATH: bin + ':' + process.env.PATH,
          BEADS_HUB_HOST: host,
          ...extra
        }
      }
    );
  };

  // Unset: the request uses the system store exactly as before.
  const plain = await join_({});
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /^Ask the owner to match [a-f0-9]{12} at /);
  assert.deepEqual(await lines(directory, 'curl.log'), [
    `-fsS --max-time 15 -H X-Beads-Kind: cloud --data-binary @- https://${host}/enroll`
  ]);

  // A CA without its pin, or with the wrong one, sends nothing to the hub.
  for (const [pin, status, message] of /** @type {const} */ ([
    ['', 2, /Set BEADS_HUB_CA_SHA256/],
    ['0'.repeat(64), 1, /Nothing was sent to hub\.example\.test/]
  ])) {
    const refused = await join_({
      BEADS_HUB_CA: ownerCa,
      BEADS_HUB_CA_SHA256: pin
    });
    assert.equal(refused.status, status, refused.stderr);
    assert.match(refused.stderr, message);
    assert.deepEqual(await lines(directory, 'curl.log'), []);
  }

  // A matching pin: the checked copy is used for the request, then removed.
  const pinned = await join_({
    BEADS_HUB_CA: ownerCa,
    BEADS_HUB_CA_SHA256: sha256(pem)
  });
  assert.equal(pinned.status, 0, pinned.stderr);
  const [call] = await lines(directory, 'curl.log');
  assert.match(call, /^-fsS --cacert \S+ --max-time 15 /);
  assert.equal(await readFile(join(directory, 'cacert.seen'), 'utf8'), pem);
  await assert.rejects(stat(call.split(' ')[2]), { code: 'ENOENT' });
});

test('a client reaches a private-CA hub only with the pinned CA', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'private-ca-tls-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  if (spawnSync('openssl', ['version']).status !== 0) {
    t.skip('openssl is needed to issue a test certificate');
    return;
  }
  const realCurl = spawnSync('bash', ['-c', 'command -v curl'], {
    encoding: 'utf8'
  }).stdout.trim();
  assert.ok(realCurl, 'curl on PATH');
  const { installer } = await release(directory);
  const ca = await privateCa(directory);
  const link = `https://${host}:10000/approve/${'a'.repeat(32)}`;
  const server = createServer(
    {
      key: await readFile(join(directory, 'leaf.key')),
      cert: await readFile(join(directory, 'leaf.pem'))
    },
    (req, res) => {
      req.resume();
      if (req.url === '/identity') {
        res.writeHead(401).end();
      } else if (req.url === '/enroll' && req.method === 'POST') {
        res.writeHead(200).end(link);
      } else res.writeHead(404).end();
    }
  ).listen(0, '127.0.0.1');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object');
  const port = address.port;
  const bin = join(directory, 'bin');
  await fakeCurl(bin);
  // Real curl and real TLS: route the hub's name to the local server.
  await writeFile(
    join(bin, 'curl'),
    `#!/bin/bash
[[ $1 == -q ]] && shift
args=()
for arg in "$@"; do args+=("\${arg/https:\\/\\/${host}\\//https://${host}:${port}/}"); done
exec ${realCurl} -q --resolve ${host}:${port}:127.0.0.1 "\${args[@]}"
`,
    { mode: 0o700 }
  );
  const pin = sha256(await readFile(ca, 'utf8'));
  /** @param {Record<string, string>} extra */
  const install = async (extra) => {
    const { home } = await newHome();
    t.after(() => rm(home, { recursive: true, force: true }));
    return run(['-c', installer, 'install', '--no-wait'], {
      HOME: home,
      PATH: bin + ':' + process.env.PATH,
      BEADS_CLIENT_NAME: 'lab-client',
      BEADS_HUB_NO_AUTO_UPDATE: '1',
      ...extra
    });
  };
  // join.sh over real TLS: refused without the CA, enrolled with it.
  /** @param {Record<string, string>} extra */
  const joinHub = (extra) =>
    run(['scripts/join.sh', 'cloud', join(directory, 'join.key')], {
      HOME: directory,
      PATH: bin + ':' + process.env.PATH,
      BEADS_HUB_HOST: host,
      ...extra
    });
  const joinWithout = await joinHub({});
  assert.notEqual(joinWithout.status, 0, joinWithout.stdout);
  assert.equal(joinWithout.stdout, '');
  const joined = await joinHub({ BEADS_HUB_CA: ca, BEADS_HUB_CA_SHA256: pin });
  assert.equal(joined.status, 0, joined.stderr);
  assert.match(
    joined.stdout,
    new RegExp(`^Ask the owner to match [a-f0-9]{12} at ${link}\\n$`)
  );
  const without = await install({});
  assert.equal(without.status, 1, without.stdout);
  assert.match(without.stderr, /Cannot reach hub\.example\.test/);
  const pending = await install({ BEADS_HUB_CA: ca, BEADS_HUB_CA_SHA256: pin });
  assert.equal(pending.status, 75, pending.stderr);
  assert.match(
    pending.stdout,
    new RegExp(`^status=pending machine=lab-client approval_url=${link} `)
  );
});
