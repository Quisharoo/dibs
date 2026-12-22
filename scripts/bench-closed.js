import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { promisify } from 'node:util';
import { createAutomationApp } from '../hub/automation.js';
import { LOOPBACK, createGatewayServer } from '../hub/http.js';
import { createGateway } from '../hub/tools.js';

const [root, project, core, proxy] = process.argv.slice(2);
const config = root + '/config/';
const token = readFileSync(root + '/client/token', 'utf8');
const file = config + 'gateway-token';
const { hub } = JSON.parse(readFileSync(config + 'cli.json', 'utf8'));
writeFileSync(
  config + 'automation.json',
  JSON.stringify({ bench: { sha256: hub.sha256, tools: ['list'] } }),
  { flag: 'wx', mode: 0o600 }
);
const app = createAutomationApp(
  createGateway(file, project, Number(core)),
  config + 'automation.json'
);
const server = createGatewayServer(app).listen(0, LOOPBACK);
await once(server, 'listening');
const addr = server.address();
assert(addr && typeof addr === 'object');
const port = addr.port;
const after = new Date(Date.now() - 86400000).toISOString();
const params = { status: 'closed', closed_after: after, limit: 100 };
const query = new URLSearchParams({ ...params, limit: String(params.limit) });
/**
 * @param {string} port
 * @param {string} bearer */
async function page(port, bearer) {
  const response = await fetch(
    'http://' + LOOPBACK + ':' + port + '/v0/beads/issues?' + query,
    { headers: { Authorization: 'Bearer ' + bearer, 'Bd-Project-Id': project } }
  );
  assert.equal(response.status, 200);
  return (await response.json()).items;
}
async function mcp() {
  const response = await fetch('http://' + LOOPBACK + ':' + port + '/mcp', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream'
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'list', arguments: { ...params, brief: true } }
    })
  });
  const reply = await response.json();
  assert(
    !reply.error && !reply.result.isError,
    JSON.stringify(reply.error ?? reply.result.content).slice(0, 200)
  );
  return JSON.parse(reply.result.content[0].text).items;
}
/**
 * @param {string[]} extra
 * @param {string} session */
async function cli(extra, session) {
  const { stdout } = await promisify(execFile)(
    root + '/client/bdh',
    [
      'list',
      '--status',
      'closed',
      '--sort',
      'closed',
      '--limit',
      '150',
      '--json',
      ...extra
    ],
    {
      env: {
        ...process.env,
        BEADS_CALLER: 'bench',
        BEADS_CALLER_SESSION: session
      }
    }
  );
  return JSON.parse(stdout);
}
/**
 * @param {string} name
 * @param {()=>Promise<any[]>} run
 * @param {string[]} expected */
async function measure(name, run, expected) {
  const times = [];
  for (let i = 0; i < 20; i++) {
    const start = performance.now();
    const rows = await run();
    times.push(performance.now() - start);
    assert.deepEqual(
      rows.map((row) => row.id),
      expected
    );
  }
  times.sort((a, b) => a - b);
  console.log(
    name,
    'n=20 p50 / p95 ms',
    Math.round(times[9]),
    Math.round(times[18])
  );
}
try {
  const direct = readFileSync(file, 'utf8').trim();
  const corePage = () => page(core, direct);
  const gatewayPage = () => page(proxy, token);
  const reference = await corePage();
  assert.equal(reference.length, 100);
  const ids = reference.map((/** @type {{id:string}} */ row) => row.id);
  const full = () => cli(['--closed-after', '2000-01-01T00:00:00Z'], 'full');
  const recent = () => cli([], 'bounded');
  const latest = Array.from({ length: 150 }, (_, i) => 'hub-' + 6 * i);
  assert.deepEqual(await recent(), await full());
  await measure('Beads core page', corePage, ids);
  await measure('Dibs gateway page', gatewayPage, ids);
  await measure('Full history CLI', full, latest);
  await measure('Bounded CLI', recent, latest);
  await Promise.all([
    measure('Concurrent MCP', mcp, ids),
    ...Array.from({ length: 3 }, (_, i) =>
      measure('Concurrent CLI ' + (i + 1), () => cli([], 'agent-' + i), latest)
    )
  ]);
} finally {
  server.close();
  server.closeAllConnections();
}
