// The documented wrapper commands need HTTPS. Give the running dev core a
// temporary loopback listener with the same routes as the installed client.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { mountCli } from '../../hub/cli.js';
import {
  clientRelease,
  conventionsRoute,
  identityRoute
} from '../../hub/enroll.js';
import { LOOPBACK, createGatewayApp } from '../../hub/http.js';

const {
  BEADS_DEV_DIR: work,
  BEADS_DEV_CORE: core,
  BEADS_DEV_PORT: base
} = process.env;
assert(work && core && base);
const config = join(work, 'config');
const { project_id: project } = JSON.parse(
  await readFile(join(work, 'workspace/.beads/metadata.json'), 'utf8')
);
const app = createGatewayApp();
app.locals.coreVersion = execFileSync(core, ['--version'], { encoding: 'utf8' })
  .trim()
  .split(/\s+/)[2];
identityRoute(app, config, project);
conventionsRoute(app, config);
mountCli(app, config, project, fetch, `http://${LOOPBACK}:${Number(base) + 1}`);

const cert = join(work, 'docs.pem');
const key = join(work, 'docs.key');
execFileSync('openssl', [
  'req',
  '-x509',
  '-newkey',
  'ec',
  '-pkeyopt',
  'ec_paramgen_curve:P-256',
  '-nodes',
  '-keyout',
  key,
  '-out',
  cert,
  '-days',
  '1',
  '-subj',
  '/CN=localhost',
  '-addext',
  'subjectAltName=IP:' + LOOPBACK
]);
const server = createServer(
  { cert: await readFile(cert), key: await readFile(key) },
  app
);
server.listen(0, LOOPBACK);
await once(server, 'listening');
try {
  const address = server.address();
  assert(address && typeof address === 'object');
  const scripts = fileURLToPath(new URL('../', import.meta.url));
  const wrapper = await readFile(join(scripts, 'install-wrapper.sh'), 'utf8');
  await writeFile(
    join(work, 'install-wrapper.sh'),
    wrapper.replace('CLIENT_RELEASE_PLACEHOLDER', await clientRelease())
  );
  const child = spawn(
    'bash',
    [
      join(scripts, 'contract/docs.sh'),
      scripts,
      project,
      `${LOOPBACK}:${address.port}`
    ],
    {
      stdio: 'inherit',
      env: { ...process.env, HOME: work, BEADS_HUB_NO_AUTO_UPDATE: '1' }
    }
  );
  const [status] = await once(child, 'close');
  assert.equal(status, 0, 'documented wrapper commands failed');
} finally {
  server.close();
}
