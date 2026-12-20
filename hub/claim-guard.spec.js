import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ClaimConflict, guardClaim } from './claim-guard.js';

/** @param {Record<string, unknown>} row */
const reader = (row) => async () => ({ id: 'job-1', revision: '7', ...row });

test('the holder reopening its own claim also clears the holder', async () => {
  const body = { actor: 'desk/shell/a', patch: { status: 'open' } };
  await guardClaim(
    '/issues/job-1',
    body,
    reader({ status: 'in_progress', assignee: 'desk/shell/a' })
  );
  assert.deepEqual(body.patch, { status: 'open', assignee: '' });
  assert.equal(
    /** @type {Record<string, unknown>} */ (body).expected_assignee,
    'desk/shell/a'
  );
});

test('the same reopen inside a batch clears the holder too', async () => {
  const update = { target: { id: 'job-1' }, patch: { status: 'open' } };
  await guardClaim(
    '/issues:batchApply',
    { actor: 'desk/shell/a', items: [{ update }] },
    reader({ status: 'in_progress', assignee: 'desk/shell/a' })
  );
  assert.equal(
    /** @type {Record<string, unknown>} */ (update.patch).assignee,
    ''
  );
});

test('other edits keep the holder, and another session is still refused', async () => {
  for (const patch of [
    { status: 'blocked' },
    { title: 'x' },
    { status: 'open', assignee: 'desk/shell/a' }
  ]) {
    const body = { actor: 'desk/shell/a', patch: { ...patch } };
    await guardClaim(
      '/issues/job-1',
      body,
      reader({ status: 'in_progress', assignee: 'desk/shell/a' })
    );
    assert.deepEqual(body.patch, patch);
  }
  const unheld = { actor: 'desk/shell/a', patch: { status: 'open' } };
  await guardClaim('/issues/job-1', unheld, reader({ status: 'open' }));
  assert.deepEqual(unheld.patch, { status: 'open' });
  await assert.rejects(
    guardClaim(
      '/issues/job-1',
      { actor: 'desk/shell/b', patch: { status: 'open' } },
      reader({ status: 'in_progress', assignee: 'desk/shell/a' })
    ),
    ClaimConflict
  );
});
