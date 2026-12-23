import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { docBlocks, repoDocBlocks } from './doc-commands.js';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');

test('a marked prompt block yields its inline dibs commands in order', () => {
  const text = [
    'Intro `dibs ready` not marked.',
    '',
    '<!-- doc-test -->',
    '',
    '```text',
    '1. Run `dibs conventions` and follow it.',
    '2. Run `dibs create "A" --silent -l personal --acceptance "B"`.',
    '```'
  ].join('\n');
  assert.deepEqual(docBlocks(text, 'x.md'), [
    {
      file: 'x.md',
      line: 3,
      commands: [
        'dibs conventions',
        'dibs create "A" --silent -l personal --acceptance "B"'
      ]
    }
  ]);
});

test('a marked paragraph stops at the blank line', () => {
  const text =
    '<!-- doc-test -->\nClaim with `dibs update <id> --claim`.\n\nNot `dibs ready`.';
  assert.deepEqual(docBlocks(text, 'x.md')[0].commands, [
    'dibs update <id> --claim'
  ]);
});

test('a marked shell block runs each command line', () => {
  const text =
    '<!-- doc-test -->\n```sh\n# setup\ndibs ready \\\n  --limit 1\n\ndibs show x\n```';
  assert.deepEqual(docBlocks(text, 'x.md')[0].commands, [
    'dibs ready    --limit 1',
    'dibs show x'
  ]);
});

test('a marked heading covers its section and expands <JSON> with its examples', () => {
  const text = [
    '<!-- doc-test -->',
    '## Gates',
    "Run `dibs gate create --blocks <id> --reason '<JSON>'`.",
    '',
    '- `{"kind":"task"}`',
    '- `{"kind":"decision"}`',
    '## Next',
    '`dibs ready`'
  ].join('\n');
  assert.deepEqual(docBlocks(text, 'x.md')[0].commands, [
    `dibs gate create --blocks <id> --reason '{"kind":"task"}'`,
    `dibs gate create --blocks <id> --reason '{"kind":"decision"}'`
  ]);
});

test('a marker over a block with no dibs command is an error, not a silent pass', () => {
  assert.throws(
    () => docBlocks('<!-- doc-test -->\nJust prose.', 'x.md'),
    /x\.md:1: .*no dibs command/
  );
  assert.throws(
    () => docBlocks('text\n<!-- doc-test -->\n', 'x.md'),
    /x\.md:2: .*marks nothing/
  );
});

// scripts/contract/docs.js runs what is marked. Losing a marker would quietly
// stop testing the flow every new agent is told to run.
test('the docs mark the create, ready, claim, close and gate flow', async () => {
  const commands = (await repoDocBlocks(repo)).map(
    (block) => `${block.file}: ${block.commands.join(' | ')}`
  );
  const marked = (/** @type {string} */ file, /** @type {RegExp} */ pattern) =>
    assert.ok(
      commands.some(
        (line) => line.startsWith(`${file}:`) && pattern.test(line)
      ),
      `${file} should mark (<!-- doc-test -->) a block with ${pattern}. Marked:\n${commands.join('\n')}`
    );
  marked('docs/core-setup.md', /task=\$\(dibs create/);
  marked('docs/core-setup.md', /BEADS_CALLER_SESSION=a.*dibs update/);
  marked('docs/core-setup.md', /BEADS_CALLER_SESSION=b.*dibs update/);
  marked('docs/core-setup.md', /dibs show .*holderMatches/);
  marked('docs/quickstart.md', /dibs create .*--silent/);
  marked('docs/quickstart.md', /dibs ready/);
  marked('docs/quickstart.md', /dibs update <id> --claim/);
  marked('docs/quickstart.md', /dibs close <id>/);
  marked('docs/client.md', /dibs update <id> --claim/);
  marked('docs/client.md', /dibs close <id>/);
  marked('hub/conventions.md.example', /dibs gate create .*"kind":"decision"/);
  marked('hub/conventions.md.example', /dibs gate create .*"kind":"task"/);
});
