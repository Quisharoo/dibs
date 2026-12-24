import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { activity, activityFilters } from './activity.js';
import { authenticate } from './automation.js';
import { readTokenFile } from './cache.js';
import { ClaimConflict, guardClaim } from './claim-guard.js';
import { bearerToken } from './http.js';
import { FORGED_ANSWER, forgesAnswer } from './inbox.js';
import { inheritLabels } from './inherit-labels.js';
import { liftAcceptance } from './lift-acceptance.js';
import {
  invalidPolicy,
  loadPolicy,
  markForReview,
  noteUnqueued,
  optionalPolicy,
  policyPath,
  refusal
} from './policy.js';

/** @import { Express } from 'express' */

// Match the raw request target before URL normalization. No wildcard proxy.
const key = '[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,254}';
const routes = Object.entries({
  'GET context': 'context',
  'GET blocked': 'blocked.list',
  'GET ready': 'ready.list',
  'GET ready:count': 'ready.count',
  'GET stats': 'stats.get',
  'GET issues': 'issues.list',
  'GET issues:query': 'issues.query',
  'GET issues:count': 'issues.count',
  'GET issues/{}': 'issues.get',
  'GET issues/{}/related': 'issues.related',
  'GET dependencies': 'dependencies.list',
  'GET dependencies:count': 'dependencies.count',
  'GET dependencies/blocking': 'dependencies.blocking',
  'GET dependencies/tree': 'dependencies.tree',
  'GET dependencies/cycles': 'dependencies.cycles',
  'GET config': 'config.list',
  'GET config/{}': 'config.get',
  'GET memories': 'memories.list',
  'GET memories/{}': 'memories.get',
  'GET events:watch': 'events.watch',
  'GET events': 'events.list',
  'POST memories': 'memories.remember',
  'POST issues': 'issues.create',
  'PATCH issues/{}': 'issues.update',
  'POST issues/{}/comments': 'issues.addComment',
  'POST issues/{}:claim': 'issues.claim',
  'POST issues/{}:heartbeat': 'issues.heartbeat',
  'POST issues/{}:release': 'issues.release',
  'POST issues/{}:close': 'issues.close',
  'POST issues/{}:reopen': 'issues.reopen',
  'POST issues/{}:casMetadata': 'issues.casMetadata',
  'POST issues:claimNext': 'issues.claimNext',
  'POST issues:batchClose': 'issues.batchClose',
  'POST issues:batchCreate': 'issues.batchCreate',
  'POST issues:batchApply': 'issues.batchApply',
  'POST dependencies:add': 'dependencies.add',
  'POST dependencies:remove': 'dependencies.remove'
}).map(([pattern, operation]) => ({
  pattern: new RegExp('^' + pattern.replace('{}', key) + '$'),
  operation
}));

export const cliTools = routes.map((route) => route.operation);
/** Operations that only read: the GET routes. */
export const cliReadTools = routes
  .filter((route) => route.pattern.source.startsWith('^GET '))
  .map((route) => route.operation);

// A space grants the same tool names as its MCP and HTTP routes. Each names
// the CLI operations a native client needs for it; any grant adds the reads
// every command makes first. Events and memory writes stay work-only.
const spaceBase = ['context', 'config.list', 'config.get'];
/** @type {Record<string, string[]>} */
export const spaceOperations = {
  list: [
    'issues.list',
    'issues.query',
    'issues.count',
    'stats.get',
    'memories.list',
    'memories.get'
  ],
  show: [
    'issues.get',
    'issues.related',
    'dependencies.list',
    'dependencies.count',
    'dependencies.blocking',
    'dependencies.tree',
    'dependencies.cycles'
  ],
  ready: ['ready.list', 'ready.count'],
  create: ['issues.create', 'issues.batchCreate'],
  update: ['issues.update', 'issues.casMetadata'],
  claim: [
    'issues.claim',
    'issues.heartbeat',
    'issues.release',
    'issues.claimNext'
  ],
  heartbeat: ['issues.heartbeat'],
  close: ['issues.close', 'issues.batchClose', 'issues.reopen'],
  comment: ['issues.addComment'],
  dep_add: ['dependencies.add'],
  dep_remove: ['dependencies.remove']
  // gate and label map to no CLI operation: their routes (issues.create,
  // issues.update) would grant every create and update. A machine has bdh.
};

/**
 * CLI operations a machine may use in a space: its grant, limited to the
 * space's tools.
 *
 * @param {string[] | undefined} granted
 * @param {string[]} available
 */
export function spaceScopes(granted, available) {
  const tools = (granted ?? []).filter((tool) => available.includes(tool));
  if (!tools.length) return [];
  return [
    ...spaceBase,
    ...tools.flatMap((tool) => spaceOperations[tool] ?? [])
  ];
}
/**
 * Core 1.4.0 has distinct create, update and batch envelopes. Walk only
 * those envelopes. User metadata and issue text are opaque to core.
 *
 * @param {unknown} value
 * @param {string} actor
 * @param {string} operation
 * @param {string} [releaseHolder] - Authenticated holder for the top-level release only.
 * @param {string} [machine] - The authenticated machine, also accepted as an assignee or sender.
 * @param {"update" | "patch"} [parking] - Only the guarded update and its direct patch.
 */
function checkIdentity(
  value,
  actor,
  operation,
  releaseHolder,
  machine = actor,
  parking
) {
  if (!value || typeof value !== 'object') return;
  for (const [key, field] of Object.entries(value)) {
    if (parking === 'update' && key === 'expected_assignee' && field === actor)
      continue;
    if (parking === 'patch' && key === 'assignee' && field === '') continue;
    // A conditional release names the session making the request. Forward the
    // condition so core checks it atomically against the current claim.
    if (releaseHolder && key === 'expected_assignee') {
      if (field === releaseHolder) continue;
      if (typeof field === 'string' && field.trim())
        throw new Error('not the holder');
    }
    const name = key.toUpperCase();
    // Core matches JSON fields case-insensitively. A second spelling could
    // replace the status guard or merge a different status into the patch.
    if (
      ((parking === 'update' && ['EXPECTED_STATUS', 'PATCH'].includes(name)) ||
        (parking === 'patch' && name === 'STATUS')) &&
      key !== name.toLowerCase()
    )
      throw new Error('ambiguous parking field');
    // Native clients populate owner from Git and session from the environment.
    // Replace both with authenticated attribution even in batch envelopes.
    if (name === 'OWNER' || name === 'SESSION') {
      Reflect.set(value, key, actor);
      continue;
    }
    if (
      [
        'FORCE_ASSIGNEE_TRANSFER',
        'EXPECTED_ASSIGNEE',
        'CLOSED_BY_SESSION',
        'ACTOR',
        'AUTHOR',
        'CREATED_BY'
      ].includes(name) ||
      (name === 'FORCE' && operation === 'issues.release') ||
      (['ASSIGNEE', 'SENDER'].includes(name) &&
        field !== actor &&
        field !== machine)
    ) {
      throw new Error('invalid identity');
    }
    if (['ITEMS', 'CREATE', 'UPDATE', 'CLOSE', 'PATCH'].includes(name)) {
      // An envelope is an object or a list of them; check every element.
      for (const item of Array.isArray(field) ? field : [field])
        checkIdentity(
          item,
          actor,
          operation,
          undefined,
          machine,
          parking === 'update' && key === 'patch' ? 'patch' : undefined
        );
    }
  }
}

// The one write that reads its query: issues:claimNext takes the ready
// listing's filters (core's readyFilters, plus sort). Core refuses any query
// on the other writes, so the gateway forwards none.
const claimNextQuery = new Set([
  'assignee',
  'exclude_label',
  'exclude_type',
  'has_metadata_key',
  'include_deferred',
  'include_ephemeral',
  'label',
  'label_any',
  'label_pattern',
  'label_regex',
  'metadata_field',
  'parent',
  'priority',
  'sort',
  'type',
  'unassigned'
]);

/**
 * The core target for a write: the matched path, plus only the query
 * parameters that write reads, re-encoded from what was checked.
 *
 * @param {string} path
 * @param {string} target - The raw request target.
 * @param {string} operation
 * @returns {{target: string} | {refused: string}}
 */
function writeTarget(path, target, operation) {
  const query = new URLSearchParams(target.slice(path.length + 1));
  const allowed = operation === 'issues.claimNext' ? claimNextQuery : new Set();
  for (const name of query.keys())
    if (!allowed.has(name)) return { refused: name };
  return { target: path + (query.size ? '?' + query : '') };
}

/**
 * Refuse in core's problem format, so the native client prints the detail
 * ("answered 400 invalid_argument: <detail>") instead of a bare status.
 *
 * @param {import('express').Response} res
 * @param {number} status
 * @param {string} code - One of core's problem codes, or permission_denied.
 * @param {string} detail - What went wrong and the fix.
 */
function refuse(res, status, code, detail) {
  return res
    .status(status)
    .type('application/problem+json')
    .send(JSON.stringify({ code, detail, status }));
}

const payload = z.record(z.string(), z.unknown());

/**
 * @typedef {object} CliSpace
 * @property {string} name
 * @property {string} project
 * @property {string} core - Core base URL.
 * @property {string} token - File holding the core's bearer.
 * @property {string[]} tools - The space's tools, which cap every grant.
 */

/**
 * @param {Express} app
 * @param {string} directory
 * @param {string} project
 * @param {typeof fetch} [send]
 * @param {string} [core] - Core base URL; the contract test runs its own.
 */
export function mountCli(
  app,
  directory,
  project,
  send = fetch,
  core = 'http://127.0.0.1:18131'
) {
  mountGateway(app, directory, send, {
    mount: '/v0/beads',
    project,
    core,
    token: join(directory, 'gateway-token'),
    space: 'work',
    scopes: (identity) => identity.tools,
    denied: (operation) => 'Ask the hub owner to grant CLI scope ' + operation
  });
}

/**
 * The same CLI API for a custom space at /<space>/v0/beads, reached with the
 * machine's own credential and the grant the owner gave it for that space.
 *
 * @param {Express} app
 * @param {string} directory
 * @param {CliSpace} space
 * @param {typeof fetch} [send]
 */
export function mountSpaceCli(app, directory, space, send = fetch) {
  mountGateway(app, directory, send, {
    mount: '/' + space.name + '/v0/beads',
    project: space.project,
    core: space.core,
    token: space.token,
    space: space.name,
    scopes: (identity) =>
      spaceScopes(identity.grants?.[space.name], space.tools),
    denied: (operation, actor) =>
      'No ' +
      space.name +
      ' access for ' +
      operation +
      '. Ask the hub owner to run: hub/grant-space.sh ' +
      actor +
      ' ' +
      space.name
  });
}

/**
 * @param {Express} app
 * @param {string} directory
 * @param {typeof fetch} send
 * @param {{mount: string, project: string, core: string, token: string, space: string, scopes: (identity: {tools: string[], grants?: Record<string, string[]>}) => string[], denied: (operation: string, actor: string) => string}} options
 */
function mountGateway(app, directory, send, options) {
  const { project, core } = options;
  // Core serves /v0/beads; a space's mount adds /<space> in front of it.
  const base = options.mount.slice(0, -'/v0/beads'.length);
  const prefix = '/v0/beads/';
  app.use(options.mount, async (req, res) => {
    // The agent name is a label chosen by the client. It grants nothing.
    const credential =
      /^([a-f0-9]{64})(?:\.([a-z][a-z0-9_-]{0,31})\.([a-f0-9]{64}))?$/.exec(
        bearerToken(req) ?? ''
      );
    const identity = await authenticate(
      join(directory, 'cli.json'),
      credential?.[1],
      true
    );
    if (!identity)
      return refuse(
        res.set('WWW-Authenticate', 'Bearer'),
        401,
        'unauthenticated',
        'Missing or invalid CLI bearer. Ask the hub owner for a registered credential.'
      );
    const { actor } = identity;
    const tools = options.scopes(identity);
    if (!req.originalUrl.startsWith(base + '/v0/beads'))
      return refuse(res, 404, 'not_found', 'Unknown route.');
    let target = req.originalUrl.slice(base.length);
    const path = target.split('?')[0];
    const snapshot =
      req.method === 'GET' &&
      path === prefix + 'activity' &&
      !target.includes('#');
    const operation = snapshot
      ? 'issues.list'
      : path.startsWith(prefix) &&
        !target.includes('#') &&
        routes.find((route) =>
          route.pattern.test(req.method + ' ' + path.slice(prefix.length))
        )?.operation;
    if (!operation || !tools.includes(operation))
      return refuse(
        res,
        403,
        'permission_denied',
        operation
          ? options.denied(operation, actor)
          : 'Unsupported CLI route. Delete and sweep are disabled.'
      );
    const stamps = req.headersDistinct['bd-project-id'];
    if (stamps && (stamps.length !== 1 || stamps[0] !== project))
      return refuse(
        res,
        400,
        'invalid_argument',
        'Project mismatch. Check http_target.json expect_project_id against the hub.'
      );
    let body;
    if (req.method !== 'GET') {
      const write = writeTarget(path, target, operation);
      if ('refused' in write)
        return refuse(
          res,
          400,
          'invalid_argument',
          'Unsupported query parameter ' +
            JSON.stringify(write.refused) +
            ' for ' +
            operation +
            '. Send write arguments in the body.'
        );
      target = write.target;
      let policy;
      const file = policyPath(directory, options.space);
      try {
        // Keep the legacy CLI behaviour for spaces without a policy file.
        policy =
          options.space === 'work'
            ? await loadPolicy(file)
            : await optionalPolicy(file);
      } catch {
        return refuse(res, 503, 'internal', invalidPolicy(file));
      }
      try {
        const input = payload.parse(
          JSON.parse(res.locals.raw_body.toString('utf8'))
        );
        // Remove ambiguous spellings instead of relying on the Go decoder's casing.
        for (const field of Object.keys(input)) {
          if (/^(actor|author)$/i.test(field)) delete input[field];
        }
        // A machine can run concurrent agents. When the credential names a
        // session, every write acts as that session, so core's own holder rules
        // (claim, heartbeat, close, release, ...) see one consistent actor and
        // the gateway keeps no list of them. The machine owns the namespace.
        let holder = actor;
        if (credential?.[3]) {
          holder +=
            '/' +
            credential[2] +
            '/' +
            createHash('sha256')
              .update(credential[3])
              .digest('hex')
              .slice(0, 12);
        } else if (operation === 'issues.heartbeat') {
          // Already-running workers can only renew an operator-pinned prior lease.
          const pinned =
            identity.holders?.[
              path.slice('/v0/beads/issues/'.length, -':heartbeat'.length)
            ];
          if (pinned?.startsWith(actor + '/')) holder = pinned;
        }
        // Dispatch must release its own claim and persist the wait together.
        // Forward both guards to core so a moved claim cannot be cleared.
        const parking =
          operation === 'issues.update' &&
          input.expected_assignee === holder &&
          input.expected_status === 'in_progress' &&
          input.patch &&
          typeof input.patch === 'object' &&
          'status' in input.patch &&
          input.patch.status === 'blocked' &&
          'assignee' in input.patch &&
          input.patch.assignee === '';
        checkIdentity(
          input,
          holder,
          operation,
          operation === 'issues.release' ? holder : undefined,
          actor,
          parking ? 'update' : undefined
        );
        if (forgesAnswer(input))
          return refuse(res, 400, 'invalid_argument', FORGED_ANSWER);
        liftAcceptance(operation, input);
        const reason = policy && refusal(policy, operation, input, actor);
        if (reason) return refuse(res, 400, 'invalid_argument', reason);
        if (policy) markForReview(policy, input, actor);
        if (operation === 'issues.addComment') input.author = holder;
        else if (operation !== 'memories.remember') input.actor = holder;
        /** @param {string} id */
        const readIssue = async (id) => {
          const token = await readTokenFile(options.token);
          if (!token) throw new Error();
          return send(core + '/v0/beads/issues/' + encodeURIComponent(id), {
            method: 'GET',
            redirect: 'error',
            signal: AbortSignal.timeout(10000),
            headers: {
              Authorization: 'Bearer ' + token,
              'Bd-Project-Id': project
            }
          });
        };
        try {
          await inheritLabels(
            operation,
            input,
            async (id) => {
              const shown = await readIssue(id);
              if (!shown.ok) throw new Error();
              return shown.json();
            },
            policy?.dispatch_labels
          );
        } catch {
          return refuse(
            res,
            503,
            'internal',
            'Cannot read the parent to copy its labels. Retry, or pass the labels with --no-inherit-labels.'
          );
        }
        // After inheriting labels: a child bug can take its repo: label from the parent.
        if (policy) noteUnqueued(policy, operation, input, actor);
        if (
          [
            'issues.update',
            'issues.close',
            'issues.casMetadata',
            'issues.batchClose',
            'issues.batchApply'
          ].includes(operation)
        ) {
          try {
            await guardClaim(
              path.slice('/v0/beads'.length),
              input,
              async (id) => {
                const shown = await readIssue(id);
                if (!shown.ok) throw new ClaimConflict();
                return shown.json();
              }
            );
          } catch (error) {
            if (error instanceof ClaimConflict)
              return refuse(res, 409, 'conflict', error.message);
            return refuse(
              res,
              503,
              'internal',
              'Cannot verify claim. Read the issue before retrying.'
            );
          }
        }
        body = JSON.stringify(input);
      } catch (error) {
        if (error instanceof Error && error.message === 'not the holder')
          return refuse(
            res,
            403,
            'permission_denied',
            'Only the holder can release this claim. It lapses once the holder stops working; the owner can release it sooner from /admin.'
          );
        return refuse(
          res,
          400,
          'invalid_argument',
          'Invalid arguments or identity fields. The hub sets actor, owner and session itself.'
        );
      }
    }
    try {
      const token = await readTokenFile(options.token);
      if (!token) throw new Error();
      const streaming = operation === 'events.watch';
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      if (snapshot) {
        const query = new URLSearchParams(target.slice(path.length));
        const filters = activityFilters.safeParse(
          Object.fromEntries(
            Array.from(new Set(query.keys()), (key) => [key, query.getAll(key)])
          )
        );
        if (!filters.success)
          return refuse(
            res,
            400,
            'invalid_argument',
            'Use only label and label_any with up to 20 valid labels each.'
          );
        const signal = AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(15000)
        ]);
        const summary = await activity(
          async (path, params) => {
            const url = new URL(core + '/v0/beads' + path);
            for (const [key, value] of Object.entries(params))
              for (const part of Array.isArray(value) ? value : [value])
                url.searchParams.append(key, String(part));
            const result = await send(url, {
              method: 'GET',
              redirect: 'error',
              signal,
              headers: {
                Authorization: 'Bearer ' + token,
                'Bd-Project-Id': project
              }
            });
            if (!result.ok) {
              await result.body?.cancel();
              throw new Error('Activity read failed');
            }
            return result.json();
          },
          tools.includes('ready.list'),
          Date.now,
          filters.data
        );
        return res.set('Cache-Control', 'no-store').json(summary);
      }
      const result = await send(core + target, {
        method: req.method,
        body,
        redirect: 'error',
        signal: streaming
          ? controller.signal
          : AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
        headers: {
          ...(streaming && req.headers['last-event-id']
            ? { 'Last-Event-ID': String(req.headers['last-event-id']) }
            : {}),
          ...(options.space === 'work' &&
          (operation === 'memories.remember' || operation === 'memories.list')
            ? { 'X-Beads-Hub-Memory-Actor': actor }
            : {}),
          Authorization: 'Bearer ' + token,
          'Bd-Project-Id': project,
          'Content-Type': 'application/json'
        }
      });
      console.info(
        'actor=%s operation=%s upstream_status=%s',
        actor,
        operation,
        result.status
      );

      res
        .status(result.status)
        .type(result.headers.get('content-type') ?? 'application/json');
      if (streaming && result.ok && result.body) {
        res.flushHeaders();
        const check = setInterval(async () => {
          const current = await authenticate(
            join(directory, 'cli.json'),
            credential?.[1],
            true
          );
          if (
            current?.actor !== actor ||
            !options.scopes(current).includes(operation)
          )
            controller.abort();
        }, 15000);
        try {
          await pipeline(
            Readable.fromWeb(
              /** @type {import('node:stream/web').ReadableStream<Uint8Array>} */ (
                result.body
              )
            ),
            res,
            { signal: controller.signal }
          );
        } finally {
          clearInterval(check);
        }
        return;
      }
      const data = await result.text();
      if (operation === 'context' && result.ok) {
        const context = JSON.parse(data);
        /** @param {string} item */
        const granted = (item) =>
          tools.includes(item) && routes.some((r) => r.operation === item);
        context.capabilities = context.capabilities.filter(
          /** @param {string} item */ (item) =>
            item === 'project.enforce' ||
            // Without this policy signal, bd scans issues and dependencies before ready.
            item === 'policy.external_dependencies' ||
            granted(item) ||
            // Feature tokens such as issues.create.gates extend a granted route.
            routes.some(
              (r) => item.startsWith(r.operation + '.') && granted(r.operation)
            )
        );
        return res.json(context);
      }
      return res.end(data);
    } catch {
      if (res.headersSent || res.destroyed) return res.destroy();
      return refuse(
        res,
        503,
        'db_unavailable',
        'Beads unavailable. Check the issue before retrying a write.'
      );
    }
  });
}
