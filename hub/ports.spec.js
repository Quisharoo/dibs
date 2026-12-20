import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PORTS } from './ports.js';

const FIX =
  'One owner per decision: give each hub listener its own port in hub/ports.js and read it from there.';
/** @param {string} path */
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
/** @param {string} text */
const loopbackPorts = (text) =>
  [...text.matchAll(/127\.0\.0\.1[: ](?:-P )?(18\d{3})\b/g)].map((m) =>
    Number(m[1])
  );

test('no two hub listeners share a port', () => {
  const owners = new Map();
  for (const [name, port] of Object.entries(PORTS)) {
    assert.ok(
      !owners.has(port),
      `${name} and ${owners.get(port)} both listen on ${port}, so only one can start. ${FIX}`
    );
    assert.ok(
      port < 18200 || port > 18299,
      `${name} uses ${port}, inside the range reserved for spaces. ${FIX}`
    );
    owners.set(port, name);
  }
});

test('each unit binds the port its listener owns', () => {
  const units = {
    'beads-hub-dolt.service': PORTS.dolt,
    'beads-hub-core.service': PORTS.core,
    'beads-hub-household.service': PORTS.legacyItems
  };
  const dir = new URL('units/', import.meta.url);
  for (const name of readdirSync(dir)) {
    const found = loopbackPorts(readFileSync(new URL(name, dir), 'utf8'));
    if (name in units)
      assert.deepEqual(
        found,
        [units[/** @type {keyof typeof units} */ (name)]],
        `${name} must bind its own port. ${FIX}`
      );
    else
      assert.deepEqual(
        found,
        [],
        `${name} names a port that hub/ports.spec.js does not check. ${FIX}`
      );
  }
});

test('the ops webhook receiver binds the port the list gives it', () => {
  const port = execFileSync(
    'python3',
    ['-c', 'import workflow_webhook; print(workflow_webhook.PORT)'],
    {
      cwd: fileURLToPath(new URL('../ops/', import.meta.url)),
      encoding: 'utf8'
    }
  );
  assert.equal(
    Number(port),
    PORTS.workflow_webhook,
    `ops/workflow_webhook.py PORT differs from hub/ports.js. ${FIX}`
  );
});

// A deployed release carries only hub, ops, scripts and docs/client.md, and
// deploy runs these specs inside it. scripts/docs-ports.spec.js holds the
// other docs.
test('the tunnel example and the client guide route to the reader port', () => {
  const reader = `127.0.0.1:${PORTS.cloud_read}`;
  assert.deepEqual(
    loopbackPorts(read('cloud-tunnel.yml.example')),
    [PORTS.cloud_read],
    `The tunnel example must route only to the assigned task reader. ${FIX}`
  );
  assert.ok(
    read('../docs/client.md').includes(reader),
    `docs/client.md must route the assigned task reader to ${reader}. ${FIX}`
  );
});
