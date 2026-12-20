import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import { cloudReader } from './cloud-read.js';
import { createGateway, invokeTool } from './tools.js';

const [work, project, port] = process.argv.slice(2);
const gateway = createGateway(
  join(work, 'config/gateway-token'),
  project,
  Number(port)
);
const created = await invokeTool(gateway, 'create', 'contract', {
  title: 'Cloud read contract',
  acceptance_criteria: 'Read this assigned task',
  labels: ['ops', 'repo:contract']
});
const row = z.object({ id: z.string() });
const id = z
  .union([row, z.object({ issue: row }).transform((v) => v.issue)])
  .parse(created).id;
const pair = await generateKeyPair('ES256');
const jwk = await exportJWK(pair.publicKey);
let policy = '';
const reader = cloudReader(gateway, async () => policy);
let redirect = false;
let leaked = false;
const cert = join(work, 'test.crt');
const server = createServer(
  { cert: await readFile(cert), key: await readFile(join(work, 'test.key')) },
  (req, res) => {
    if (req.url === '/keys') {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ keys: [jwk] }));
    }
    if (req.url === '/trap') {
      leaked = true;
      return res.end();
    }
    if (redirect) {
      res.writeHead(302, { location: '/trap' });
      return res.end();
    }
    reader(req, res);
  }
);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
try {
  const address = server.address();
  assert(address && typeof address !== 'string');
  const origin = 'https://127.0.0.1:' + address.port;
  policy = JSON.stringify({
    issuer: origin,
    subject: 'agent',
    origin,
    claims: { workspace: 'approved' },
    jwks: origin + '/keys',
    task: id
  });
  const token = await new SignJWT({ workspace: 'approved' })
    .setProtectedHeader({ alg: 'ES256' })
    .setIssuer(origin)
    .setSubject('agent')
    .setJti('fresh')
    .setAudience(origin + '/v1/task')
    .setIssuedAt()
    .setExpirationTime('120s')
    .sign(pair.privateKey);
  const home = await mkdtemp(join(work, 'cloud-'));
  const identity = join(home, 'identity');
  await writeFile(identity, token, { mode: 0o600 });
  const script = fileURLToPath(
    new URL('../scripts/cloud-read.py', import.meta.url)
  );
  const run = () =>
    promisify(execFile)('python3', ['-I', script], {
      env: {
        PATH: process.env.PATH,
        HOME: home,
        SSL_CERT_FILE: cert,
        DIBS_CLOUD_ORIGIN: origin,
        DIBS_IDENTITY_FILE: identity
      },
      timeout: 30000
    });
  const result = JSON.parse((await run()).stdout);
  assert.deepEqual(result.task, {
    id,
    title: 'Cloud read contract',
    status: 'open'
  });
  assert.match(result.actor, /^cloud-[a-f0-9]{24}$/);
  redirect = true;
  await assert.rejects(run(), /HTTP 302/);
  assert.equal(leaked, false);
  redirect = false;
  policy = '';
  await assert.rejects(run(), /HTTP 503/);
} finally {
  server.close();
  server.closeAllConnections();
}
