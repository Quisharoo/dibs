import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { AttachmentError, attachmentInputs, upload } from './attachments.js';
import { readTokenFile } from './cache.js';
import { ClaimConflict, guardClaim } from './claim-guard.js';
import {
  PRINCIPLE_5,
  gateFormat,
  gateInstructions,
  parseGate,
  unlinkedReference
} from './human-gate.js';
import { createRules, invalidPolicy, loadPolicy, refusal } from './policy.js';

/** @import { CallToolResult } from '@modelcontextprotocol/server' */
/** @import { McpServer } from '@modelcontextprotocol/server' */

export const ACTOR = /^[a-z\d][a-z\d_.-]{0,79}$/i;
const SESSION_ID = z.string().regex(/^[a-f0-9]{32}$/);
const ID = z.string().regex(/^[a-z\d][a-z\d_.-]{0,254}$/i);
// Work uses the prefix passed to bd init by deploy.sh. create-space.js
// passes the space name for every custom task database.
const workPrefix = readFileSync(
  new URL('./work-prefix', import.meta.url),
  'utf8'
).trim();

/** @param {string} space */
export function taskIdShape(space = 'work') {
  const prefix = space === 'work' ? workPrefix : space;
  return `the prefix ${prefix}-, followed by a short code of letters and digits, such as ${prefix}-x1y2z, or ${prefix}-x1y2z.3 for a child task`;
}

/** @param {string} space
 * @param {string} tool */
function bareId(space, tool) {
  return `A task id is ${taskIdShape(space)}. A message that is only a task id means: read that task with the ${tool} tool before searching anywhere else.`;
}

/** @param {string[]} spaces
 * @param {boolean} [qualified] */
export function taskInstructions(spaces, qualified = false) {
  return [
    'Dibs is a shared task list.',
    ...spaces.map((space) =>
      bareId(space, qualified ? space + '__show' : 'show')
    )
  ].join(' ');
}
const LIMIT = z.number().int().min(1).max(100).default(25);
const TITLE = z.string().min(1).max(255);
const DESCRIPTION = z.string().max(16000);
// Core stores a close reason in at most 255 characters.
const REASON = z
  .string()
  .max(
    255,
    'A close reason holds at most 255 characters. Put detail in a comment.'
  );
const PRIORITY = z.number().int().min(0).max(4);
// Labels are free-form here. policy.json may require one project label on
// every create, so every create interface must carry labels.
const LABEL = z.string().regex(/^[a-z\d][\w:.-]{0,63}$/i);
const STATUS = z.enum(['open', 'in_progress', 'blocked', 'closed']);
const ISSUE_TYPE = z.enum(['task', 'bug', 'feature', 'epic', 'chore']);
// A gate reason as JSON text or the object itself. parseGate checks the shape,
// so the assistant gets its message rather than a generic schema error.
const GATE_REASON = z.union([z.string(), z.record(z.string(), z.unknown())]);

/** @typedef {Pick<import('./policy.js').Policy, 'require_acceptance' | 'projects'>} CreatePolicy */
/** @typedef {{method: string, path: string, params?: Record<string, string | number | undefined>, body?: object}} CoreRequest */
/**
 * gateFormat reads the hub's human_gate setting; a gateway without one checks
 * gates against Principle 5.
 *
 * createRules reads the create rules the hub's policy enforces; a gateway
 * without one enforces none.
 *
 * @typedef {((name: string, actor: string, request: CoreRequest) => Promise<unknown>) & {attachments?: ReturnType<typeof import("./attachments.js").attachmentStore>, gateFormat?: () => Promise<import('./human-gate.js').GateFormat | false>, createRules?: () => Promise<string[]>, createPolicy?: () => Promise<CreatePolicy | undefined>}} Gateway
 */

export class ToolError extends Error {
  /**
   * @param {string} message
   * @param {number} status
   */
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

/**
 * @param {string} tokenFile
 * @param {string} project_id
 * @param {number} port
 * @param {string} [policyFile] - Operator write policy; omit for a space without one.
 * @returns {Gateway}
 */
export function createGateway(tokenFile, project_id, port, policyFile) {
  const base = 'http://127.0.0.1:' + port;
  if (!project_id) {
    throw new Error('Beads project ID is required');
  }
  const policy = async () =>
    policyFile
      ? await loadPolicy(policyFile).catch(() => {
          throw new ToolError(invalidPolicy(policyFile), 503);
        })
      : undefined;
  /** @type {Gateway} */
  const gateway = async (name, actor, { method, path, params, body }) => {
    // The policy's operation for each write a tool sends: a label edit is an
    // issues.update, so dispatch labels stay with dispatch_actors (policy.js).
    const operation =
      method === 'POST' && path === '/issues'
        ? 'issues.create'
        : method === 'PATCH' && /^\/issues\/[^/]+$/.test(path)
          ? 'issues.update'
          : undefined;
    const rules = operation && (await policy());
    if (rules && operation) {
      const reason = refusal(rules, operation, body, actor);
      if (reason) throw new ToolError(reason, 400);
    }
    if (
      body &&
      (method === 'PATCH' ||
        path.endsWith(':close') ||
        path === '/issues:batchApply')
    ) {
      body = structuredClone(body);
      try {
        await guardClaim(
          path,
          /** @type {Record<string,unknown>} */ (body),
          (id) =>
            gateway('show', actor, { method: 'GET', path: '/issues/' + id })
        );
      } catch (error) {
        if (error instanceof ClaimConflict)
          throw new ToolError(error.message, 409);
        throw error;
      }
    }
    const url = new URL(base + '/v0/beads' + path);
    for (const [key, value] of Object.entries(params ?? {})) {
      if (value !== undefined) {
        url.searchParams.set(key, String(value));
      }
    }
    let result;
    try {
      const token = await readTokenFile(tokenFile);
      if (!token) {
        throw new Error('Empty gateway token');
      }
      result = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          'Bd-Project-Id': project_id,
          'Content-Type': 'application/json'
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(15000)
      });
    } catch {
      throw new ToolError(
        'Beads is unavailable. Check the issue before retrying a write.',
        503
      );
    }
    console.info(
      'actor=%s operation=%s upstream_status=%s',
      actor,
      name,
      result.status
    );
    if (!result.ok) {
      // A refused write names its cause, so the agent can fix the call
      // instead of retrying it blind (hub-tac11). Core's detail for a 4xx
      // describes the request; a 5xx stays opaque.
      let detail = '';
      if (result.status >= 400 && result.status < 500)
        try {
          const body = await result.json();
          if (body && typeof body.detail === 'string')
            detail = ': ' + body.detail.replace(/\s+/g, ' ').slice(0, 300);
        } catch {
          // No JSON body: keep the status alone.
        }
      throw new ToolError(
        `Beads returned HTTP ${result.status}${detail}`,
        result.status
      );
    }
    try {
      return await result.json();
    } catch {
      throw new ToolError('Beads returned an invalid response.', 502);
    }
  };
  gateway.gateFormat = async () => gateFormat((await policy())?.human_gate);
  gateway.createRules = async () => {
    const rules = await policy();
    return rules ? createRules(rules) : [];
  };
  gateway.createPolicy = policy;
  return gateway;
}

/**
 * @template {z.ZodRawShape} Shape
 * @param {string} description
 * @param {Shape} shape
 * @param {(input: z.output<z.ZodObject<Shape>>, actor: string, gateway: Gateway) => CoreRequest | Promise<CoreRequest>} buildRequest
 */
function tool(description, shape, buildRequest) {
  const schema = z.strictObject(shape);
  return {
    description,
    schema,
    /**
     * @param {Gateway} gateway
     * @param {string} name
     * @param {string} actor
     * @param {unknown} input
     * @param {string} [holder] - Session attribution in core. Policy checks the approved connection.
     */
    async execute(gateway, name, actor, input, holder = actor) {
      const parsed = schema.parse(input);
      const result = await gateway(
        name,
        actor,
        await buildRequest(parsed, holder, gateway)
      );
      if (RENEWS_LEASE.has(name) && 'id' in parsed)
        await renewLease(gateway, holder, String(parsed.id));
      return WITH_REVISION.has(name)
        ? withRevision(gateway, actor, result)
        : result;
    }
  };
}

/**
 * Writes that show the holder is still working its claim. An MCP session has no
 * heartbeat worker, so without this a claim whose holder keeps commenting reads
 * EXPIRED and can be reclaimed mid-flight (hub-yse68). Core refuses a renewal
 * from anyone but the holder, so a comment on someone else's task changes
 * nothing.
 */
const RENEWS_LEASE = new Set(['update', 'comment']);

/**
 * Renew the holder's lease after one of its writes. Best effort: the write has
 * already succeeded, and a refusal just means this holder has no claim here.
 *
 * @param {Gateway} gateway
 * @param {string} holder
 * @param {string} id
 */
async function renewLease(gateway, holder, id) {
  try {
    await gateway('heartbeat', holder, {
      method: 'POST',
      path: `/issues/${id}:heartbeat`,
      body: { actor: holder }
    });
  } catch {
    // Not the holder, or no lease: leave the write's reply alone.
  }
}

/** Writes whose reply carries the revision the next update needs (hub-i781l). */
const WITH_REVISION = new Set(['create', 'update', 'close']);

/** The fields update can change. A returned revision must match them all. */
const PATCHABLE = ['title', 'description', 'priority', 'due_at'];

/**
 * Add the issue's revision to a write's reply, so an assistant can edit right
 * away without a show call. Core's write replies omit it, so it is read after
 * the write, and kept only when the read shows every field update can change
 * exactly as the write's reply does. A revision that included someone else's
 * edit to one of those fields would let the next update overwrite a value the
 * caller never saw, and updated_at alone cannot tell (core stores it to the
 * second). On a reply without those fields, a mismatch or a failed read, the
 * reply stays as it was and the caller reads the revision with show.
 *
 * @param {Gateway} gateway
 * @param {string} actor
 * @param {unknown} result
 */
async function withRevision(gateway, actor, result) {
  if (
    !result ||
    typeof result !== 'object' ||
    !('id' in result) ||
    typeof result.id !== 'string' ||
    !ID.safeParse(result.id).success ||
    'revision' in result ||
    !('title' in result)
  )
    return result;
  /** @type {Record<string, unknown>} */
  const written = { ...result };
  try {
    const current = await gateway('show', actor, {
      method: 'GET',
      path: `/issues/${result.id}`
    });
    if (
      current &&
      typeof current === 'object' &&
      'revision' in current &&
      typeof current.revision === 'string'
    ) {
      /** @type {Record<string, unknown>} */
      const read = { ...current };
      if (
        PATCHABLE.every(
          (field) =>
            JSON.stringify(written[field] ?? null) ===
            JSON.stringify(read[field] ?? null)
        )
      )
        return { ...result, revision: current.revision };
    }
  } catch {
    // The write succeeded; the caller can still read the revision with show.
  }
  return result;
}

/** @param {Gateway} gateway
 * @param {string[]} tools */
export function availableTools(gateway, tools) {
  return gateway.attachments && tools.includes('show')
    ? tools
    : tools.filter((name) => !Object.hasOwn(attachmentInputs, name));
}

/**
 * @template {z.ZodRawShape} Shape
 * @param {string} description
 * @param {Shape} shape
 * @param {(store: NonNullable<Gateway['attachments']>,actor:string,input:z.output<z.ZodObject<Shape & {id:typeof ID}>>) => Promise<unknown>} run
 */
function attachmentTool(description, shape, run) {
  const schema = z.strictObject({ ...shape, id: ID });
  return {
    description,
    schema,
    /** @param {Gateway} gateway
     * @param {string} name
     * @param {string} actor
     * @param {unknown} input */
    async execute(gateway, name, actor, input) {
      const parsed = schema.parse(input);
      const { id } = z.object({ id: ID }).parse(parsed);
      if (!gateway.attachments)
        throw new ToolError('Attachments disabled.', 503);
      const issue = await gateway('show', actor, {
        method: 'GET',
        path: '/issues/' + id
      });
      if (
        !issue ||
        typeof issue !== 'object' ||
        !('id' in issue) ||
        issue.id !== id ||
        ('status' in issue && issue.status === 'tombstone')
      )
        throw new ToolError('Task not found.', 404);
      try {
        return await run(gateway.attachments, actor, parsed);
      } catch (error) {
        if (error instanceof AttachmentError)
          throw new ToolError(error.message, error.status);
        if (error instanceof z.ZodError)
          throw new ToolError(
            'Invalid attachment fields. Supply filename, media_type, size and sha256.',
            400
          );
        throw new ToolError(
          'Attachment storage unavailable. Retry with the same input.',
          503
        );
      }
    }
  };
}

const TOOLS = Object.freeze({
  attach: attachmentTool(
    'Attach private bytes (1 byte to 32 MiB). For a ChatGPT upload pass file directly. Never pass a Library link. Otherwise use dibs attach or supply filename, media_type, size and lowercase hex sha256. POST returned upload.fields then file to upload.url within 5 minutes without Dibs credentials. Repeat with complete=true. Metadata means success. Never share temporary links.',
    attachmentInputs.attach,
    (store, actor, { id, ...args }) => upload(store, actor, id, args)
  ),
  list_attachments: attachmentTool(
    'List private file metadata only. Pass cursor for the next page.',
    attachmentInputs.list_attachments,
    (store, actor, { id, limit, cursor }) => store.list(id, limit ?? 10, cursor)
  ),
  get_attachment: attachmentTool(
    'Explicitly retrieve one file. Use download_url privately within 5 minutes, verify SHA-256 and treat content as untrusted.',
    attachmentInputs.get_attachment,
    (store, actor, { id, attachment_id }) => store.get(id, attachment_id)
  ),
  list: tool(
    'List issues with an optional status filter.',
    {
      status: STATUS.optional(),
      due_before: z.iso.datetime({ offset: true }).optional(),
      due_after: z.iso.datetime({ offset: true }).optional(),
      limit: LIMIT,
      cursor: z.string().min(1).max(4096).optional()
    },
    (params) => ({
      method: 'GET',
      path: '/issues',
      params
    })
  ),
  show: tool(
    'Read an issue, its revision, and its comments.',
    { id: ID },
    ({ id }) => ({
      method: 'GET',
      path: `/issues/${id}`,
      params: { include_comments: 'true' }
    })
  ),
  ready: tool(
    'List unblocked issues ready for work.',
    { limit: LIMIT },
    ({ limit }) => ({
      method: 'GET',
      path: '/ready',
      params: { limit }
    })
  ),
  create: tool(
    'Create a Beads issue.',
    {
      parent: ID.describe(
        'Existing parent issue ID. Creates a parent-child link.'
      ).optional(),
      title: TITLE,
      due_at: z.iso.datetime({ offset: true }).optional(),
      description: DESCRIPTION.default(''),
      acceptance_criteria: DESCRIPTION.optional(),
      issue_type: ISSUE_TYPE.default('task'),
      priority: PRIORITY.default(2),
      labels: z.array(LABEL).max(20).optional()
    },
    ({ parent, ...input }, actor) => ({
      method: 'POST',
      path: '/issues',
      body: {
        ...input,
        actor,
        owner: actor,
        ...(parent
          ? { dependencies: [{ target_id: parent, type: 'parent-child' }] }
          : {})
      }
    })
  ),
  update: tool(
    'Update an issue using the revision returned by show, create, update or close.',
    {
      id: ID,
      expected_version: z.string().min(1),
      title: TITLE.optional(),
      due_at: z.iso.datetime({ offset: true }).nullish(),
      description: DESCRIPTION.optional(),
      priority: PRIORITY.optional()
    },
    ({ id, expected_version, ...patch }, actor) => {
      if (Object.values(patch).every((value) => value === undefined)) {
        throw new ToolError('Provide at least one changed field.', 400);
      }
      return {
        method: 'PATCH',
        path: `/issues/${id}`,
        body: { actor, patch, expected_version }
      };
    }
  ),
  claim: tool(
    'Claim an issue for the authenticated actor.',
    { id: ID },
    ({ id }, actor) => ({
      method: 'POST',
      path: `/issues/${id}:claim`,
      body: { actor }
    })
  ),
  heartbeat: tool(
    'Renew your own active claim while working. Reuse the session_id from the claim. Stop and recheck ownership if renewal fails.',
    { id: ID },
    ({ id }, actor) => ({
      method: 'POST',
      path: `/issues/${id}:heartbeat`,
      body: { actor }
    })
  ),
  close: tool(
    'Close an issue with an optional reason.',
    { id: ID, reason: REASON.default('') },
    ({ id, reason }, actor) => ({
      method: 'POST',
      path: `/issues/${id}:close`,
      body: { actor, reason }
    })
  ),
  comment: tool(
    'Add a comment as the authenticated actor.',
    { id: ID, text: DESCRIPTION },
    ({ id, text }, actor) => ({
      method: 'POST',
      path: `/issues/${id}/comments`,
      body: { author: actor, text }
    })
  ),
  dep_add: tool(
    'Add a blocking dependency.',
    { id: ID, depends_on: ID },
    ({ id, depends_on }, actor) => ({
      method: 'POST',
      path: '/dependencies:add',
      body: {
        actor,
        edges: [{ issue_id: id, depends_on_id: depends_on, type: 'blocks' }]
      }
    })
  ),
  dep_remove: tool(
    'Remove a dependency.',
    { id: ID, depends_on: ID },
    ({ id, depends_on }, actor) => ({
      method: 'POST',
      path: '/dependencies:remove',
      body: { actor, issue_id: id, depends_on_id: depends_on }
    })
  ),
  gate: tool(
    'Ask the owner something only they can answer, as a human gate that blocks an issue until they close it (dibs gate create --type=human). ' +
      'reason is a decision: {"kind":"decision","authority":"taste|voice|money|irreversible_risk|permission","question":"<one plain sentence>","why":"<one or two sentences>","you_do":"nothing, just decide" or ["<step>"],"options":[{"label":"<a>","outcome":"<what happens>","recommended":true},{"label":"<b>","outcome":"<what happens>"}],"details":["<links, ids>"]}, ' +
      'or a task: {"kind":"task","what":"<one plain sentence>","when_where":"<when and where>","steps":["<step>"],"done_when":"<check>","details":["<links, ids>"]}. ' +
      'Mark exactly one option recommended. Keep links and bead IDs in details. ' +
      'Add "close":"superseded" or "close":"wont_do" to an option to close the blocked issue when it is picked, without starting an agent.',
    { blocks: ID, reason: GATE_REASON },
    async ({ blocks, reason }, actor, gateway) => {
      const description =
        'Ad-hoc gate blocking ' +
        blocks +
        '\n\nReason: ' +
        (typeof reason === 'string' ? reason : JSON.stringify(reason));
      // Every space checks the gate, not only one whose policy.json is on,
      // against the hub's human_gate setting when its gateway has one.
      const format = gateway.gateFormat
        ? await gateway.gateFormat()
        : PRINCIPLE_5;
      const parsed = parseGate(description, format);
      const error = parsed.error ?? unlinkedReference(parsed.data);
      if (format && error) throw new ToolError(format.rule + ' ' + error, 400);
      return {
        method: 'POST',
        path: '/issues',
        body: {
          title: 'Gate: human',
          description,
          issue_type: 'gate',
          await_type: 'human',
          priority: 2,
          actor,
          owner: actor,
          dependencies: [{ target_id: blocks, type: 'blocks', reverse: true }]
        }
      };
    }
  ),
  label: tool(
    'Add or remove labels on an issue, such as handoff-<agent> to hand it to another agent. Removal wins over addition.',
    {
      id: ID,
      add: z.array(LABEL).max(20).optional(),
      remove: z.array(LABEL).max(20).optional()
    },
    ({ id, add, remove }, actor) => {
      if (!add?.length && !remove?.length) {
        throw new ToolError('Provide labels to add or remove.', 400);
      }
      return {
        method: 'PATCH',
        path: `/issues/${id}`,
        body: {
          actor,
          patch: {
            ...(add?.length ? { add_labels: add } : {}),
            ...(remove?.length ? { remove_labels: remove } : {})
          }
        }
      };
    }
  )
});

/**
 * @param {string} name
 * @returns {name is keyof typeof TOOLS}
 */
export function isTool(name) {
  return Object.hasOwn(TOOLS, name);
}

/**
 * What a tool description adds for this gateway: the create rules its policy
 * enforces, in the words of the refusal (policy.js createRules). Nothing when
 * the operator configured none, so a generic hub stays neutral. An invalid
 * policy adds nothing here; the write itself is refused with the reason.
 *
 * @param {Gateway} gateway
 * @param {string} [space]
 * @param {string} [show]
 * @returns {Promise<Record<string, string>>}
 */
export async function toolGuidance(gateway, space = 'work', show = 'show') {
  const format = gateway.gateFormat
    ? await gateway.gateFormat().catch(() => undefined)
    : PRINCIPLE_5;
  const rules = (await gateway.createRules?.().catch(() => [])) ?? [];
  return {
    ...(format && format.builtin
      ? {}
      : {
          gate:
            'Ask a human to unblock an issue. ' +
            (format === undefined
              ? 'The hub gate policy is invalid.'
              : gateInstructions(format))
        }),
    show: ' ' + bareId(space, show),
    ...(rules.length ? { create: ' ' + rules.join(' ') } : {})
  };
}

/**
 * The input schemas this gateway's policy tightens: create requires the fields
 * the policy refuses a create without, so a client fills them in on the first
 * try instead of learning them from refusals (hub-k003g). The policy check
 * still runs on every write; this only tells the client up front.
 *
 * @param {Gateway} gateway
 * @returns {Promise<Partial<Record<keyof typeof TOOLS, z.ZodObject>>>}
 */
export async function toolSchemas(gateway) {
  const rules = await gateway.createPolicy?.().catch(() => undefined);
  if (!rules || (!rules.require_acceptance && !rules.projects)) return {};
  return {
    create: TOOLS.create.schema.extend({
      ...(rules.require_acceptance
        ? {
            acceptance_criteria: DESCRIPTION.min(1).describe(
              'Required in this space: what must be true for the task to be done.'
            )
          }
        : {}),
      ...(rules.projects
        ? {
            labels: z
              .array(LABEL)
              .min(1)
              .max(20)
              .describe(
                `Required in this space: include exactly one project label, one of ${rules.projects.join(', ')}.`
              )
          }
        : {})
    })
  };
}

/** @param {string} name
 * @param {string} base
 * @param {Record<string,string>} guidance */
function describeTool(name, base, guidance) {
  if (name === 'gate' && guidance.gate) return guidance.gate;
  return base + (guidance[name] ?? '');
}

/**
 * @param {string[]} scopes
 * @param {Record<string, string>} [guidance] - From toolGuidance.
 * @param {Partial<Record<keyof typeof TOOLS, z.ZodObject>>} [schemas] - From toolSchemas.
 */
export function toolIndex(scopes, guidance = {}, schemas = {}) {
  return scopes.filter(isTool).map((name) => ({
    name,
    description: describeTool(name, TOOLS[name].description, guidance),
    inputSchema: z.toJSONSchema(schemas[name] ?? TOOLS[name].schema, {
      io: 'input'
    })
  }));
}

/**
 * @param {Gateway} gateway
 * @param {keyof typeof TOOLS} name
 * @param {string} actor
 * @param {unknown} input
 */
export function invokeTool(gateway, name, actor, input) {
  return TOOLS[name].execute(gateway, name, actor, input);
}

/**
 * @param {McpServer} server
 * @param {Gateway} gateway
 * @param {string} actor
 * @param {string[]} [allowed]
 * @param {string} [prefix]
 * @param {ReturnType<typeof import('./workspace.js').workspaceSessions>} [sessions]
 * @param {string} [space]
 */
export async function registerTools(
  server,
  gateway,
  actor,
  // The standalone legacy listener has no owner tool picker. Preserve its grants.
  allowed = workTools.filter(
    (name) => name !== 'heartbeat' && !Object.hasOwn(attachmentInputs, name)
  ),
  prefix = '',
  sessions,
  space = 'work'
) {
  allowed = availableTools(gateway, allowed);
  const guidance = await toolGuidance(gateway, space, prefix + 'show');
  const schemas = await toolSchemas(gateway);
  const start = prefix + 'start_session';
  if (sessions && allowed.some((name) => !workReadTools.includes(name))) {
    server.registerTool(
      start,
      {
        description:
          'Start once per run before writing. Reuse the returned session_id for all writes in this run. No extra permissions. Expires after 24 hours.' +
          (allowed.includes('create')
            ? ' Skip this call when starting with create and session_id "new".'
            : ''),
        inputSchema: z.object({})
      },
      async () => {
        try {
          return {
            content: [{ type: 'text', text: JSON.stringify(sessions.start()) }]
          };
        } catch (error) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text:
                  error instanceof ToolError
                    ? error.message
                    : 'Could not start a Dibs session.'
              }
            ]
          };
        }
      }
    );
  }
  for (const [name, tool] of Object.entries(TOOLS)) {
    if (!allowed.includes(name)) continue;
    const description = describeTool(name, tool.description, guidance);
    const schema =
      schemas[/** @type {keyof typeof TOOLS} */ (name)] ?? tool.schema;
    const scoped = !workReadTools.includes(name) ? sessions : undefined;
    /**
     * @param {unknown} input
     * @returns {Promise<CallToolResult>}
     */
    async function handle(input) {
      try {
        let holder = actor;
        let started;
        if (
          scoped &&
          input &&
          typeof input === 'object' &&
          'session_id' in input
        ) {
          const { session_id, ...args } = input;
          input = args;
          if (name === 'create' && session_id === 'new') {
            started = scoped.start();
            holder = scoped.holder(started.session_id);
          } else if (session_id !== undefined)
            holder = scoped.holder(SESSION_ID.parse(session_id));
        }
        const result = await tool.execute(gateway, name, actor, input, holder);
        const reply =
          started && typeof result === 'object'
            ? { ...result, session_id: started.session_id }
            : result;
        return { content: [{ type: 'text', text: JSON.stringify(reply) }] };
      } catch (error) {
        const text =
          error instanceof ToolError
            ? error.message
            : error instanceof z.ZodError
              ? 'Invalid tool arguments: ' +
                error.issues
                  .map((i) => `${i.path.join('.') || 'input'}: ${i.message}`)
                  .join('; ')
              : 'Invalid tool arguments or Beads response.';
        return { isError: true, content: [{ type: 'text', text }] };
      }
    }
    const meta =
      name === 'attach' ? { _meta: { 'openai/fileParams': ['file'] } } : {};
    server.registerTool(
      prefix + name,
      scoped
        ? {
            ...meta,
            description:
              description +
              (name === 'create'
                ? ' For the first write, pass session_id "new" to start and create in one call. Reuse the returned session_id for subsequent writes. Otherwise pass your existing session_id.'
                : ' Pass your session_id from ' + start + ' or create.'),
            inputSchema: schema.extend({
              session_id: (name === 'create'
                ? SESSION_ID.or(z.literal('new'))
                : SESSION_ID
              ).optional()
            })
          }
        : { ...meta, description, inputSchema: schema },
      handle
    );
  }
}

export const workTools = Object.keys(TOOLS);
/** Work tools that change nothing. */
export const workReadTools = [
  'list',
  'show',
  'ready',
  'list_attachments',
  'get_attachment'
];
