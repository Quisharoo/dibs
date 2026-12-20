import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const scanner = fileURLToPath(new URL('scan-secrets.js', import.meta.url));

test('skips nested repositories and still scans untracked files', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'scan-secrets-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', '--template='], { cwd });
  execFileSync('git', ['init', '-q', '--template=', 'nested'], { cwd });
  const scan = () =>
    spawnSync(process.execPath, [scanner], { cwd, encoding: 'utf8' });

  const clean = scan();
  assert.equal(clean.status, 0, clean.stderr);

  writeFileSync(join(cwd, 'untracked.txt'), 'TOKEN=example');
  const flagged = scan();
  assert.equal(flagged.status, 1);
  assert.match(flagged.stderr, /untracked\.txt:1: credential assignment/);
});
