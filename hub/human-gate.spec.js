import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { EXAMPLES, parseGate, unlinkedReference } from './human-gate.js';
import { loadPolicy, refusal } from './policy.js';

const task = {
  kind: 'task',
  what: 'Sign in.',
  when_where: 'On your laptop, about 2 minutes',
  steps: ['Open Settings.', 'Choose Sign in.'],
  done_when: 'Your name appears.'
};
const decision = {
  kind: 'decision',
  authority: 'money',
  question: 'Renew?',
  why: 'Access ends tomorrow.',
  you_do: 'nothing, just decide',
  options: [
    { label: 'Stop', outcome: 'Access ends.', recommended: true },
    { label: 'Renew', outcome: 'We pay €10.' }
  ]
};

/** @param {unknown} ask */
const issue = (ask) => ({
  issue_type: 'gate',
  await_type: 'human',
  description: 'Ad-hoc gate blocking hub-x\n\nReason: ' + JSON.stringify(ask)
});
/** @param {unknown} ask */
const reject = (ask) =>
  refusal({ require_acceptance: false }, 'issues.create', issue(ask)) ?? '';

test('every required field is named, even with optional acceptance policy off', () => {
  for (const ask of [task, decision]) {
    assert.equal(reject(ask), '');
    for (const key of Object.keys(ask)) {
      assert.ok(reject({ ...ask, [key]: undefined }).includes(key), key);
    }
    assert.match(reject({ ...ask, on_close: 'ignore' }), /on_close/);
  }
  assert.match(
    reject({ ...decision, authority: 'sequencing' }),
    /Decide ordering.*task/
  );
  assert.match(
    reject({ ...decision, question: 'Read hub-a1b?' }),
    /question .*found hub-a1b/
  );
  assert.match(
    reject({ ...decision, question: 'Read hub-segw.29?' }),
    /found hub-segw\.29/
  );
  assert.match(
    reject({ ...decision, question: 'Read https://x.test/a?' }),
    /found https:\/\/x\.test\/a/
  );
  assert.match(
    reject({ ...decision, question: 'Read it. Then go?' }),
    /found a second sentence/
  );
  // hub-eppjh: an ordinary hyphenated word is not a bead ID.
  assert.equal(
    parseGate(
      'Ad-hoc gate blocking hub-x\n\nReason: ' +
        JSON.stringify({ ...decision, question: 'Give hel a hub-only bot?' })
    ).error,
    undefined
  );
  assert.match(
    reject({
      ...decision,
      options: decision.options.map((c) => ({ ...c, outcome: '' }))
    }),
    /outcome/
  );
  for (const recommended of [true, false])
    assert.match(
      reject({
        ...decision,
        options: decision.options.map((c) => ({ ...c, recommended }))
      }),
      /exactly one/
    );
  assert.match(reject({ ...task, options: decision.options }), /options/);
  assert.match(reject({ ...task, steps: [' '] }), /steps/);
  const bad = issue('free text');
  assert.match(
    refusal({ require_acceptance: true }, 'issues.batchCreate', {
      items: [bad]
    }) ?? '',
    /kind|object/i
  );
  assert.match(
    refusal({ require_acceptance: true }, 'issues.batchApply', {
      items: [{ create: bad }]
    }) ?? '',
    /kind|object/i
  );
});

/** @param {string} error */
const exampleIn = (error) => {
  const json = error.match(/For example: --reason (\{.*\})$/)?.[1];
  assert(json, error);
  return JSON.parse(json);
};

test('a refused gate reason comes back as a corrected, valid example (hub-ngbhz)', () => {
  const sent = {
    ...decision,
    question: 'Renew the plan?',
    options: [{ label: 'Stop', outcome: 'Access ends.' }],
    extra: 1
  };
  const error = reject(sent);
  assert.match(
    error,
    /^Give the owner a complete human gate\. .*options.*extra/
  );
  const fixed = exampleIn(error);
  // The agent's valid fields stay; the failing ones come from the example.
  assert.equal(fixed.question, 'Renew the plan?');
  assert.deepEqual(fixed.options, EXAMPLES[0].options);
  assert.equal(fixed.extra, undefined);
  assert.equal(reject(fixed), '');
  // A task gets the task example; unparseable input gets the first one.
  const task_fix = exampleIn(reject({ ...task, steps: [] }));
  assert.equal(task_fix.what, task.what);
  assert.equal(reject(task_fix), '');
  const none = parseGate('not json').error ?? '';
  assert.match(none, /dibs gate create --help/);
  assert.deepEqual(exampleIn(none), EXAMPLES[0]);
});

test('the docs show the same examples the error does', async () => {
  const docs = await readFile(
    new URL('conventions.md.example', import.meta.url),
    'utf8'
  );
  for (const example of EXAMPLES)
    assert.ok(docs.includes(JSON.stringify(example)), example.kind);
});

test('the human_gate setting turns the format off or replaces it', async (t) => {
  /**
   * @param {unknown} setting - The human_gate value.
   * @param {unknown} ask - The gate reason.
   */
  const check = (setting, ask) =>
    refusal(
      /** @type {any} */ ({ require_acceptance: false, human_gate: setting }),
      'issues.create',
      issue(ask)
    ) ?? '';
  assert.equal(check(false, { anything: true }), '');
  assert.equal(check(false, 'plain words'), '');
  const own = {
    rule: 'Ask the owner plainly.',
    schema: {
      type: 'object',
      required: ['ask'],
      properties: { ask: { type: 'string', minLength: 1 } },
      additionalProperties: false
    },
    examples: [{ ask: 'Renew the subscription?' }]
  };
  assert.equal(check(own, { ask: 'Ship it?' }), '');
  // The built-in shape no longer passes; the error names the operator's rule
  // and corrects from the operator's example.
  const error = check(own, decision);
  assert.match(error, /^Ask the owner plainly\. /);
  assert.deepEqual(exampleIn(error), own.examples[0]);

  const directory = await mkdtemp(join(tmpdir(), 'gate-policy-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const file = join(directory, 'policy.json');
  await writeFile(file, JSON.stringify({ human_gate: own }));
  assert.deepEqual((await loadPolicy(file)).human_gate, own);
  await writeFile(file, JSON.stringify({ human_gate: false }));
  assert.equal((await loadPolicy(file)).human_gate, false);
  for (const bad of [
    { ...own, examples: [{ ask: '' }] },
    { ...own, schema: { type: 'nonsense' } },
    true
  ]) {
    await writeFile(file, JSON.stringify({ human_gate: bad }));
    await assert.rejects(loadPolicy(file));
  }
});

test('a new gate needs a full URL, and a stored one with a bare #number still parses', async () => {
  const base = /** @type {any} */ (EXAMPLES[1]);
  const bare = { ...base, details: ['Work merged in #401.'] };
  const stored = parseGate(JSON.stringify(bare));
  assert.equal(
    stored.error,
    undefined,
    'already-filed gates keep their meaning'
  );
  assert.match(
    unlinkedReference(stored.data) ?? '',
    /full pull request or issue URL/
  );
  assert.equal(
    unlinkedReference({
      ...base,
      steps: ['See https://github.com/org/repo/pull/401.']
    }),
    undefined
  );
  const policy = /** @type {any} */ ({});
  const create = (/** @type {unknown} */ reason) =>
    refusal(
      policy,
      'issues.create',
      {
        issue_type: 'gate',
        await_type: 'human',
        description: JSON.stringify(reason)
      },
      'desk'
    );
  assert.match(create(bare) ?? '', /full pull request or issue URL/);
});
