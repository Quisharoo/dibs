import { createRemoteJWKSet, jwtVerify } from 'jose';
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  LOOPBACK,
  bearerToken,
  createGatewayApp,
  createGatewayServer
} from './http.js';
import { PORTS } from './ports.js';
import { loadSpaces } from './spaces.js';
import { invokeTool } from './tools.js';

const https = z.url({ protocol: /^https$/ }).refine((value) => {
  const url = new URL(value);
  return !url.username && !url.password && !url.hash && !url.search;
});
const policy = z.strictObject({
  origin: https.refine((value) => new URL(value).origin === value),
  issuer: https,
  jwks: https,
  subject: z.string().min(1),
  claims: z.record(z.string().min(1), z.string().min(1)),
  task: z.string().regex(/^[a-z\d][a-z\d_.-]{0,254}$/i)
});
const summary = z.object({
  id: z.string(),
  title: z.string().min(1),
  status: z.string().min(1)
});

/**
 * Dedicated loopback listener. Only operator configuration selects the key
 * source and the work item. Neither comes from the incoming request.
 *
 * @param {import('./tools.js').Gateway} gateway
 * @param {()=>Promise<string>} readPolicy
 * @param {(url:URL)=>import('jose').JWTVerifyGetKey} [keySource]
 */
export function cloudReader(
  gateway,
  readPolicy,
  keySource = (url) =>
    createRemoteJWKSet(url, { timeoutDuration: 4000, cacheMaxAge: 60000 })
) {
  const app = createGatewayApp({ listener_rate: 300 });
  /** @type {{url:string,keys:import('jose').JWTVerifyGetKey}|undefined} */
  let cached;
  app.post('/v1/task', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const token = bearerToken(req);
    if (!token || req.originalUrl !== '/v1/task' || res.locals.raw_body.length)
      return res.sendStatus(401);
    let raw, rule;
    try {
      raw = await readPolicy();
      rule = policy.parse(JSON.parse(raw));
    } catch {
      return res.sendStatus(503);
    }
    const audience = rule.origin + '/v1/task';
    let actor;
    try {
      if (!cached || cached.url !== rule.jwks)
        cached = { url: rule.jwks, keys: keySource(new URL(rule.jwks)) };
      const { payload } = await jwtVerify(token, cached.keys, {
        issuer: rule.issuer,
        subject: rule.subject,
        audience,
        algorithms: ['RS256', 'ES256'],
        maxTokenAge: 300,
        requiredClaims: ['exp', 'iat', 'jti']
      });
      if (
        payload.aud !== audience ||
        typeof payload.jti !== 'string' ||
        !payload.jti ||
        typeof payload.iat !== 'number' ||
        typeof payload.exp !== 'number' ||
        payload.exp - payload.iat > 300 ||
        !Object.entries(rule.claims).every(
          ([k, v]) => Object.hasOwn(payload, k) && payload[k] === v
        )
      )
        return res.sendStatus(403);
      actor =
        'cloud-' +
        createHash('sha256')
          .update(JSON.stringify([payload.iss, payload.sub, payload.jti]))
          .digest('hex')
          .slice(0, 24);
    } catch {
      return res.sendStatus(401);
    }
    try {
      const result = await invokeTool(gateway, 'show', actor, {
        id: rule.task
      });
      const task = summary.parse(
        result && typeof result === 'object' && 'issue' in result
          ? result.issue
          : result
      );
      if (task.id !== rule.task) return res.sendStatus(502);
      // An owner can withdraw approval even while the core read is pending.
      if ((await readPolicy()) !== raw) return res.sendStatus(403);
      return res.json({ actor, task });
    } catch {
      return res.sendStatus(503);
    }
  });
  return app;
}

if (
  process.argv[1] &&
  (await realpath(process.argv[1])) === fileURLToPath(import.meta.url)
) {
  const dir = join(homedir(), '.config/beads-hub');
  const { spaces } = await loadSpaces(
    join(homedir(), '.local/state/beads-hub'),
    dir,
    false,
    false
  );
  const app = cloudReader(spaces[0].gateway, () =>
    readFile(join(dir, 'cloud-read.json'), 'utf8')
  );
  createGatewayServer(app).listen(PORTS.cloud_read, LOOPBACK);
}
