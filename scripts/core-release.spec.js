import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

/**
 * @param {import('node:test').TestContext} t
 * @param {'x86_64' | 'aarch64' | 'arm64'} machine - host `uname -m`
 * @param {string} platform - the pin and asset to write, as os-arch
 * @param {'Linux' | 'Darwin'} system - host `uname -s`
 */
function fixture(
  t,
  machine = 'x86_64',
  platform = 'linux-amd64',
  system = 'Linux'
) {
  const dir = mkdtempSync(join(tmpdir(), 'core-release-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['prepare-core.sh', 'core-memory-author.patch']) {
    copyFileSync(new URL('../hub/' + name, import.meta.url), join(dir, name));
  }
  // An isolated PATH with no Go, git or network client.
  for (const name of [
    'dirname',
    'chmod',
    'mkdir',
    'install',
    'cp',
    'sha256sum'
  ]) {
    const path = execFileSync('/bin/sh', ['-c', 'command -v ' + name], {
      encoding: 'utf8'
    }).trim();
    symlinkSync(path, join(dir, name));
  }
  writeFileSync(
    join(dir, 'uname'),
    '#!/bin/sh\ncase "$1" in -s) echo ' +
      system +
      ';; -m) echo ' +
      machine +
      ';; esac\n',
    { mode: 0o755 }
  );
  writeFileSync(
    join(dir, 'curl'),
    `#!/bin/sh
while [ "$1" != -o ]; do
  [ "$#" -gt 0 ] || exit 1
  url=$1
  shift
done
[ "$url" = "$EXPECTED_URL" ] || exit 1
cp payload "$2"
`,
    { mode: 0o755 }
  );
  const inputs = execFileSync('/bin/bash', ['prepare-core.sh', '--inputs'], {
    cwd: dir,
    encoding: 'utf8'
  }).trim();
  const url =
    'https://github.com/example/dibs/releases/download/core-' +
    inputs +
    '/bd-' +
    platform;
  const payload = join(dir, 'payload');
  function pin(version = 'bd version 1.4.0 (hub)') {
    const body = '#!/bin/sh\necho ran > invoked\necho "' + version + '"\n';
    writeFileSync(payload, body);
    writeFileSync(
      join(dir, 'core-' + platform + '.pin'),
      createHash('sha256').update(body).digest('hex') + ' ' + url + '\n'
    );
  }
  pin();
  return {
    dir,
    payload,
    pin,
    installed: join(dir, 'core/bd'),
    run: (mode = 'auto') =>
      spawnSync('/bin/bash', ['prepare-core.sh', dir, dir], {
        cwd: dir,
        encoding: 'utf8',
        env: { PATH: dir, EXPECTED_URL: url, DIBS_CORE_MODE: mode }
      })
  };
}

test('Linux amd64 prepares the pinned hub core without Go', (t) => {
  const f = fixture(t);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    execFileSync(f.installed, ['--version'], {
      cwd: f.dir,
      encoding: 'utf8'
    }).trim(),
    'bd version 1.4.0 (hub)'
  );
});

test('tampering fails before execution, installation or fallback', (t) => {
  const f = fixture(t);
  writeFileSync(
    f.payload,
    '#!/bin/sh\necho ran > invoked\necho "bd version 1.4.0 (hub)"\n# altered\n'
  );
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /FAILED|did NOT match/i);
  assert.ok(!existsSync(join(f.dir, 'invoked')));
  assert.ok(!existsSync(f.installed));
});

test('a pinned stock binary fails the hub version check', (t) => {
  const f = fixture(t);
  f.pin('bd version 1.4.0');
  assert.notEqual(f.run().status, 0);
  assert.ok(existsSync(join(f.dir, 'invoked')));
  assert.ok(!existsSync(f.installed));
});

test('a changed patch invalidates the pin and explicit source mode still selects Go', (t) => {
  const f = fixture(t);
  writeFileSync(join(f.dir, 'core-memory-author.patch'), 'changed');
  assert.match(f.run().stderr, /stale core pin/);
  assert.match(f.run('source').stderr, /requires Go/);
});

test('Linux arm64 prepares its own pinned hub core without Go', (t) => {
  const f = fixture(t, 'aarch64', 'linux-arm64');
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    execFileSync(f.installed, ['--version'], {
      cwd: f.dir,
      encoding: 'utf8'
    }).trim(),
    'bd version 1.4.0 (hub)'
  );
});

test('an arm64 host never installs the amd64 core', (t) => {
  const f = fixture(t, 'aarch64', 'linux-amd64');
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /requires Go/);
  assert.ok(!existsSync(join(f.dir, 'invoked')));
  assert.ok(!existsSync(f.installed));
});

for (const [machine, platform] of [
  ['arm64', 'darwin-arm64'],
  ['x86_64', 'darwin-amd64']
]) {
  test(`macOS ${machine} prepares its own pinned core without Go`, (t) => {
    const f = fixture(
      t,
      /** @type {'arm64' | 'x86_64'} */ (machine),
      platform,
      'Darwin'
    );
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      execFileSync(f.installed, ['--version'], {
        cwd: f.dir,
        encoding: 'utf8'
      }).trim(),
      'bd version 1.4.0 (hub)'
    );
  });
}

test('a Mac never installs a Linux core, nor Linux a macOS one', (t) => {
  for (const [machine, platform, system] of [
    ['arm64', 'linux-arm64', 'Darwin'],
    ['aarch64', 'darwin-arm64', 'Linux']
  ]) {
    const f = fixture(
      t,
      /** @type {'arm64' | 'aarch64'} */ (machine),
      platform,
      /** @type {'Darwin' | 'Linux'} */ (system)
    );
    const result = f.run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /requires Go/);
    assert.ok(!existsSync(join(f.dir, 'invoked')));
    assert.ok(!existsSync(f.installed));
  }
});

test('tampering with a macOS core fails before execution or installation', (t) => {
  const f = fixture(t, 'arm64', 'darwin-arm64', 'Darwin');
  writeFileSync(
    f.payload,
    '#!/bin/sh\necho ran > invoked\necho "bd version 1.4.0 (hub)"\n# altered\n'
  );
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /FAILED|did NOT match/i);
  assert.ok(!existsSync(join(f.dir, 'invoked')));
  assert.ok(!existsSync(f.installed));
});
