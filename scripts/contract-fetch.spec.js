import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

/** The real Dolt archive digests fetch.sh pins, replaced by the fixture's. */
const realDolt = {
  'linux-amd64':
    'ab4f57f6031da5123d4edb9fa43676d5fe50cd08d099cdf3e0ae632bf378dbba',
  'darwin-arm64':
    'b9d2bcd08f84b710c32ccfb3d87e5f91cddffccdc7c0f3b475ddbeacbb781416'
};

/**
 * @typedef {object} Platform
 * @property {'linux' | 'darwin'} os
 * @property {'amd64' | 'arm64'} arch
 * @property {string} system - `uname -s`
 * @property {string} machine - `uname -m`
 */
/** @type {Platform} */
const linux = {
  os: 'linux',
  arch: 'amd64',
  system: 'Linux',
  machine: 'x86_64'
};
/** @type {Platform} */
const mac = { os: 'darwin', arch: 'arm64', system: 'Darwin', machine: 'arm64' };

/** @param {string | Buffer} body */
const sha = (body) => createHash('sha256').update(body).digest('hex');

/**
 * A checkout with fetch.sh, its real prepare-core.sh and pins that name local
 * fakes, plus a curl that serves them and logs every URL.
 *
 * @param {import('node:test').TestContext} t
 * @param {Platform} [platform]
 */
function fixture(t, platform = linux) {
  const { os, arch } = platform;
  const target = os + '-' + arch;
  const dir = mkdtempSync(join(tmpdir(), 'contract-fetch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  const bin = join(dir, 'bin');
  const assets = join(dir, 'assets');
  for (const d of ['hub', 'scripts/contract']) {
    mkdirSync(join(repo, d), { recursive: true });
  }
  mkdirSync(bin);
  mkdirSync(join(assets, 'bd'), { recursive: true });
  mkdirSync(join(assets, `dolt/dolt-${target}/bin`), { recursive: true });
  for (const name of ['prepare-core.sh', 'core-memory-author.patch']) {
    copyFileSync(
      new URL('../hub/' + name, import.meta.url),
      join(repo, 'hub', name)
    );
  }
  writeFileSync(join(repo, 'hub/deploy.sh'), "echo 'dolt version 2.7.5'\n");

  const core = '#!/bin/sh\necho "bd version 1.4.0 (hub)"\n';
  writeFileSync(join(assets, 'bd-' + target), core);
  writeFileSync(join(assets, 'bd/bd'), '#!/bin/sh\necho "bd version 1.4.0"\n');
  writeFileSync(
    join(assets, `dolt/dolt-${target}/bin/dolt`),
    '#!/bin/sh\necho "dolt version 2.7.5"\n'
  );
  const bdTar = join(assets, `beads_1.4.0_${os}_${arch}.tar.gz`);
  const doltTar = join(assets, `dolt-${target}.tar.gz`);
  execFileSync('tar', ['-czf', bdTar, '-C', join(assets, 'bd'), 'bd']);
  execFileSync('tar', [
    '-czf',
    doltTar,
    '-C',
    join(assets, 'dolt'),
    'dolt-' + target
  ]);

  // The fixture's copy pins the fake archives in place of the real digests.
  const fetch = readFileSync(
    new URL('contract/fetch.sh', import.meta.url),
    'utf8'
  );
  const realDigest = realDolt[/** @type {keyof typeof realDolt} */ (target)];
  assert.ok(fetch.includes(realDigest));
  writeFileSync(
    join(repo, 'scripts/contract/fetch.sh'),
    fetch.replace(realDigest, sha(readFileSync(doltTar)))
  );
  writeFileSync(
    join(repo, 'scripts/install-binary.sh'),
    `${platform.system}-${platform.machine}) platform=${os}_${arch}; sha=${sha(readFileSync(bdTar))} ;;
curl https://github.com/gastownhall/beads/releases/download/v1.4.0/x
`
  );
  const inputs = execFileSync(
    '/bin/bash',
    ['hub/prepare-core.sh', '--inputs'],
    {
      cwd: repo,
      encoding: 'utf8'
    }
  ).trim();
  const pin = join(repo, `hub/core-${target}.pin`);
  const pinUrl = `https://github.com/example/dibs/releases/download/core-${inputs}/bd-${target}`;
  writeFileSync(pin, `${sha(core)} ${pinUrl}\n`);

  writeFileSync(
    join(bin, 'uname'),
    `#!/bin/sh\ncase "$1" in -s) echo ${platform.system};; -m) echo ${platform.machine};; esac\n`,
    { mode: 0o755 }
  );
  writeFileSync(
    join(bin, 'curl'),
    `#!/bin/sh
url= dest=
while [ "$#" -gt 0 ]; do
  case $1 in
    -o) dest=$2; shift ;;
    https://*) url=$1 ;;
  esac
  shift
done
echo "$url" >> "${dir}/curl.log"
case $url in *"$FAIL_URL"*) [ -n "$FAIL_URL" ] && exit 22 ;; esac
cp "${assets}/\${url##*/}" "$dest"
`,
    { mode: 0o755 }
  );

  const out = join(dir, 'out');
  const env = (extra = {}) => ({
    PATH: bin + ':' + process.env.PATH,
    HOME: dir,
    FAIL_URL: '',
    ...extra
  });
  const args = (mode = '--prebuilt') => [
    join(repo, 'scripts/contract/fetch.sh'),
    out,
    mode
  ];
  return {
    dir,
    repo,
    out,
    bin,
    pin,
    pinUrl,
    core,
    assets,
    /** @param {Record<string, string>} [extra] */
    run: (extra) =>
      spawnSync('/bin/bash', args(), { encoding: 'utf8', env: env(extra) }),
    /** @returns {Promise<{ code: number | null, stderr: string }>} */
    runAsync: () =>
      new Promise((resolve) => {
        const child = spawn('/bin/bash', args(), { env: env() });
        let stderr = '';
        child.stderr.on('data', (chunk) => (stderr += chunk));
        child.on('close', (code) => resolve({ code, stderr }));
      }),
    downloads: () =>
      existsSync(join(dir, 'curl.log'))
        ? readFileSync(join(dir, 'curl.log'), 'utf8').trim().split('\n')
        : []
  };
}

/**
 * @param {string} out
 * @returns {void}
 */
function assertInstalled(out) {
  const version = (/** @type {string} */ path, /** @type {string} */ arg) =>
    execFileSync(join(out, path), [arg], { encoding: 'utf8' }).trim();
  assert.equal(version('core/bd', '--version'), 'bd version 1.4.0 (hub)');
  assert.equal(version('bd', '--version'), 'bd version 1.4.0');
  assert.equal(version('dolt', 'version'), 'dolt version 2.7.5');
  assert.deepEqual(
    readdirSync(out).filter((name) => name.startsWith('.fetch.')),
    []
  );
}

test('a rerun after an interrupted prebuilt fetch completes and reuses verified files', (t) => {
  const f = fixture(t);
  const first = f.run({ FAIL_URL: 'dolt-linux' });
  assert.notEqual(first.status, 0);
  assert.match(first.stderr, /Downloading dolt/);
  assert.doesNotMatch(first.stderr, /Extracting dolt/);
  assert.ok(existsSync(join(f.out, 'core/bd')));
  assert.ok(!existsSync(join(f.out, 'dolt')));

  const rerun = f.run();
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.doesNotMatch(rerun.stderr, /File exists/);
  assert.match(rerun.stderr, /Reusing verified bd/);
  assert.match(rerun.stderr, /Verifying dolt\nExtracting dolt/);
  assertInstalled(f.out);
  const downloads = f.downloads().map((url) => url.split('/').pop());
  assert.deepEqual(downloads, [
    'bd-linux-amd64',
    'beads_1.4.0_linux_amd64.tar.gz',
    'dolt-linux-amd64.tar.gz',
    'dolt-linux-amd64.tar.gz'
  ]);

  assert.equal(f.run().status, 0);
  assert.equal(f.downloads().length, 4, 'a complete rerun downloads nothing');
});

test('a changed installed binary is downloaded and verified again', (t) => {
  const f = fixture(t);
  assert.equal(f.run().status, 0);
  writeFileSync(join(f.out, 'bd'), '#!/bin/sh\necho tampered\n');
  writeFileSync(join(f.out, 'core/bd'), '#!/bin/sh\necho tampered\n');
  const rerun = f.run();
  assert.equal(rerun.status, 0, rerun.stderr);
  assertInstalled(f.out);
  assert.equal(f.downloads().length, 5);
});

test('concurrent fetches into one directory both finish without touching other files', async (t) => {
  const f = fixture(t);
  mkdirSync(f.out);
  writeFileSync(join(f.out, 'notes.txt'), 'keep');
  const results = await Promise.all([f.runAsync(), f.runAsync()]);
  for (const result of results) assert.equal(result.code, 0, result.stderr);
  assertInstalled(f.out);
  assert.equal(readFileSync(join(f.out, 'notes.txt'), 'utf8'), 'keep');
});

test('a tampered core download installs nothing', (t) => {
  const f = fixture(t);
  writeFileSync(join(f.assets, 'bd-linux-amd64'), '#!/bin/sh\necho evil\n');
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.ok(!existsSync(join(f.out, 'core/bd')));
});

test('a missing pin stops --prebuilt with the fix and without downloading', (t) => {
  const f = fixture(t);
  rmSync(f.pin);
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /core-linux-amd64\.pin is missing/);
  assert.match(result.stderr, /git pull/);
  assert.match(result.stderr, /Go 1\.26\.5\+.*\n?.*--auto/);
  assert.deepEqual(f.downloads(), []);
});

test('a stale pin stops --prebuilt with the fix and without downloading', (t) => {
  const f = fixture(t);
  writeFileSync(join(f.repo, 'hub/core-memory-author.patch'), 'changed');
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /invalid or stale/);
  assert.match(result.stderr, /--auto/);
  assert.deepEqual(f.downloads(), []);
});

test('macOS arm64 fetches its own pinned core, client and Dolt without Go', (t) => {
  const f = fixture(t, mac);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assertInstalled(f.out);
  assert.deepEqual(
    f.downloads().map((url) => url.split('/').pop()),
    [
      'bd-darwin-arm64',
      'beads_1.4.0_darwin_arm64.tar.gz',
      'dolt-darwin-arm64.tar.gz'
    ]
  );
  assert.equal(f.downloads()[0], f.pinUrl);

  assert.equal(f.run().status, 0);
  assert.equal(f.downloads().length, 3, 'a complete rerun downloads nothing');
});

test('a tampered macOS core is never run or installed', (t) => {
  const f = fixture(t, mac);
  writeFileSync(
    join(f.assets, 'bd-darwin-arm64'),
    `#!/bin/sh\ntouch "${f.dir}/ran"\necho "bd version 1.4.0 (hub)"\n`
  );
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.ok(!existsSync(join(f.dir, 'ran')));
  assert.ok(!existsSync(join(f.out, 'core/bd')));
});

test('a stock binary pinned as the macOS core fails the hub version check', (t) => {
  const f = fixture(t, mac);
  const stock = '#!/bin/sh\necho "bd version 1.4.0"\n';
  writeFileSync(join(f.assets, 'bd-darwin-arm64'), stock);
  writeFileSync(f.pin, `${sha(stock)} ${f.pinUrl}\n`);
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unexpected hub core version/);
  assert.ok(!existsSync(join(f.out, 'core/bd')));
});

test('a macOS pin must name an https GitHub release asset for this platform and checkout', (t) => {
  const f = fixture(t, mac);
  for (const url of [
    f.pinUrl.replace('https://github.com/', 'https://downloads.example/'),
    f.pinUrl.replace('https://', 'http://'),
    f.pinUrl.replace('bd-darwin-arm64', 'bd-linux-arm64'),
    f.pinUrl.replace('bd-darwin-arm64', 'bd-darwin-amd64'),
    f.pinUrl.replace(/core-[0-9a-f]+/, 'core-' + '0'.repeat(64))
  ]) {
    writeFileSync(f.pin, `${sha(f.core)} ${url}\n`);
    const result = f.run();
    assert.notEqual(result.status, 0, url);
    assert.match(result.stderr, /invalid or stale/i, url);
    assert.deepEqual(f.downloads(), [], url);
    assert.ok(!existsSync(join(f.out, 'core/bd')), url);
  }
});

test('macOS without a pin stops --prebuilt with the fix and without downloading', (t) => {
  const f = fixture(t, mac);
  rmSync(f.pin);
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /core-darwin-arm64\.pin is missing/);
  assert.match(result.stderr, /git pull/);
  assert.deepEqual(f.downloads(), []);
});

test('without sha256sum, shasum verifies the same pins', (t) => {
  const tools = [
    'bash',
    'cat',
    'chmod',
    'cp',
    'cut',
    'dirname',
    'env',
    'grep',
    'gzip',
    'head',
    'install',
    'mkdir',
    'mktemp',
    'mv',
    'rm',
    'sed',
    'shasum',
    'tar'
  ];
  /** @param {string} name */
  const which = (name) =>
    spawnSync('/bin/sh', ['-c', 'command -v ' + name], {
      encoding: 'utf8'
    }).stdout.trim();
  if (!which('shasum')) return t.skip('this machine has no shasum');
  const f = fixture(t, mac);
  // Only these tools and the fixture's uname and curl: no sha256sum anywhere.
  for (const name of tools) symlinkSync(which(name), join(f.bin, name));
  const env = { PATH: f.bin, HOME: f.dir, FAIL_URL: '' };
  const args = [join(f.repo, 'scripts/contract/fetch.sh'), f.out, '--prebuilt'];
  const result = spawnSync('/bin/bash', args, { encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
  assertInstalled(f.out);

  // The fallback still refuses a changed download.
  writeFileSync(join(f.out, 'core/bd'), '#!/bin/sh\necho tampered\n');
  writeFileSync(join(f.assets, 'bd-darwin-arm64'), '#!/bin/sh\necho evil\n');
  const tampered = spawnSync('/bin/bash', args, { encoding: 'utf8', env });
  assert.notEqual(tampered.status, 0);
  assert.equal(
    readFileSync(join(f.out, 'core/bd'), 'utf8'),
    '#!/bin/sh\necho tampered\n',
    'the refused download replaced nothing'
  );
});

test('an unsupported system stops before npm or downloads and points to Docker', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bsd-trial-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, 'out');
  writeFileSync(
    join(dir, 'uname'),
    '#!/bin/sh\ncase "$1" in -s) echo FreeBSD;; -m) echo arm64;; esac\n',
    { mode: 0o755 }
  );
  for (const tool of ['npm', 'curl']) {
    writeFileSync(
      join(dir, tool),
      '#!/bin/sh\ntouch "$HOME/called"\nexit 1\n',
      { mode: 0o755 }
    );
  }
  for (const args of [
    ['scripts/setup-local.sh', out],
    ['scripts/contract/fetch.sh', out, '--prebuilt']
  ]) {
    const result = spawnSync('/bin/bash', args, {
      encoding: 'utf8',
      env: { HOME: dir, PATH: dir + ':' + process.env.PATH }
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Linux or macOS only.*try-docker-compose/);
    assert.equal(existsSync(join(dir, 'called')), false);
    assert.equal(existsSync(out), false);
  }
});

test('local setup overlaps installs, waits for both and propagates either failure', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'trial-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'scripts/contract'), { recursive: true });
  copyFileSync('scripts/setup-local.sh', join(root, 'scripts/setup-local.sh'));
  writeFileSync(
    join(root, 'npm'),
    '#!/bin/sh\necho npm >> calls\ncat signal > received\nexit "$PACKAGES"\n',
    { mode: 0o755 }
  );
  writeFileSync(
    join(root, 'scripts/contract/fetch.sh'),
    'if [[ $1 == --check-platform ]]; then exit 0; fi\necho "$1 $2" >> calls\necho done > signal\nexit "$FETCH"\n'
  );
  for (const [packages, fetch] of [
    [0, 0],
    [1, 0],
    [0, 2]
  ]) {
    writeFileSync(join(root, 'calls'), '');
    execFileSync('mkfifo', ['signal'], { cwd: root });
    const result = spawnSync('bash', ['scripts/setup-local.sh', 'my bin'], {
      cwd: root,
      timeout: 10000,
      env: {
        ...process.env,
        PATH: root + ':' + process.env.PATH,
        PACKAGES: String(packages),
        FETCH: String(fetch)
      }
    });
    assert.equal(result.status, packages || fetch, result.stderr.toString());
    assert.equal(readFileSync(join(root, 'received'), 'utf8'), 'done\n');
    assert.deepEqual(
      readFileSync(join(root, 'calls'), 'utf8').trim().split('\n').sort(),
      ['my bin --prebuilt', 'npm']
    );
    rmSync(join(root, 'signal'));
  }
});
