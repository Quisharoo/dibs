import assert from 'node:assert/strict';
import test from 'node:test';
import { acceptanceSection, liftAcceptance } from './lift-acceptance.js';
import { refusal } from './policy.js';

/** @typedef {Record<string, any>} Body */
const policy = /** @type {any} */ ({ require_acceptance: true });
const described = [
  '## Steps to Reproduce',
  'Run it.',
  '',
  '## Acceptance Criteria',
  'It starts.',
  '### Detail',
  'Still part of it.',
  '',
  '## Notes',
  'Not part of it.'
].join('\n');

test('a section-only create passes the policy with the section as its field', () => {
  /** @type {Body} */
  const input = { title: 'bug', issue_type: 'bug', description: described };
  assert.ok(refusal(policy, 'issues.create', structuredClone(input)));
  liftAcceptance('issues.create', input);
  assert.equal(
    input.acceptance_criteria,
    'It starts.\n### Detail\nStill part of it.'
  );
  assert.equal(input.description, described);
  assert.equal(refusal(policy, 'issues.create', input), undefined);
});

test('a create with neither the field nor the section is still refused', () => {
  /** @type {Body} */
  const input = {
    title: 'bug',
    description: '## Acceptance Criteria\n\n## Notes\nx'
  };
  liftAcceptance('issues.create', input);
  assert.equal(input.acceptance_criteria, undefined);
  assert.match(
    refusal(policy, 'issues.create', input) ?? '',
    /acceptance criteria/
  );
});

test('a field the caller passed wins, and batch items are lifted too', () => {
  /** @type {Body} */
  const input = {
    items: [
      { title: 'a', description: described, acceptance_criteria: 'Mine.' },
      { title: 'b', description: described }
    ]
  };
  liftAcceptance('issues.batchCreate', input);
  assert.equal(input.items[0].acceptance_criteria, 'Mine.');
  assert.equal(
    input.items[1].acceptance_criteria,
    acceptanceSection(described)
  );
});

test('updates are left alone', () => {
  /** @type {Body} */
  const input = { id: 'hub-1', patch: { description: described } };
  liftAcceptance('issues.update', input);
  assert.equal(input.patch.acceptance_criteria, undefined);
});
