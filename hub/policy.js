import { basename, join } from 'node:path';
import { z } from 'zod';
import { createFileCache } from './cache.js';
import { gateFormat, parseGate, unlinkedReference } from './human-gate.js';

const POLICY = z.strictObject({
  require_acceptance: z.boolean().default(false),
  // The labels that name a project. When set, every new work item carries
  // exactly one, so each project has its own queue and nothing lands in an
  // unlabelled heap. A trailing * matches any suffix, as in "repo:*".
  projects: z.array(z.string().min(1)).optional(),
  // An operator can retire a label without preventing removal from old tasks.
  // For repo: labels it also names the project's former labels, so reads under
  // either name find both and creates use the current one (projects.js).
  retired_labels: z.record(z.string().min(1), z.string().min(1)).optional(),
  // The GitHub repositories of each project label, former names included, as
  // in {"repo:app": ["me/app", "me/old-app"]}. Callers may then pass owner/name.
  project_repos: z
    .record(
      z.string().min(1),
      z.array(z.string().regex(/^[\w.-]+\/[\w.-]+$/)).min(1)
    )
    .optional(),
  // Labels an agent runner picks work up by (ops-dispatch: dispatch, ci-review,
  // github-actions), and the machines that may add them. Absent means any
  // machine may; set both so a leaked cloud or bot credential cannot hand work
  // to an agent that holds the operator's keys.
  dispatch_labels: z.array(z.string().min(1)).optional(),
  dispatch_actors: z.array(z.string().min(1)).optional(),
  // Machines, such as chat bots, that may add those labels only for work the
  // owner approves. The gateway adds REVIEW_LABEL to the same write, and
  // ops-dispatch then opens a draft PR, which never merges itself.
  dispatch_review_actors: z.array(z.string().min(1)).optional(),
  // Machines that may write memories, which every session's prime reads verbatim.
  memory_actors: z.array(z.string().min(1)).optional(),
  // The human-gate format. Absent keeps the built-in decision
  // and task shapes; false accepts any reason; an object replaces them with a
  // JSON Schema, the rule its errors start with, and valid examples that a
  // refusal corrects the agent's reason from.
  human_gate: z
    .union([
      z.literal(false),
      z
        .strictObject({
          rule: z.string().min(1),
          schema: z.record(z.string(), z.unknown()),
          examples: z.array(z.record(z.string(), z.unknown())).min(1)
        })
        .superRefine((setting, ctx) => {
          let format;
          try {
            format = gateFormat(setting);
          } catch (error) {
            ctx.addIssue({
              code: 'custom',
              path: ['schema'],
              message: `Not a JSON Schema zod can read: ${/** @type {Error} */ (error).message}`
            });
            return;
          }
          if (!format) return;
          setting.examples.forEach((example, i) => {
            if (!format.schema.safeParse(example).success)
              ctx.addIssue({
                code: 'custom',
                path: ['examples', i],
                message: 'Each example must pass the schema.'
              });
          });
        })
    ])
    .optional()
});

/** Label lists that only take labels away. */
const REMOVING = new Set([
  'remove',
  'remove_labels',
  'remove_prefixes',
  'exclude_labels'
]);

/**
 * Every label a write could add, in any create, update or batch envelope.
 * Walks the whole body, so a new envelope shape cannot slip past: a list
 * under any key naming labels counts unless the key only removes, or sits in
 * opaque user metadata.
 *
 * @param {unknown} value
 * @param {boolean} [inLabels]
 * @returns {string[]}
 */
function addedLabels(value, inLabels = false) {
  if (Array.isArray(value))
    return value.flatMap((item) =>
      typeof item === 'string'
        ? inLabels
          ? [item]
          : []
        : addedLabels(item, inLabels)
    );
  const input = record(value);
  if (!input) return [];
  return Object.entries(input).flatMap(([key, item]) =>
    // User metadata is opaque to core: a `labels` key there adds no label.
    REMOVING.has(key) || key === 'metadata'
      ? []
      : addedLabels(item, inLabels || /label/i.test(key))
  );
}

/** @typedef {z.output<typeof POLICY>} Policy */

/** Marks work whose PR waits for the owner: EXTERNAL_LABEL in ops/dispatch.py. */
export const REVIEW_LABEL = 'external-input';

/**
 * Whether a machine's dispatched work waits for the owner. The stricter list
 * wins when a machine is on both.
 *
 * @param {Policy | undefined} policy
 * @param {string} [machine]
 */
export function needsReview(policy, machine) {
  return policy?.dispatch_review_actors?.includes(machine ?? '') ?? false;
}

/**
 * Add REVIEW_LABEL, in place, to every list that adds a dispatch label.
 *
 * @param {Policy} policy
 * @param {unknown} value
 * @param {string} [machine]
 * @param {boolean} [inLabels]
 */
export function markForReview(policy, value, machine, inLabels = false) {
  if (!needsReview(policy, machine)) return;
  if (Array.isArray(value)) {
    if (
      inLabels &&
      value.some((label) => policy.dispatch_labels?.includes(label)) &&
      !value.includes(REVIEW_LABEL)
    )
      value.push(REVIEW_LABEL);
    for (const item of value) markForReview(policy, item, machine, inLabels);
    return;
  }
  for (const [key, item] of Object.entries(record(value) ?? {}))
    if (!REMOVING.has(key.toLowerCase()) && key !== 'metadata')
      markForReview(policy, item, machine, inLabels || /label/i.test(key));
}

/** Starts the note on a bug no worker will take. scripts/beads-attribution.py
 * prints the note to whoever filed it. */
export const UNQUEUED_NOTE = 'Not queued when filed:';

/**
 * Say on each new P1 bug, in place, that no worker will take it: it names a
 * repository but carries no dispatch label. Filing it stays allowed. The note
 * names who can queue it, because a machine outside dispatch_actors cannot, and
 * two P1 bugs once sat ready with nobody told (hub-t0ila).
 *
 * @param {Policy} policy
 * @param {string} operation
 * @param {unknown} body
 * @param {string} [machine]
 */
export function noteUnqueued(policy, operation, body, machine) {
  const queues = policy.dispatch_labels;
  if (!queues?.length) return;
  const queue = queues.includes('dispatch') ? 'dispatch' : queues[0];
  const allowed =
    needsReview(policy, machine) ||
    (policy.dispatch_actors?.includes(machine ?? '') ?? true);
  for (const issue of createdIssues(operation, body)) {
    const labels = addedLabels(issue);
    if (
      issue.issue_type !== 'bug' ||
      (issue.priority !== 0 && issue.priority !== 1) ||
      issue.assignee ||
      !labels.some((label) => label.startsWith('repo:')) ||
      // needs:* already routes the bug to a specialist.
      labels.some(
        (label) => queues.includes(label) || label.startsWith('needs:')
      )
    )
      continue;
    const note =
      `${UNQUEUED_NOTE} no worker takes a bug without the ${queue} label. ` +
      (allowed
        ? 'Add it unless someone is already on this.'
        : `Machine ${machine} may not add it; a machine in dispatch_actors (policy.json) can.`);
    issue.notes =
      typeof issue.notes === 'string' && issue.notes.trim()
        ? issue.notes + '\n' + note
        : note;
  }
}

/**
 * Whether an update could take REVIEW_LABEL off an issue: by name, by prefix,
 * or by replacing the whole label list with one that lacks it. Core reads keys
 * in any letter case, so this does too.
 *
 * @param {unknown} value
 * @param {string} [key]
 * @param {boolean} [inLabels]
 * @returns {boolean}
 */
function dropsReview(value, key = '', inLabels = false) {
  if (Array.isArray(value)) {
    const labels = value.filter((item) => typeof item === 'string');
    if (labels.length < value.length)
      return value.some((item) => dropsReview(item, key, inLabels));
    if (!inLabels || key === 'add' || key === 'add_labels') return false;
    if (key === 'remove_prefixes')
      return labels.some((prefix) => REVIEW_LABEL.startsWith(prefix.trim()));
    const named = labels.some((label) => label.trim() === REVIEW_LABEL);
    return REMOVING.has(key) ? named : !named;
  }
  return Object.entries(record(value) ?? {}).some(([name, item]) => {
    const lower = name.toLowerCase();
    // A new issue has no mark to lose, and user metadata adds no label.
    if (lower === 'create' || lower === 'metadata') return false;
    return dropsReview(item, lower, inLabels || lower.includes('label'));
  });
}

/** @param {string} directory
 * @param {string} space */
export function policyPath(directory, space) {
  return join(
    directory,
    space === 'work' ? 'policy.json' : 'space-' + space + '-policy.json'
  );
}

/** @param {string} file */
export function invalidPolicy(file) {
  return `The hub write policy is invalid. The hub owner must fix ${basename(file)}.`;
}

const EMPTY_POLICY = Object.freeze(POLICY.parse({}));
const policyCache = createFileCache((text) => POLICY.parse(JSON.parse(text)));

/**
 * Read the operator's write policy. A missing file means no rules, so a hub
 * stays generic until its operator opts in. The parsed policy is cached in
 * memory and invalidated on file change, so edits apply without a restart.
 *
 * @param {string} file
 * @returns {Promise<Policy>}
 */
export async function loadPolicy(file) {
  return (await optionalPolicy(file)) ?? EMPTY_POLICY;
}

/** @param {string} file */
export async function optionalPolicy(file) {
  try {
    return await policyCache.get(file);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT')
      return undefined;
    throw error;
  }
}

/** @param {unknown} value */
const record = (value) =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? /** @type {Record<string, unknown>} */ (value)
    : undefined;

/**
 * The issue bodies a write creates, for each core create envelope.
 *
 * @param {string} operation
 * @param {unknown} body
 * @returns {Record<string, unknown>[]}
 */
export function createdIssues(operation, body) {
  const input = record(body);
  if (!input) return [];
  if (operation === 'issues.create') return [input];
  const items = Array.isArray(input.items) ? input.items : [];
  if (operation === 'issues.batchCreate')
    return items.map(record).filter((item) => item !== undefined);
  if (operation === 'issues.batchApply')
    return items
      .map((item) => record(record(item)?.create))
      .filter((item) => item !== undefined);
  return [];
}

/**
 * Explain why a write breaks the policy, or return undefined when it may pass.
 * The message names the fix.
 *
 * @param {Policy} policy
 * @param {string} operation
 * @param {unknown} body
 * @param {string} [machine] - The authenticated machine, never a body field.
 * @returns {string | undefined}
 */
export function refusal(policy, operation, body, machine) {
  if (
    policy.memory_actors &&
    operation === 'memories.remember' &&
    !policy.memory_actors.includes(machine ?? '')
  )
    return (
      `Machine ${machine} may not write memories: every session reads them as context. ` +
      'Put the note on a bead instead, or ask the hub owner to add this machine to memory_actors in policy.json.'
    );
  if (policy.retired_labels) {
    for (const label of addedLabels(body)) {
      if (Object.hasOwn(policy.retired_labels, label))
        return `Label ${label} is retired. Use ${policy.retired_labels[label]} instead.`;
    }
  }
  const review = needsReview(policy, machine);
  const listed = policy.dispatch_actors?.includes(machine ?? '') ?? true;
  if (
    policy.dispatch_review_actors &&
    (review || !listed) &&
    (operation === 'issues.update' || operation === 'issues.batchApply') &&
    dropsReview(body)
  )
    return (
      `Machine ${machine} may not remove ${REVIEW_LABEL} or replace a label list without it: it keeps dispatched work waiting for the owner. ` +
      'Use --add-label and --remove-label for other labels.'
    );
  if (
    !listed &&
    !review &&
    addedLabels(body).some((label) => policy.dispatch_labels?.includes(label))
  )
    return (
      `Machine ${machine} may not add ${policy.dispatch_labels?.join(', ')}: they start an agent with the operator's credentials. ` +
      'Create the bead without them; a machine in dispatch_actors (policy.json) can label it.'
    );
  const issues = createdIssues(operation, body);
  for (const issue of issues) {
    if (issue.await_type !== 'human') continue;
    const format = gateFormat(policy.human_gate);
    const parsed = parseGate(issue.description, format);
    const error = parsed.error ?? unlinkedReference(parsed.data);
    if (format && error) return format.rule + ' ' + error;
  }
  const work = issues.filter(
    (issue) =>
      // A gate is a wait condition, not work: closing it is its done-when.
      issue.issue_type !== 'gate' &&
      // An event records a change that already happened (bd set-state).
      issue.issue_type !== 'event' &&
      issue.await_type === undefined
  );
  // Name every missing field in one refusal, so one corrected create lands.
  const problems = [];
  if (
    policy.require_acceptance &&
    work.some(
      (issue) =>
        typeof issue.acceptance_criteria !== 'string' ||
        !issue.acceptance_criteria.trim()
    )
  )
    problems.push(ACCEPTANCE_RULE);
  const projects = policy.projects;
  if (
    projects &&
    work.some(
      (issue) =>
        addedLabels(issue).filter((label) => isProject(projects, label))
          .length !== 1
    )
  )
    problems.push(
      'Name the project, so the owner and each queue see only their own work: ' +
        projectLabelRule(projects) +
        ' ' +
        "For example dibs create ... -l app,repo:myapp, or -l personal for the owner's own tasks."
    );
  return problems.length ? problems.join(' ') : undefined;
}

/** What a create without a done-when is refused with, and what guidance quotes. */
export const ACCEPTANCE_RULE =
  'This hub requires acceptance criteria on every new issue. Add a done-when: ' +
  'dibs create ... --acceptance "<done when>", or acceptance_criteria in the request.';

/**
 * The create rules this policy enforces, in the words its refusals use. The
 * conventions page and the create tool description quote these, so a hub
 * tells agents only the rules its operator configured (hub-0fyi.54).
 *
 * @param {Pick<Policy, 'require_acceptance' | 'projects'>} policy
 * @returns {string[]}
 */
export function createRules(policy) {
  return [
    ...(policy.require_acceptance ? [ACCEPTANCE_RULE] : []),
    ...(policy.projects ? [projectLabelRule(policy.projects)] : [])
  ];
}

/** @param {string[]} projects */
export function projectLabelRule(projects) {
  return `For the project label (-l), give every new issue exactly one of ${projects.join(', ')}.`;
}

/**
 * @param {string[]} projects
 * @param {string} label
 */
function isProject(projects, label) {
  return projects.some((project) =>
    project.endsWith('*')
      ? label.startsWith(project.slice(0, -1)) &&
        label.length > project.length - 1
      : label === project
  );
}
