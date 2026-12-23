import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { docFiles } from './doc-commands.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (/** @type {string} */ file) => readFile(join(root, file), 'utf8');

test('reference blocks stay attached to their guides', async () => {
  for (const [file, names] of Object.entries({
    'beads-hub': ['ports'],
    'core-setup': ['timers'],
    quickstart: ['undo'],
    client: ['undo', 'callers']
  })) {
    const doc = await read('docs/' + file + '.md');
    for (const name of names) {
      const parts = doc.split('<!-- generated:' + name + ' -->\n');
      assert.equal(parts.length, 2, file + ' needs one generated ' + name);
      assert.ok(parts[1].includes('<!-- /generated:' + name + ' -->'));
    }
  }
});

// Append retired names here in the PR that removes them.
const retired = [
  'channels.json',
  'channels',
  'push notifications',
  'two approvers',
  'gate-alerts',
  'Telegram',
  'Matrix',
  'grant-release',
  '/household/mcp',
  '/household/tools',
  'flow_mode'
];
const docs = [join(root, 'README.md'), ...(await docFiles(root))];
test('removed features stay out of the documentation', async () => {
  for (const file of docs) {
    const text = (await readFile(file, 'utf8'))
      .toLowerCase()
      .replace(/\s+/g, ' ');
    const words = new Set(text.split(/[^a-z0-9_]+/));
    for (const term of retired) {
      const name = term.toLowerCase();
      assert.ok(
        !(name === 'flow_mode' ? words.has(name) : text.includes(name)),
        file + ' mentions retired ' + term
      );
    }
  }
});

test('docs use the pinned Beads, Dolt and Go versions', async () => {
  const client = await read('scripts/install-binary.sh');
  const core = await read('hub/prepare-core.sh');
  const deploy = await read('hub/deploy.sh');
  const bd = client
    .split('gastownhall/beads/releases/download/v')[1]
    .split('/')[0];
  const hub = core.split("'bd version ")[1].split(' (hub)')[0];
  const go = core.split('GOTOOLCHAIN=go')[1].split(' ')[0];
  const dolt = deploy.split("'dolt version ")[1].split("'")[0];
  for (const file of docs) {
    const doc = await readFile(file, 'utf8');
    for (const match of doc.matchAll(
      /(?<![\d.])(go\s*|v)?(\d+\.\d+\.\d+(?:-[\w.-]+)?)(?!\d|\.\d)/gi
    )) {
      const version = match[2];
      // Dibs release examples describe its own semver policy and tags.
      if (
        file.endsWith('/releasing.md') &&
        ['0.2.0', '0.1.1', '1.0.0'].includes(version)
      )
        continue;
      if (file.endsWith('/beads-hub.md') && match[0] === 'v0.1.0') continue;
      const expected = match[1]?.toLowerCase().startsWith('go')
        ? go
        : version.startsWith('2.')
          ? dolt
          : version === hub
            ? hub
            : bd;
      assert.equal(
        version,
        expected,
        file + ' names ' + match[0] + ', expected ' + expected
      );
    }
  }
});
