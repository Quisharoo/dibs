import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const launcher = fileURLToPath(new URL('compose-trial.sh', import.meta.url));

for (const state of ['ok', 'denied', 'offline', 'remote', 'missing-compose']) {
  test(`Compose trial: ${state}`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'dibs-compose-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      join(dir, 'docker'),
      `#!/bin/bash
case "$*" in
  "info")
    case "$STATE" in
      denied) echo 'permission denied' >&2; exit 1 ;;
      offline) exit 1 ;;
    esac ;;
  "compose version") [[ $STATE != missing-compose ]] ;;
  *) echo "$*" ;;
esac
`,
      { mode: 0o755 }
    );
    const result = spawnSync('bash', [launcher], {
      encoding: 'utf8',
      env: {
        PATH: dir + ':/usr/bin:/bin',
        STATE: state,
        DOCKER_HOST:
          state === 'remote' ? 'ssh://example.org' : 'unix:///tmp/docker.sock'
      }
    });
    if (state === 'ok') {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(
        result.stdout,
        'compose up --build --wait\ncompose exec -T hub dibs ready --limit 1\n'
      );
    } else {
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      if (state === 'denied')
        assert.match(result.stderr, /socket access denied/u);
    }
  });
}
