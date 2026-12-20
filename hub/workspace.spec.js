import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { prepareSessions, workspaceSessions } from './workspace.js';

test('workspace attribution stays within a grant, survives reconnects and ends at expiry or revocation', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(
    "CREATE TABLE hub_grants(actor TEXT UNIQUE); INSERT INTO hub_grants VALUES ('one'),('two')"
  );
  prepareSessions(db);
  let now = 0;
  const first = workspaceSessions(db, 'one', () => now);
  const { session_id, expires_at } = first.start();
  assert.equal(expires_at, '1970-01-02T00:00:00.000Z');
  prepareSessions(db);
  assert.equal(
    workspaceSessions(db, 'one', () => now).holder(session_id),
    first.holder(session_id)
  );
  assert.throws(
    () => workspaceSessions(db, 'two', () => now).holder(session_id),
    /Unknown/
  );
  now = Date.parse(expires_at);
  assert.throws(() => first.holder(session_id), /expired/);
  const active = first.start();
  db.exec("DELETE FROM hub_grants WHERE actor='one'");
  assert.throws(() => first.holder(active.session_id), /Unknown/);
  assert.throws(() => first.start(), /Cannot start/);
});
