import assert from 'node:assert/strict';
import test from 'node:test';
import { inheritLabels } from './inherit-labels.js';

/** @typedef {Record<string, any>} Body */
const epic = { id: 'hub-e', labels: ['dispatch', 'repo:dibs', 'ops'] };
/** @param {string} id */
const read = async (id) => {
  assert.equal(id, 'hub-e');
  return epic;
};

test('a child under a dispatch parent copies every label but dispatch', async () => {
  for (const link of [
    { parent: 'hub-e' },
    { dependencies: [{ target_id: 'hub-e', type: 'parent-child' }] }
  ]) {
    /** @type {Body} */
    const input = { title: 'child', inherit_labels_from_parent: true, ...link };
    await inheritLabels('issues.create', input, read);
    assert.deepEqual(input.labels, ['repo:dibs', 'ops']);
    assert.equal(input.inherit_labels_from_parent, false);
  }
});

test('an explicit dispatch label is kept with the copied ones', async () => {
  const input = {
    parent: 'hub-e',
    labels: ['dispatch'],
    inherit_labels_from_parent: true
  };
  await inheritLabels('issues.create', input, read);
  assert.deepEqual(input.labels, ['dispatch', 'repo:dibs', 'ops']);
});

test('a child copies none of the policy dispatch labels', async () => {
  /** @type {Body} */
  const input = { parent: 'p', inherit_labels_from_parent: true };
  const parent = async () => ({ labels: ['ci-review', 'dispatch', 'ops'] });
  await inheritLabels('issues.create', input, parent, ['ci-review']);
  assert.deepEqual(input.labels, ['ops']);
});

test('batch creates get the same treatment; other writes pass untouched', async () => {
  /** @type {{items: Body[]}} */
  const batch = {
    items: [{ parent: 'hub-e', inherit_labels_from_parent: true }]
  };
  await inheritLabels('issues.batchCreate', batch, read);
  assert.deepEqual(batch.items[0].labels, ['repo:dibs', 'ops']);
  /** @type {{items: {create: Body}[]}} */
  const apply = {
    items: [{ create: { parent: 'hub-e', inherit_labels_from_parent: true } }]
  };
  await inheritLabels('issues.batchApply', apply, read);
  assert.deepEqual(apply.items[0].create.labels, ['repo:dibs', 'ops']);

  const refuse = async () => assert.fail('no parent read');
  const plain = { parent: 'hub-e', labels: ['x'] };
  await inheritLabels('issues.create', plain, refuse);
  assert.deepEqual(plain, { parent: 'hub-e', labels: ['x'] });
  const update = { patch: { inherit_labels_from_parent: true } };
  await inheritLabels('issues.update', update, refuse);
  assert.equal(update.patch.inherit_labels_from_parent, true);
});
