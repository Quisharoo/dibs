import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { LOOPBACK, createGatewayApp, createGatewayServer } from './http.js';
import { stampRelease } from './installer-fixture.js';

test('one cloud hook verifies successive installers and a rollback, rejecting tampering and replay before Bash', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dibs-proof-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const key = join(root, 'signing.pem');
  const rotate = () =>
    writeFile(
      key,
      generateKeyPairSync('ed25519').privateKey.export({
        format: 'pem',
        type: 'pkcs8'
      }),
      { mode: 0o600 }
    );
  await rotate();
  /** @param {string} version */
  async function release(version, stage = false) {
    const dir = join(root, version);
    const { setupSource, hub, assets } = await stampRelease(dir, {
      key,
      stage,
      installer: `echo ${version} > "$HOME/ran"\n`
    });
    const hook = execFileSync(
      process.execPath,
      [setupSource, 'print-cloud-hook'],
      { encoding: 'utf8' }
    );
    /** @type {typeof import('./enroll.js')} */
    const { enrollment } = await import(join(hub, 'enroll.js'));
    const app = enrollment(createGatewayApp(), dir, 'workspace', {
      host: 'hub.example.test',
      owner: 'operator@example.test'
    });
    const server = createGatewayServer(app).listen(0, LOOPBACK);
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
    await once(server, 'listening');
    const address = server.address();
    assert(address && typeof address === 'object');
    return {
      hook,
      assets,
      url: 'http://' + LOOPBACK + ':' + address.port + '/install/v2'
    };
  }
  const stage = await release('stage', true);
  const a = await release('first');
  const b = await release('second');
  assert.equal(
    a.hook,
    b.hook,
    'Generate stable hook bytes from the signing pin, not the client version.'
  );
  assert.notEqual(stage.hook, a.hook);
  await rotate();
  const foreign = await release('foreign');
  assert.notEqual(foreign.hook, a.hook);
  const hook = join(root, 'bootstrap.py');
  await writeFile(hook, a.hook);
  const curl = execFileSync('which', ['curl'], { encoding: 'utf8' }).trim();
  const bin = join(root, 'bin');
  await mkdir(bin);
  await writeFile(
    join(bin, 'curl'),
    `#!/bin/bash
set -eu
[[ ! \${BEADS_CLOUD_TOKEN+x} ]]
if [[ $MODE == replay ]]; then cat "$HOME/previous"; exit; fi
"$CURL" --noproxy '*' -fsS "$URL?nonce=\${!##*nonce=}" > "$HOME/previous"
if [[ $MODE == tamper ]]; then sed 's/echo second/echo tampered/' "$HOME/previous"
else cat "$HOME/previous"; fi
`,
    { mode: 0o700 }
  );
  /** @param {string} url */
  async function run(url, mode = 'ok') {
    const marker = join(root, 'ran');
    await rm(marker, { force: true });
    await promisify(execFile)('python3', ['-I', hook, '--install'], {
      env: {
        HOME: root,
        PATH: bin + ':' + process.env.PATH,
        CURL: curl,
        URL: url,
        MODE: mode,
        BEADS_HUB_HOST: 'hub.example.test',
        BEADS_CLOUD_TOKEN: randomBytes(32).toString('hex')
      }
    });
    return readFile(marker, 'utf8').catch((error) => {
      assert.equal(error.code, 'ENOENT');
      return null;
    });
  }
  assert.equal(await run(stage.url), 'stage\n');
  assert.equal(await run(a.url), 'first\n');
  assert.equal(await run(b.url), 'second\n');
  assert.equal(await run(b.url, 'replay'), null);
  assert.equal(await run(b.url, 'tamper'), null);
  assert.equal(await run(foreign.url), null);
  assert.equal(await run(a.url), 'first\n');
  assert.equal((await fetch(a.url + '?nonce=bad')).status, 400);
  await writeFile(join(a.assets, 'install.sh'), 'echo changed');
  assert.equal((await fetch(a.url + '?nonce=' + 'a'.repeat(64))).status, 503);
});
