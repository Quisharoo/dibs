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
    'beads-hub-household.service': PORTS.household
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

test('the tunnel example and the docs route to registered ports', () => {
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
  assert.ok(
    read('../docs/beads-hub.md').includes(
      `127.0.0.1:${PORTS.workflow_webhook}`
    ),
    `docs/beads-hub.md must route the webhook receiver to its port. ${FIX}`
  );
  /** @type {Set<number>} */
  const known = new Set(Object.values(PORTS));
  for (const doc of ['client.md', 'beads-hub.md', 'core-setup.md'])
    for (const port of loopbackPorts(read('../docs/' + doc)))
      assert.ok(
        known.has(port),
        `docs/${doc} names loopback port ${port}, which no listener owns. ${FIX}`
      );
});
