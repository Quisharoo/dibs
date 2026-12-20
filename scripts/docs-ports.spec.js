import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PORTS } from '../hub/ports.js';

const FIX =
  'One owner per decision: hub/ports.js owns every hub port, so name that port here.';
/** @param {string} name */
const read = (name) =>
  readFileSync(new URL('../docs/' + name, import.meta.url), 'utf8');

test('the docs name only loopback ports a hub listener owns', () => {
  assert.ok(
    read('beads-hub.md').includes(`127.0.0.1:${PORTS.workflow_webhook}`),
    `docs/beads-hub.md must route the webhook receiver to its port. ${FIX}`
  );
  /** @type {Set<number>} */
  const known = new Set(Object.values(PORTS));
  for (const doc of ['client.md', 'beads-hub.md', 'core-setup.md'])
    for (const match of read(doc).matchAll(/127\.0\.0\.1:(18\d{3})\b/g))
      assert.ok(
        known.has(Number(match[1])),
        `docs/${doc} names loopback port ${match[1]}, which no listener owns. ${FIX}`
      );
});
