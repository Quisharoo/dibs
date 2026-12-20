// The OAuth tests check grant and actor selection. Exercise the resulting
// work requests against the pinned core, including its lease checks.
import assert from 'node:assert/strict';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { createGateway, invokeTool } from '../../hub/tools.js';
import { prepareSessions, workspaceSessions } from '../../hub/workspace.js';

const [, , file, project, port] = process.argv;
const gateway = createGateway(file, project, Number(port));
const db = new DatabaseSync(':memory:');
db.exec(
  "CREATE TABLE hub_grants(actor TEXT UNIQUE); INSERT INTO hub_grants VALUES ('oauth-example')"
);
prepareSessions(db);
const sessions = workspaceSessions(db, 'oauth-example');
const first = sessions.holder(sessions.start().session_id);
const second = sessions.holder(sessions.start().session_id);
const created = await invokeTool(gateway, 'create', first, {
  title: 'MCP claim contract',
  acceptance_criteria: 'Only the holder can renew',
  labels: ['ops', 'repo:contract']
});
const id = created.id ?? created.issue.id;
const claim = await invokeTool(gateway, 'claim', first, { id });
assert.equal(claim.issue.assignee, first);
await assert.rejects(invokeTool(gateway, 'claim', second, { id }), {
  status: 409
});
await assert.rejects(invokeTool(gateway, 'heartbeat', second, { id }), {
  status: 409
});
const snapshot = await invokeTool(gateway, 'show', second, { id });
await assert.rejects(
  invokeTool(gateway, 'update', second, {
    id,
    expected_version: snapshot.revision,
    title: 'stale'
  }),
  { status: 409 }
);
await assert.rejects(invokeTool(gateway, 'close', second, { id }), {
  status: 409
});
const renewed = await invokeTool(gateway, 'heartbeat', first, { id });
assert.equal(renewed.holder, first);
await invokeTool(gateway, 'close', first, { id });
db.close();

// Household update_items can rename and close a single item atomically.
const item = await invokeTool(gateway, 'create', first, {
  title: 'Shopping',
  acceptance_criteria: 'Purchased',
  labels: ['repo:contract']
});
const target = { id: item.id ?? item.issue.id };
await gateway('update_items', first, {
  method: 'POST',
  path: '/issues:batchApply',
  body: {
    actor: first,
    items: [
      { kind: 'update', update: { target, patch: { title: 'Groceries' } } },
      { kind: 'close', close: { target, reason: 'Purchased' } }
    ]
  }
});
const closed = await invokeTool(gateway, 'show', first, target);
assert.equal(closed.title, 'Groceries');
assert.equal(closed.status, 'closed');
