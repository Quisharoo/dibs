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
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const real = {
  bd: 'aa15ed0645ad56ccccfb152d636c88877a3b8715c5c0c4a517da72dab0b81c5d',
  dolt: 'ab4f57f6031da5123d4edb9fa43676d5fe50cd08d099cdf3e0ae632bf378dbba'
};

/** @param {string | Buffer} body */
const sha = (body) => createHash('sha256').update(body).digest('hex');

/**
 * A checkout with fetch.sh, its real prepare-core.sh and pins that name local
 * fakes, plus a curl that serves them and logs every URL.
 *
 * @param {import('node:test').TestContext} t
 */
function fixture(t) {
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
  mkdirSync(join(assets, 'dolt/dolt-linux-amd64/bin'), { recursive: true });
  for (const name of ['prepare-core.sh', 'core-memory-author.patch']) {
    copyFileSync(
      new URL('../hub/' + name, import.meta.url),
      join(repo, 'hub', name)
    );
  }
  writeFileSync(join(repo, 'hub/deploy.sh'), "echo 'dolt version 2.7.5'\n");

  const core = '#!/bin/sh\necho "bd version 1.4.0 (hub)"\n';
  writeFileSync(join(assets, 'bd-linux-amd64'), core);
  writeFileSync(join(assets, 'bd/bd'), '#!/bin/sh\necho "bd version 1.4.0"\n');
  writeFileSync(
    join(assets, 'dolt/dolt-linux-amd64/bin/dolt'),
    '#!/bin/sh\necho "dolt version 2.7.5"\n'
  );
  const bdTar = join(assets, 'beads_1.4.0_linux_amd64.tar.gz');
  const doltTar = join(assets, 'dolt-linux-amd64.tar.gz');
  execFileSync('tar', ['-czf', bdTar, '-C', join(assets, 'bd'), 'bd']);
  execFileSync('tar', [
    '-czf',
    doltTar,
    '-C',
    join(assets, 'dolt'),
    'dolt-linux-amd64'
  ]);

  // The fixture's copy pins the fake archives in place of the real digests.
  const fetch = readFileSync(
    new URL('contract/fetch.sh', import.meta.url),
    'utf8'
  );
  assert.ok(fetch.includes(real.dolt));
  writeFileSync(
    join(repo, 'scripts/contract/fetch.sh'),
    fetch.replace(real.dolt, sha(readFileSync(doltTar)))
  );
  writeFileSync(
    join(repo, 'scripts/install-binary.sh'),
    `Linux-x86_64) platform=linux_amd64; sha=${sha(readFileSync(bdTar))} ;;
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
  const pin = join(repo, 'hub/core-linux-amd64.pin');
  writeFileSync(
    pin,
    `${sha(core)} https://github.com/example/dibs/releases/download/core-${inputs}/bd-linux-amd64\n`
  );

  writeFileSync(
    join(bin, 'uname'),
    '#!/bin/sh\ncase "$1" in -s) echo Linux;; -m) echo x86_64;; esac\n',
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
    pin,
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

test('macOS trial stops before npm or downloads and points to Docker', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mac-trial-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, 'out');
  writeFileSync(
    join(dir, 'uname'),
    '#!/bin/sh\ncase "$1" in -s) echo Darwin;; -m) echo arm64;; esac\n',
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
    assert.match(result.stderr, /Linux or Docker only.*try-docker-compose/);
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
