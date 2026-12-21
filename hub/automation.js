import { createHash, timingSafeEqual } from 'node:crypto';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { createFileCache } from './cache.js';
import { registerSpaces, spaceInstructions } from './connector.js';
import { bearerToken, createGatewayApp } from './http.js';
import { serveMcp } from './mcp.js';
import {
  ACTOR,
  ToolError,
  invokeTool,
  isTool,
  registerTools,
  taskInstructions,
  toolGuidance,
  toolIndex,
  toolSchemas,
  workTools
} from './tools.js';

/** @import { Gateway } from './tools.js' */

const RULE = z.object({
  sha256: z.string().regex(/^[a-f\d]{64}$/),
  tools: z.array(z.string()),
  previous_sha256: z
    .string()
    .regex(/^[a-f\d]{64}$/)
    .optional(),
  grants: z.record(z.string(), z.array(z.string())).optional(),
  holders: z.record(z.string(), z.string()).optional()
});

/** @typedef {z.output<typeof RULE> & {actor: string, expires_at?:number}} Identity */
/** @typedef {{identity: Identity, digest: Buffer}} IndexedIdentity */

// A session deliberately lacks the permanent key field. An older gateway
// cannot accidentally grant it indefinite access after a rollback.
const SESSION = RULE.omit({ sha256: true, previous_sha256: true })
  .extend({
    kind: z.literal('session'),
    session_sha256: RULE.shape.sha256,
    expires_at: z.number().int().positive()
  })
  .transform(({ session_sha256, ...entry }) => ({
    ...entry,
    sha256: session_sha256,
    previous_sha256: undefined
  }));

const registryCache = createFileCache((text) => {
  const raw = z.record(z.string(), z.unknown()).parse(JSON.parse(text));
  /** @type {Map<string, IndexedIdentity>} */
  const current = new Map();
  /** @type {Map<string, IndexedIdentity>} */
  const previous = new Map();
  for (const [actor, entry] of Object.entries(raw)) {
    const temporary =
      typeof entry === 'object' &&
      entry !== null &&
      'kind' in entry &&
      entry.kind === 'session';
    const rule = temporary ? SESSION.safeParse(entry) : RULE.safeParse(entry);
    if (!ACTOR.test(actor) || !rule.success) continue;
    /** @type {Identity} */
    const identity = { actor, ...rule.data };
    const key = rule.data.sha256.toLowerCase();
    if (!current.has(key)) {
      current.set(key, { identity, digest: Buffer.from(key, 'hex') });
    }
    if (rule.data.previous_sha256) {
      const prevKey = rule.data.previous_sha256.toLowerCase();
      if (!previous.has(prevKey)) {
        previous.set(prevKey, {
          identity,
          digest: Buffer.from(prevKey, 'hex')
        });
      }
    }
  }
  return { current, previous };
});

/**
 * @param {string} file
 * @param {string | undefined} token
 * @param {boolean} [rotation]
 */
export async function authenticate(file, token, rotation = false) {
  if (!token || token.length < 32) {
    return;
  }
  const digest = createHash('sha256').update(token).digest();
  const hex = digest.toString('hex');
  let index;
  try {
    index = await registryCache.get(file);
  } catch {
    console.error('gateway_registry_unavailable');
    return;
  }
  const hit =
    index.current.get(hex) ?? (rotation ? index.previous.get(hex) : undefined);
  if (!hit || !timingSafeEqual(hit.digest, digest)) {
    return;
  }
  if (
    hit.identity.expires_at !== undefined &&
    Date.now() >= hit.identity.expires_at
  )
    return;
  if (rotation && !hit.identity.tools.length) return;
  return hit.identity;
}

/**
 * @param {Gateway} gateway
 * @param {string} file
 * @param {import('./spaces.js').Space[]} [spaces]
 * @param {Parameters<typeof createGatewayApp>[0]} [limits]
 */
export function createAutomationApp(gateway, file, limits, spaces) {
  const app = createGatewayApp(limits);
  if (spaces)
    app.all('/mcp', async (req, res, next) => {
      const identity = await authenticate(
        join(dirname(file), 'cli.json'),
        bearerToken(req)
      );
      if (!identity?.grants || identity.tools.length) return next();
      const { actor, grants } = identity;
      return serveMcp(
        req,
        res,
        (server) => registerSpaces(server, spaces, actor, grants),
        undefined,
        spaceInstructions(spaces, grants)
      );
    });
  mountTasks(app, file, { name: 'work', gateway, tools: workTools });
  return app;
}
/**
 * @param {import('express').Express} app
 * @param {string} file
 * @param {import('./spaces.js').Space} space
 */
export function mountTasks(app, file, { name: space, gateway, tools }) {
  const base = space === 'work' ? '' : '/' + space;
  app.all(
    [base + '/tools', base + '/tools/:tool', base + '/mcp'],
    async (request, response) => {
      const identity = await spaceIdentity(file, bearerToken(request), space);
      if (!identity) {
        response.locals.reason = bearerToken(request)
          ? 'bearer_not_granted_for_' + space
          : 'no_bearer';
        response.set('WWW-Authenticate', 'Bearer').status(401).json({
          error:
            'Missing or invalid automation bearer. Ask the hub owner for a registered credential.'
        });
        return;
      }
      const allowed = tools.filter((tool) => identity.tools.includes(tool));
      const guidance = await toolGuidance(gateway, space);
      if (request.path === base + '/tools') {
        if (request.method !== 'GET')
          return response.set('Allow', 'GET').sendStatus(405);
        return response.set('Cache-Control', 'no-store').json({
          scopes: allowed,
          tools: toolIndex(allowed, guidance, await toolSchemas(gateway))
        });
      }
      if (request.params.tool === undefined)
        return serveMcp(
          request,
          response,
          (server) =>
            registerTools(
              server,
              gateway,
              identity.actor,
              allowed,
              '',
              undefined,
              space
            ),
          {
            owner: gateway,
            // Idle servers keep the descriptions they registered with, so a
            // policy change must not be served one from before it.
            key: `${space}:${identity.actor}:${allowed.join(',')}:${JSON.stringify(guidance)}`
          },
          taskInstructions(allowed.includes('show') ? [space] : [])
        );
      if (request.method !== 'POST') return response.sendStatus(405);
      const name = request.params.tool;
      if (!isTool(name) || !allowed.includes(name)) {
        response.status(403).json({
          error: isTool(name)
            ? 'Ask the hub owner to grant automation scope ' + name
            : 'Unsupported automation tool.'
        });
        return;
      }
      try {
        const payload = JSON.parse(response.locals.raw_body.toString('utf8'));
        response.json(await invokeTool(gateway, name, identity.actor, payload));
      } catch (error) {
        if (error instanceof z.ZodError) {
          const issues = error.issues.map((issue) => {
            // A scalar enum can also accept a list. Preserve its correction
            // hint when a caller sends an unknown scalar.
            const option =
              issue.code === 'invalid_union'
                ? issue.errors
                    .flat()
                    .find((e) => e.code === 'invalid_value' && !e.path.length)
                : issue;
            return {
              field:
                issue.code === 'unrecognized_keys'
                  ? issue.keys.join(', ')
                  : issue.path.join('.') || 'body',
              reason: issue.message,
              ...(option?.code === 'invalid_value'
                ? { allowed: option.values }
                : {})
            };
          });
          response.status(400).json({
            error: issues.map((i) => i.field + ': ' + i.reason).join('; '),
            issues
          });
          return;
        }
        if (error instanceof SyntaxError) {
          response.status(400).json({ error: 'Expected a JSON request body.' });
          return;
        }
        if (error instanceof ToolError) {
          response
            .status(
              error.status >= 400 && error.status <= 599 ? error.status : 503
            )
            .json({ error: error.message });
          return;
        }
        response.status(503).json({ error: 'Beads is unavailable' });
      }
    }
  );
}

/**
 * @param {string} file
 * @param {string|undefined} token
 * @param {string} space
 */
async function spaceIdentity(file, token, space) {
  const existing = space === 'work' && (await authenticate(file, token));
  if (existing) return existing;
  const identity = await authenticate(join(dirname(file), 'cli.json'), token);
  const tools = identity?.grants?.[space];
  if (identity && tools?.length) return { actor: identity.actor, tools };
}
