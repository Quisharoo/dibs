import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const fragment = fileURLToPath(new URL('install-binary.sh', import.meta.url));

/**
 * Run the client-binary step as if `uname -s` said SYSTEM.
 *
 * @param {import('node:test').TestContext} t
 * @param {string} system
 */
function onSystem(t, system) {
  const dir = mkdtempSync(join(tmpdir(), 'install-binary-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const uname = join(dir, 'uname');
  writeFileSync(
    uname,
    `#!/usr/bin/env bash\n[[ $1 == -s ]] && echo '${system}' || echo x86_64\n`
  );
  chmodSync(uname, 0o700);
  return spawnSync('bash', ['-c', `source "${fragment}"`], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      client: dir,
      bin: dir,
      stage: dir
    }
  });
}

test('Git Bash on Windows is pointed at the connector or WSL before any download', (t) => {
  for (const system of [
    'MINGW64_NT-10.0-26100',
    'MSYS_NT-10.0',
    'CYGWIN_NT-10.0'
  ]) {
    const run = onSystem(t, system);
    assert.equal(run.status, 1, system);
    assert.match(run.stderr, /Windows has no native Dibs CLI yet/);
    assert.match(run.stderr, /docs\/chat\.md#connect-a-workspace/);
    assert.match(run.stderr, /WSL/);
  }
});

test('any other unsupported system names the supported ones and the Windows way in', (t) => {
  const run = onSystem(t, 'FreeBSD');
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Supported platforms are macOS and Linux/);
  assert.match(run.stderr, /MCP connector/);
});
