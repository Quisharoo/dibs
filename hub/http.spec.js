import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { format } from 'node:util';
import { logSafe } from './http.js';

const http = new URL('http.js', import.meta.url).href;

test('a stop lets the request in flight finish, then exits (hub-ioq4p)', async () => {
  // A gateway whose one route answers after 300 ms, as a slow write would.
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import express from 'express';
       import { createGatewayServer } from ${JSON.stringify(http)};
       const app = express();
       app.get('/slow', (_q, r) => setTimeout(() => r.send('done'), 300));
       const server = createGatewayServer(app).listen(0, '127.0.0.1', () =>
         console.log(server.address().port));`
    ],
    { cwd: new URL('.', import.meta.url), stdio: ['ignore', 'pipe', 'inherit'] }
  );
  const [chunk] = await once(child.stdout, 'data');
  const port = Number(String(chunk).trim());
  const reply = fetch(`http://127.0.0.1:${port}/slow`);
  await new Promise((resolve) => setTimeout(resolve, 50));
  child.kill('SIGTERM');
  const response = await reply;
  assert.equal(await response.text(), 'done');
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
});

test('a logged path or reason cannot add fields or lines', () => {
  assert.equal(logSafe('/mcp'), '/mcp');
  assert.equal(logSafe('a b\nstatus=200'), 'a_b_status_200');
  assert.equal(logSafe('x'.repeat(500)).length, 160);
});

test('every 401 is logged with whether a bearer came (hub-d3xqb)', async (t) => {
  const { createGatewayApp, createGatewayServer } = await import('./http.js');
  const app = createGatewayApp();
  app.use((_request, response) => response.sendStatus(401));
  const server = createGatewayServer(app).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  /** @type {string[]} */
  const lines = [];
  t.mock.method(console, 'info', (/** @type {unknown[]} */ ...args) => {
    lines.push(format(...args));
  });
  const address = /** @type {import('node:net').AddressInfo} */ (
    server.address()
  );
  const base = `http://127.0.0.1:${address.port}/context`;
  await fetch(base);
  await fetch(base, { headers: { Authorization: 'Bearer nope' } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(
    lines.some((line) => line.endsWith(' reason=no_bearer')),
    lines.join('\n')
  );
  assert.ok(
    lines.some((line) => line.endsWith(' reason=bearer_rejected')),
    lines.join('\n')
  );
});
