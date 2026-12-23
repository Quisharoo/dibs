// The OAuth tests check grant and actor selection. Exercise the resulting
// work requests against the pinned core, including its lease checks.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { registerSpaces } from '../../hub/connector.js';
import {
  LOOPBACK,
  createGatewayApp,
  createGatewayServer
} from '../../hub/http.js';
import { serveMcp } from '../../hub/mcp.js';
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
const { session_id } = sessions.start();
const first = sessions.holder(session_id);
const other = sessions.start();
const second = sessions.holder(other.session_id);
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
// Drive the connector's actual update and readback against the claimed row.
const app = createGatewayApp();
const tools = ['show', 'update', 'unclaim', 'defer', 'undefer'];
app.post('/mcp', (req, res) =>
  serveMcp(req, res, (server) =>
    registerSpaces(
      server,
      [{ name: 'work', tools, gateway }],
      'oauth-example',
      { work: tools },
      sessions
    )
  )
);
const server = createGatewayServer(app).listen(0, LOOPBACK);
await once(server, 'listening');
try {
  const call = async (name, args) => {
    const response = await globalThis.fetch(
      'http://' + LOOPBACK + ':' + server.address().port + '/mcp',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream'
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args }
        })
      }
    );
    const { result } = await response.json();
    return result;
  };
  const update = {
    id,
    session_id,
    expected_version: snapshot.revision,
    acceptance_criteria: 'Only the holder can renew the lease'
  };
  const denied = await call('work__update', {
    ...update,
    session_id: other.session_id
  });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /Claim changed/);
  const edited = await call('work__update', update);
  assert.ok(!edited.isError, edited.content[0].text);
  const stale = await call('work__update', {
    ...update,
    acceptance_criteria: 'Stale correction'
  });
  assert.equal(stale.isError, true);
  assert.match(stale.content[0].text, /HTTP 409/);
  const shown = JSON.parse((await call('work__show', { id })).content[0].text);
  assert.equal(shown.acceptance_criteria, update.acceptance_criteria);
  assert.notEqual(shown.revision, snapshot.revision);
  assert.equal(shown.assignee, first);
  const legacy = await call('work__update', {
    id,
    session_id,
    expected_version: shown.revision,
    title: 'Legacy title edit'
  });
  assert.ok(!legacy.isError, legacy.content[0].text);
  const after = JSON.parse((await call('work__show', { id })).content[0].text);
  assert.equal(after.acceptance_criteria, update.acceptance_criteria);
  assert.equal(after.title, 'Legacy title edit');
  const foreign = await call('work__unclaim', {
    id,
    session_id: other.session_id
  });
  assert.equal(foreign.isError, true);
  assert.match(foreign.content[0].text, /HTTP 409/);
  const renewed = await invokeTool(gateway, 'heartbeat', first, { id });
  assert.equal(renewed.holder, first);
  for (const [action, status] of [
    ['unclaim', 'open'],
    ['defer', 'deferred'],
    ['undefer', 'open']
  ]) {
    const result = await call('work__' + action, { id, session_id });
    assert.ok(!result.isError, result.content[0].text);
    const row = JSON.parse((await call('work__show', { id })).content[0].text);
    assert.equal(row.status, status);
    assert(!row.assignee);
  }
} finally {
  server.close();
}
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
