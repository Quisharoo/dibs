import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('the contract run names a core that is not the hub build before it starts', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'contract-core-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'hub'));
  mkdirSync(join(dir, 'scripts/contract'), { recursive: true });
  for (const path of ['hub/prepare-core.sh', 'scripts/contract/run.sh'])
    copyFileSync(new URL('../' + path, import.meta.url), join(dir, path));
  // The first step after the check. Its status proves the run got that far.
  writeFileSync(join(dir, 'scripts/contract/offsite.sh'), 'exit 7\n');
  /** @param {string} body */
  const run = (body) => {
    const core = join(dir, 'bd');
    writeFileSync(core, '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
    return spawnSync(
      'bash',
      [join(dir, 'scripts/contract/run.sh'), core, core, 'dolt'],
      { encoding: 'utf8', env: { ...process.env, HOME: dir } }
    );
  };
  assert.equal(run('echo "bd version 1.4.0 (hub)"').status, 7);
  for (const [body, got] of [
    ['echo "bd version 1.4.2 (581c4b783)"', 'bd version 1.4.2 (581c4b783)'],
    ['echo broken >&2; exit 1', 'broken']
  ]) {
    const { status, stderr } = run(body);
    assert.equal(status, 2);
    assert(stderr.includes(`reports "${got}"`), stderr);
    assert.match(stderr, /needs "bd version 1\.4\.0 \(hub\)"/);
    assert.match(stderr, /fetch\.sh <dir> --prebuilt/);
  }
});
