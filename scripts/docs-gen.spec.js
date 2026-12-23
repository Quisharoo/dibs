import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { generate, workQueueOnly } from './docs-gen.js';

const repo = fileURLToPath(new URL('..', import.meta.url));

/** A copy of the files the generators and docs read. */
async function copy() {
  const root = await mkdtemp(join(tmpdir(), 'docs-gen-'));
  for (const path of [
    'README.md',
    'docs',
    'hub/units',
    'scripts/beads-attribution.py',
    'scripts/install-wrapper.sh'
  ])
    await cp(join(repo, path), join(root, path), { recursive: true });
  return root;
}

test('the committed docs match their sources', async () => {
  assert.deepEqual(await generate(repo, { check: true }), []);
});

test('a unit ceiling change fails the check until the docs are regenerated', async (t) => {
  const root = await copy();
  t.after(() => rm(root, { recursive: true, force: true }));
  const unit = join(root, 'hub/units/beads-hub-dolt.service');
  const text = await readFile(unit, 'utf8');
  assert.match(text, /^MemoryMax=768M$/m);
  await writeFile(unit, text.replace(/^MemoryMax=768M$/m, 'MemoryMax=512M'));

  assert.deepEqual(await generate(root, { check: true }), [
    { file: 'docs/core-setup.md', names: ['unit-resources'] }
  ]);
  // The check never writes.
  assert.deepEqual(await generate(root, { check: true }), [
    { file: 'docs/core-setup.md', names: ['unit-resources'] }
  ]);

  await generate(root);
  assert.deepEqual(await generate(root, { check: true }), []);
  const doc = await readFile(join(root, 'docs/core-setup.md'), 'utf8');
  assert.match(doc, /`beads-hub-dolt\.service` +\| +512M \|/);
  assert.match(doc, /add up to 896 MiB of that\s+1152 MiB/);
});

test('the command line check names the stale block and the fix', async (t) => {
  const root = await copy();
  t.after(() => rm(root, { recursive: true, force: true }));
  const timer = join(root, 'hub/units/beads-hub-reclaim.timer');
  await writeFile(
    timer,
    (await readFile(timer, 'utf8')).replace(
      'OnUnitInactiveSec=2min',
      'OnUnitInactiveSec=3min'
    )
  );
  const run = spawnSync(
    process.execPath,
    [join(repo, 'scripts/docs-gen.js'), '--check', '--root', root],
    { encoding: 'utf8' }
  );
  assert.equal(run.status, 1);
  assert.match(run.stderr, /docs\/core-setup\.md: generated block timers /);
  assert.match(run.stderr, /Run `node scripts\/docs-gen\.js`/);
});

test('an unknown block name is refused with the known ones', async (t) => {
  const root = await copy();
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, 'docs/weekly.md'),
    '<!-- generated:nope -->\n<!-- /generated:nope -->\n'
  );
  await assert.rejects(
    generate(root, { check: true }),
    /generated:nope .*unit-resources, timers, space-refused/
  );
});

test('the refused space commands come from the wrapper constant', async () => {
  const names = await workQueueOnly(repo);
  assert.ok(names.includes('health') && names.includes('unclaim'));
  const doc = await readFile(join(repo, 'docs/client.md'), 'utf8');
  for (const name of names) assert.ok(doc.includes('`' + name + '`'), name);
});

test('handoff-wake.json fields come from the schema, each with a description', async () => {
  const { configSchema } = await import('../hub/handoff-wake.js');
  const schema = /** @type {any} */ (configSchema());
  const docs = await readFile(join(repo, 'docs/beads-hub.md'), 'utf8');
  const { properties } = schema.properties.targets.items;
  for (const [name, field] of Object.entries(properties)) {
    assert.ok(field.description, `${name} needs a .describe()`);
    assert.ok(docs.includes(`| \`${name}\``), `${name} missing from docs`);
  }
});

test('every handoff-wake.json example in the docs parses with the schema', async () => {
  const { config } = await import('../hub/handoff-wake.js');
  const docs = await readFile(join(repo, 'docs/beads-hub.md'), 'utf8');
  const start = docs.indexOf('## Wake an agent for its handoffs');
  const section = docs.slice(start, docs.indexOf('\n## ', start + 1));
  const examples = [...section.matchAll(/```json\n([\s\S]*?)```/g)].map(
    (m) => m[1]
  );
  assert.ok(examples.length > 0, 'the wake section lost its examples');
  for (const example of examples) {
    const parsed = config.safeParse(JSON.parse(example));
    assert.ok(
      parsed.success,
      `docs/beads-hub.md has a handoff-wake.json example the schema in hub/handoff-wake.js rejects. Every fact has one owner: fix the example to match the schema.\n${example}\n${parsed.error?.message}`
    );
  }
});

/**
 * Run the owner-key step from a core-setup.md text in an empty directory.
 *
 * @param {import('node:test').TestContext} t
 * @param {string} setup
 */
async function runOwnerKeyStep(t, setup) {
  const at = setup.indexOf('**Proxy:** make an owner key');
  assert.ok(at > 0, 'core-setup.md lost its owner-key step');
  const block = setup.slice(at).match(/```sh\n([\s\S]*?)```/);
  assert.ok(block, 'the owner-key step has no sh block');
  const dir = await mkdtemp(join(tmpdir(), 'owner-key-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const run = spawnSync('bash', ['-c', block[1].replace(/^ {3}/gm, '')], {
    cwd: dir,
    encoding: 'utf8'
  });
  return { run, dir };
}

test('the documented owner-key step writes the key to a file and prints nothing', async (t) => {
  const setup = await readFile(join(repo, 'docs/core-setup.md'), 'utf8');
  const { run, dir } = await runOwnerKeyStep(t, setup);
  assert.equal(run.status, 0, run.stderr);
  // An agent running the step sees its output, so the key must not be in it.
  assert.equal(
    run.stdout,
    '',
    'docs/core-setup.md: the owner-key step prints output. An agent running setup would see the key; write it to the owner-key file only.'
  );
  const key = (await readFile(join(dir, 'owner-key'), 'utf8')).trim();
  assert.equal((await stat(join(dir, 'owner-key'))).mode & 0o777, 0o600);
  assert.match(key, /^[0-9a-f]{64}$/);
  const enroll = JSON.parse(await readFile(join(dir, 'enroll.json'), 'utf8'));
  assert.equal(
    enroll.owner_key_sha256,
    createHash('sha256').update(key).digest('hex')
  );
});

test('an owner-key step that echoes the key is caught', async (t) => {
  const setup = (
    await readFile(join(repo, 'docs/core-setup.md'), 'utf8')
  ).replace(
    'key=$(openssl rand -hex 32);',
    'key=$(openssl rand -hex 32); echo "$key";'
  );
  const { run } = await runOwnerKeyStep(t, setup);
  assert.notEqual(run.stdout, '');
});

test('the timer reference distinguishes signer setup from unconditional jobs', async () => {
  const doc = await readFile(join(repo, 'docs/core-setup.md'), 'utf8');
  assert.match(
    doc,
    /beads-hub-autodeploy\.timer.*BEADS_DEPLOY_GNUPGHOME.*BEADS_DEPLOY_ALLOWED_SIGNERS/
  );
});
