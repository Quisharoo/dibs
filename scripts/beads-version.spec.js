import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (/** @type {string} */ path) =>
  readFileSync(new URL('../' + path, import.meta.url), 'utf8');

// hub/prepare-core.sh owns the hub's Beads version (core and the stock
// maintenance binary). scripts/install-binary.sh owns the client's, which can
// move first when only the client changes. The self-check names that pair.
test('every Beads version pin matches its owner', () => {
  const owner = read('hub/prepare-core.sh').match(
    /main\.Version=(\d+\.\d+\.\d+)/
  )?.[1];
  assert.ok(owner, 'hub/prepare-core.sh no longer sets main.Version');
  const client = read('scripts/install-binary.sh').match(
    /releases\/download\/v(\d+\.\d+\.\d+)\//
  )?.[1];
  assert.ok(client, 'scripts/install-binary.sh no longer names a release');
  const escaped = (/** @type {string} */ version) =>
    version.replaceAll('.', '\\.');
  const pins = {
    'hub/deploy.sh (stock bd check)': read('hub/deploy.sh').includes(
      'version\\ ' + escaped(owner)
    ),
    'scripts/install-binary.sh (client accept)': read(
      'scripts/install-binary.sh'
    ).includes('version\\ ' + escaped(client)),
    'scripts/install-binary.sh (client download)': read(
      'scripts/install-binary.sh'
    ).includes('beads_' + client + '_'),
    'scripts/install-wrapper.sh (self-check)': read(
      'scripts/install-wrapper.sh'
    ).includes(`$core != ${owner} || $version != ${client}`)
  };
  const stale = Object.entries(pins)
    .filter(([, ok]) => !ok)
    .map(([where]) => where);
  assert.deepEqual(
    stale,
    [],
    `Set Beads ${owner} (hub) or ${client} (client) in: ${stale.join(', ')}`
  );
});
