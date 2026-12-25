import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import {
  LABEL,
  PROJECT_LABEL,
  activity,
  activityFilters,
  readyFilters
} from './activity.js';
import { readTokenFile } from './cache.js';
import { ClaimConflict, guardClaim } from './claim-guard.js';
import {
  BUILT_IN_GATE,
  gateFormat,
  gateInstructions,
  parseGate,
  unlinkedReference
} from './human-gate.js';
import { FORGED_ANSWER, forgesAnswer } from './inbox.js';
import {
  createRules,
  invalidPolicy,
  loadPolicy,
  markForReview,
  noteUnqueued,
  refusal
} from './policy.js';
import { UnknownProject, resolveFilters, resolveLabels } from './projects.js';
import {
  SECTIONS,
  briefPage,
  compactIssue,
  isRankedCursor,
  rankedPage,
  sectionPage
} from './views.js';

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
const STATUS = z.enum(['open', 'in_progress', 'blocked', 'closed', 'deferred']);
const ISSUE_TYPE = z.enum(['task', 'bug', 'feature', 'epic', 'chore']);
// A gate reason as JSON text or the object itself. parseGate checks the shape,
// so the assistant gets its message rather than a generic schema error.
const GATE_REASON = z.union([z.string(), z.record(z.string(), z.unknown())]);

/** @typedef {Pick<import('./policy.js').Policy, 'require_acceptance' | 'projects' | 'project_repos' | 'retired_labels'>} CreatePolicy */
/** @typedef {{method: string, path: string, params?: Record<string, string | string[] | number | undefined>, body?: object, note?: string}} CoreRequest */
/**
 * gateFormat reads the hub's human_gate setting; a gateway without one checks
 * gates against the built-in format.
 *
 * createRules reads the create rules the hub's policy enforces; a gateway
 * without one enforces none.
 *
 * @typedef {((name: string, actor: string, request: CoreRequest) => Promise<unknown>) & {gateFormat?: () => Promise<import('./human-gate.js').GateFormat | false>, createRules?: () => Promise<string[]>, createPolicy?: () => Promise<CreatePolicy | undefined>}} Gateway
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
    if (forgesAnswer(body)) throw new ToolError(FORGED_ANSWER, 400);
    // The policy's operation for each write a tool sends: a label edit is an
    // issues.update, so dispatch labels stay with dispatch_actors (policy.js).
    const operation =
      method === 'POST' && path === '/issues'
        ? 'issues.create'
        : name === 'create_batch' && path === '/issues:batchApply'
          ? 'issues.batchApply'
          : method === 'PATCH' && /^\/issues\/[^/]+$/.test(path)
            ? 'issues.update'
            : undefined;
    const rules = operation && (await policy());
    if (rules && operation) {
      const reason = refusal(rules, operation, body, actor);
      if (reason) throw new ToolError(reason, 400);
      body = structuredClone(body);
      markForReview(rules, body, actor);
      noteUnqueued(rules, operation, body, actor);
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
          async (id) => {
            const row = await gateway('show', actor, {
              method: 'GET',
              path: '/issues/' + id
            });
            if (name === 'defer' || name === 'undefer')
              checkDeferral(
                row,
                /** @type {Record<string,unknown>} */ (body),
                name
              );
            return row;
          }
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
        for (const part of Array.isArray(value) ? value : [value])
          url.searchParams.append(key, String(part));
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
 * @param {(input: z.output<z.ZodObject<Shape>>, result: unknown, request: CoreRequest, read: (request: CoreRequest) => Promise<unknown>) => unknown} [finish]
 * Shapes a read's reply. It may read further pages.
 */
function tool(description, shape, buildRequest, finish) {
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
      const request = await buildRequest(parsed, holder, gateway);
      const reply = await gateway(name, actor, request);
      const result = finish
        ? await finish(parsed, reply, request, (next) =>
            gateway(name, actor, next)
          )
        : reply;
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
const UPDATE_FIELDS = {
  title: TITLE.optional(),
  due_at: z.iso.datetime({ offset: true }).nullish(),
  description: DESCRIPTION.optional(),
  acceptance_criteria: DESCRIPTION.min(1)
    .regex(/\S/, 'State what must be true for the task to be done.')
    .optional(),
  priority: PRIORITY.optional()
};
const PATCHABLE = Object.keys(UPDATE_FIELDS);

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

// The normal claim guard fences this snapshot with the revision and assignee.
// A timed --defer can leave the task open. Clearing it must preserve status.
/** @param {unknown} snapshot
 * @param {Record<string,unknown>} edit
 * @param {string} action */
function checkDeferral(snapshot, edit, action) {
  const row = z
    .object({
      status: z.string(),
      issue_type: z.string(),
      defer_until: z.string().nullish()
    })
    .parse(snapshot);
  if (row.issue_type === 'gate' || !['open', 'deferred'].includes(row.status))
    throw new ToolError(
      'Only open or deferred tasks can change deferral. Release your own claim first.',
      409
    );
  if (action === 'undefer' && row.status !== 'deferred' && !row.defer_until)
    throw new ToolError('Task is not deferred.', 409);
  edit.expected_status = row.status;
}

/**
 * Run a project lookup against this space's own policy. An unreadable policy
 * links no repositories, so plain labels keep working.
 *
 * @template T
 * @param {Gateway} gateway
 * @param {(policy: CreatePolicy | undefined) => T} lookup
 */
async function withProjects(gateway, lookup) {
  const policy = await gateway.createPolicy?.().catch(() => undefined);
  try {
    return lookup(policy);
  } catch (error) {
    if (error instanceof UnknownProject)
      throw new ToolError(error.message, 400);
    throw error;
  }
}

/**
 * A create's labels with each project under its current label.
 *
 * @param {Gateway} gateway
 * @param {string[] | undefined} labels
 */
async function projectLabels(gateway, labels) {
  return labels
    ? {
        labels: await withProjects(gateway, (policy) =>
          resolveLabels(policy, labels)
        )
      }
    : {};
}

/**
 * @param {unknown} page
 * @param {string} [note]
 */
const withNote = (page, note) =>
  note && page && typeof page === 'object'
    ? { ...page, note: 'note' in page ? page.note + ' ' + note : note }
    : page;

/** @param {string} message */
const badRequest = (message) => new ToolError(message, 400);

/**
 * Resolve the project names in a read's filters. The note tells the caller what
 * a filter could not cover, and is absent when it covered everything.
 *
 * @template {import('./projects.js').LabelFilters} T
 * @param {Gateway} gateway
 * @param {T} params
 */
async function projectFilters(gateway, params) {
  const { filters, unmatched } = await withProjects(gateway, (policy) =>
    resolveFilters(policy, params)
  );
  return {
    filters,
    ...(unmatched.length
      ? {
          note: `Tasks labelled only ${unmatched.join(', ')} are not included: label_any was already in use. Pass the project in label_any to include them.`
        }
      : {})
  };
}

const BRIEF = z
  .boolean()
  .optional()
  .describe(
    'Return compact rows: title, state, labels, claim (active, expired or unleased) and counts. Omit for full rows with text, metadata, dependencies and timestamps.'
  );

const TOOLS = Object.freeze({
  list: tool(
    'Filter issues before pagination. To look something up, pass q with brief true: the best title or ID match comes first. For recent closures use status closed with closed_after. Keep filters unchanged when passing next_cursor as cursor.',
    {
      status: STATUS.or(
        z.array(STATUS).min(1).max(STATUS.options.length)
      ).optional(),
      ...activityFilters.shape,
      q: z
        .string()
        .trim()
        .min(1)
        .max(255)
        .optional()
        .describe(
          'Search title or ID, case insensitive. Matches one phrase, so prefer a distinctive word.'
        ),
      closed_after: z.iso.datetime({ offset: true }).optional(),
      closed_before: z.iso.datetime({ offset: true }).optional(),
      brief: BRIEF,
      due_before: z.iso.datetime({ offset: true }).optional(),
      due_after: z.iso.datetime({ offset: true }).optional(),
      limit: LIMIT,
      cursor: z.string().min(1).max(4096).optional()
    },
    async (params, _, gateway) => {
      const { filters, note } = await projectFilters(gateway, params);
      return {
        ...(note ? { note } : {}),
        method: 'GET',
        path: '/issues',
        params: {
          ...filters,
          brief: params.brief ? 'true' : undefined,
          // A search reads whole core pages, ranks them and cuts its own page.
          // A cursor core issued continues in core's order.
          ...(params.q && (!params.cursor || isRankedCursor(params.cursor))
            ? { limit: 100, cursor: undefined }
            : {})
        }
      };
    },
    async (input, first, request, read) => {
      const { limit, cursor, brief, ...filters } = input;
      const { q } = filters;
      let page = first;
      if (q && (!cursor || isRankedCursor(cursor))) {
        /** @param {CoreRequest['params']} params */
        const again = (params) =>
          read({ ...request, params: { ...request.params, ...params } });
        page =
          (await rankedPage(
            async (next) => (next ? again({ cursor: next }) : first),
            { q, limit, cursor, filters },
            badRequest
          )) ??
          // Too many matches to rank: newest first, and say so.
          withNote(
            await again({ limit }),
            'Too many matches to rank, so these are newest first. Narrow q or add filters for the best match first.'
          );
      }
      return withNote(brief ? briefPage(page) : page, request.note);
    }
  ),
  show: tool(
    'Read an issue. Start with view "compact": current state, revision, claim and lease, bounded text and the latest comments, naming whatever it shortened. Then use section for the full text or comment history. The default view "full" returns everything at once and can be very long.',
    {
      id: ID,
      view: z.enum(['compact', 'full']).default('full'),
      section: z
        .enum(SECTIONS)
        .optional()
        .describe(
          'Read only this part in full, in pages. Comments come newest first. Replaces view.'
        ),
      cursor: z
        .string()
        .min(1)
        .max(255)
        .optional()
        .describe('next_cursor from the previous page of the same section.')
    },
    ({ id, section, cursor }) => {
      if (cursor && !section)
        throw badRequest('cursor continues a section. Pass section as well.');
      return {
        method: 'GET',
        path: `/issues/${id}`,
        params:
          section && section !== 'comments'
            ? undefined
            : { include_comments: 'true' }
      };
    },
    ({ view, section, cursor }, issue) =>
      section
        ? sectionPage(issue, section, cursor, badRequest)
        : view === 'compact'
          ? compactIssue(issue)
          : issue
  ),
  ready: tool(
    'List actionable issues as in dibs ready. Excludes epics and parked work unless the parked label is requested (epics stay excluded). Set brief for compact rows. If has_more is true, narrow the filters or raise limit (max 100). There is no cursor.',
    { ...activityFilters.shape, brief: BRIEF, limit: LIMIT },
    async (params, _, gateway) => {
      const { filters, note } = await projectFilters(gateway, params);
      return {
        ...(note ? { note } : {}),
        method: 'GET',
        path: '/ready',
        params: {
          ...readyFilters(params),
          ...filters,
          brief: params.brief ? 'true' : undefined
        }
      };
    },
    ({ brief }, page, { note }) =>
      withNote(brief ? briefPage(page) : page, note)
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
      labels: z
        .array(PROJECT_LABEL)
        .max(20)
        .optional()
        .describe(
          'Name a project by its label, such as repo:myapp, or its GitHub repository as owner/name.'
        )
    },
    async ({ parent, ...input }, actor, gateway) => ({
      method: 'POST',
      path: '/issues',
      body: {
        ...input,
        ...(await projectLabels(gateway, input.labels)),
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
      ...UPDATE_FIELDS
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
  defer: tool(
    'Snooze an open task until an ISO timestamp with time zone. Omit until to defer indefinitely. Release a claim first. A reason appends to notes.',
    {
      id: ID,
      until: z.iso.datetime({ offset: true }).optional(),
      reason: z.string().trim().min(1).max(16000).optional()
    },
    ({ id, until, reason }, actor) => ({
      method: 'PATCH',
      path: `/issues/${id}`,
      body: {
        actor,
        patch: {
          status: 'deferred',
          defer_until: until ?? null,
          ...(reason ? { append_notes: reason } : {})
        }
      }
    })
  ),
  undefer: tool(
    'Clear a snooze on an open or deferred task. Dependencies still determine readiness.',
    { id: ID },
    ({ id }, actor) => ({
      method: 'PATCH',
      path: `/issues/${id}`,
      body: { actor, patch: { status: 'open', defer_until: null } }
    })
  ),
  unclaim: tool(
    'Release your own claim with the same session that claimed it. The task returns to the queue.',
    { id: ID },
    ({ id }, actor) => ({
      method: 'POST',
      path: `/issues/${id}:release`,
      body: { actor }
    })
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
        : BUILT_IN_GATE;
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
    : BUILT_IN_GATE;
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
              .array(PROJECT_LABEL)
              .min(1)
              .max(20)
              .describe(
                `Required in this space: include exactly one project label, one of ${rules.projects.join(', ')}. A linked GitHub repository as owner/name also works.`
              )
          }
        : {})
    })
  };
}

const batchKey = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/);
/** @param {typeof TOOLS.create.schema | Awaited<ReturnType<typeof toolSchemas>>["create"]} [create] */
function graphSchema(create = TOOLS.create.schema) {
  return z.strictObject({
    idempotency_key: z.string().trim().min(1).max(128),
    items: z
      .array(
        create.omit({ parent: true }).extend({
          key: batchKey.describe('Unique name within this batch.'),
          parent_key: batchKey.optional(),
          depends_on: z
            .array(batchKey)
            .max(49)
            .default([])
            .describe('Keys in this batch that must finish before this task.')
        })
      )
      .min(1)
      .max(50)
  });
}
const batchSchema = graphSchema();

/** @param {unknown} value */
function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/**
 * The first ID fences the entire atomic write, including concurrent retries.
 * A session is attribution, not retry identity. The approved actor survives reconnects.
 *
 * @param {Gateway} gateway
 * @param {string} actor
 * @param {string} holder
 * @param {string} prefix
 * @param {unknown} input
 */
export async function createBatch(gateway, actor, holder, prefix, input) {
  const { idempotency_key, items } = batchSchema.parse(input);
  const keys = new Set(items.map((item) => item.key));
  if (keys.size !== items.length)
    throw new ToolError('Use unique item keys.', 400);
  const hash = digest(items);
  const ids = items.map(
    (_, i) => prefix + '-' + digest([actor, idempotency_key, i]).slice(0, 20)
  );
  const result = {
    ids: Object.fromEntries(items.map(({ key }, i) => [key, ids[i]]))
  };
  const creates = [];
  const edges = [];
  for (const [
    i,
    { key, parent_key, depends_on, ...fields }
  ] of items.entries()) {
    creates.push({
      kind: 'create',
      create: {
        ...fields,
        ...(await projectLabels(
          gateway,
          /** @type {string[] | undefined} */ (fields.labels)
        )),
        key,
        id: ids[i],
        owner: holder,
        ...(i === 0 ? { metadata: { dibs_batch: hash } } : {})
      }
    });
    const refs = parent_key ? [parent_key, ...depends_on] : depends_on;
    if (
      new Set(refs).size !== refs.length ||
      refs.some((ref) => ref === key || !keys.has(ref))
    )
      throw new ToolError(
        'Use distinct keys of other items for parent_key and depends_on.',
        400
      );
    for (const ref of refs)
      edges.push({
        kind: 'dep_add',
        dep_add: {
          source: { key },
          target: { key: ref },
          type: ref === parent_key ? 'parent-child' : 'blocks'
        }
      });
  }
  if (creates.length + edges.length > 1000)
    throw new ToolError('At most 1000 tasks and links combined.', 400);
  async function committed() {
    let row;
    try {
      row = await gateway('show', actor, {
        method: 'GET',
        path: '/issues/' + ids[0]
      });
    } catch (error) {
      if (error instanceof ToolError && error.status === 404) return false;
      throw error;
    }
    const receipt = z.object({
      id: z.literal(ids[0]),
      metadata: z.object({ dibs_batch: z.literal(hash) })
    });
    if (!receipt.safeParse(row).success)
      throw new ToolError(
        'Batch key already used. Retry with the original items or choose a new key for new work.',
        409
      );
    return true;
  }
  if (await committed()) return result;
  try {
    await gateway('create_batch', actor, {
      method: 'POST',
      path: '/issues:batchApply',
      body: { actor: holder, items: [...creates, ...edges] }
    });
  } catch (error) {
    if (!(await committed())) throw error;
  }
  return result;
}

/** @param {string} name
 * @param {string} base
 * @param {Record<string,string>} guidance
 * @param {string[]} allowed
 * @param {string} prefix */
function describeTool(name, base, guidance, allowed, prefix = '') {
  if (name === 'claim') {
    const writes = [...RENEWS_LEASE]
      .filter((key) => allowed.includes(key))
      .map((key) => prefix + key);
    const renewal = allowed.includes('heartbeat')
      ? `Use ${prefix}heartbeat about once a minute while active.`
      : writes.length
        ? `No direct heartbeat grant. Genuine progress via ${writes.join(' or ')} attempts renewal. Never send filler.`
        : 'No renewal granted. Finish within the lease.';
    const verify = allowed.includes('show')
      ? ` Verify holder and lease_expires_at with ${prefix}show.`
      : ' Stop at the last confirmed expiry.';
    return (
      base +
      (guidance[name] ?? '') +
      ` Repeating claim does not renew. Keep the same identity. ${renewal}${verify} Stop on failure or lapse.`
    );
  }
  if ((name === 'ready' || name === 'list') && allowed.includes('show'))
    return base + ` Then read one task with ${prefix}show and view "compact".`;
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
    description: describeTool(name, TOOLS[name].description, guidance, scopes),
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
 * @param {Pick<McpServer, 'registerTool'>} server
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
    (name) => !['heartbeat', 'defer', 'undefer', 'unclaim'].includes(name)
  ),
  prefix = '',
  sessions,
  space = 'work'
) {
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
  /** @type {Array<[string,{description:string,schema:z.ZodObject,execute:typeof TOOLS.create.execute}]>} */
  const available = Object.entries(TOOLS).filter(([name]) =>
    allowed.includes(name)
  );
  if (allowed.includes('list')) {
    server.registerTool(
      prefix + 'activity',
      {
        description:
          'Read current holders, expired and unleased tasks, blocked work, ready IDs and human gate headlines in this Space. Filter by labels before pagination, using each gate’s own labels. Counts cover one page per section. Check truncated and unavailable before reporting totals.',
        inputSchema: activityFilters,
        annotations: { readOnlyHint: true }
      },
      async (input) => {
        let project;
        try {
          project = await projectFilters(gateway, input);
        } catch (error) {
          if (!(error instanceof ToolError)) throw error;
          return {
            isError: true,
            content: [{ type: 'text', text: error.message }]
          };
        }
        const result = await activity(
          (path, params) =>
            gateway(path === '/ready' ? 'ready' : 'list', actor, {
              method: 'GET',
              path,
              params
            }),
          allowed.includes('ready'),
          Date.now,
          project.filters
        );
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(withNote(result, project.note))
            }
          ]
        };
      }
    );
  }
  if (['create', 'dep_add', 'show'].every((name) => allowed.includes(name))) {
    available.push([
      'create_batch',
      {
        description:
          'Create a whole graph atomically. Use a fresh idempotency_key per plan. Retry unchanged with the same key and connection to recover the key-to-ID map. Parent and blocker keys refer only to this batch.' +
          (guidance.create ?? ''),
        schema: graphSchema(schemas.create),
        execute: (gateway, _name, actor, input, holder = actor) =>
          createBatch(
            gateway,
            actor,
            holder,
            space === 'work' ? workPrefix : space,
            input
          )
      }
    ]);
  }
  for (const [name, tool] of available) {
    const starts = name === 'create' || name === 'create_batch';
    const description = describeTool(
      name,
      tool.description,
      guidance,
      allowed,
      prefix
    );
    const schema =
      (name === 'create' ? schemas.create : undefined) ?? tool.schema;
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
          if (starts && session_id === 'new') {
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
    server.registerTool(
      prefix + name,
      scoped
        ? {
            description:
              description +
              (starts
                ? ' For the first write, pass session_id "new" to start and create in one call. Reuse the returned session_id for subsequent writes. Otherwise pass your existing session_id.'
                : ' Pass your session_id from ' + start + ' or create.'),
            inputSchema: schema.extend({
              session_id: (starts
                ? SESSION_ID.or(z.literal('new'))
                : SESSION_ID
              ).optional()
            })
          }
        : { description, inputSchema: schema },
      handle
    );
  }
}

export const workTools = Object.keys(TOOLS);
/** Work tools that change nothing. */
export const workReadTools = ['list', 'show', 'ready'];
