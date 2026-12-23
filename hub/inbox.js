// What the owner's answer on the owner page means, and how it reaches the work
// that was waiting for it.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { acceptedAnswer } from './human-gate.js';
import { REVIEW_LABEL, loadPolicy, needsReview, policyPath } from './policy.js';

/** @import { parseGate } from './human-gate.js' */

/** @typedef {NonNullable<ReturnType<typeof parseGate>['data']>} Ask */

/**
 * A picked option that settles the waiting work.
 *
 * @typedef {'superseded'|'wont_do'} Outcome
 */
const closeWords = { superseded: 'Superseded', wont_do: "Won't do" };

const issue = z.object({
  id: z.string(),
  created_by: z.string().nullish(),
  metadata: z
    .object({ inbox_follow_up: z.literal('external').optional() })
    .nullish(),
  dependents: z
    .array(z.object({ id: z.string(), dependency_type: z.string() }))
    .nullish()
});

/**
 * Give the answer to the work a gate blocks, then close the gate.
 *
 * @param {object} options
 * @param {string} [options.directory] - Hub configuration directory holding gateway-token.
 * @param {string} [options.token] - Direct bearer token (used when directory is omitted).
 * @param {string} [options.core] - Core base URL.
 * @param {typeof fetch} [options.send]
 * @param {string} id
 * @param {string} answer
 * @param {Outcome} [outcome] - The answer settles the waiting work.
 */
export async function resolveWithCore(
  { directory, token, core = 'http://127.0.0.1:18131', send = fetch },
  id,
  answer,
  outcome
) {
  const actor = 'inbox';
  const bearer =
    token ??
    (directory
      ? (await readFile(join(directory, 'gateway-token'), 'utf8')).trim()
      : '');
  if (!bearer) throw new Error('Missing core gateway token for inbox resolve.');
  /**
   * @param {string} method
   * @param {string} path
   * @param {object} [body]
   */
  async function request(method, path, body) {
    const reply = await send(core + '/v0/beads/issues/' + path, {
      method,
      headers: {
        Authorization: 'Bearer ' + bearer,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(15000)
    });
    if (!reply.ok)
      throw new Error(
        `Core returned HTTP ${reply.status} for ${method} ${path}`
      );
    return reply.json();
  }
  /** @param {string} path */
  async function show(path) {
    const raw = await request('GET', path);
    return issue.parse(Array.isArray(raw) ? raw[0] : raw);
  }

  const gate = await show(`${encodeURIComponent(id)}?include_dependents=true`);
  // Read every waiting task before the first write, so a failed read leaves
  // the gate open and unanswered.
  const policy = directory
    ? await loadPolicy(policyPath(directory, 'work'))
    : undefined;
  const waiting = [];
  for (const { id: bead, dependency_type } of gate.dependents ?? [])
    if (dependency_type === 'blocks')
      waiting.push(await show(encodeURIComponent(bead)));
  for (const { id: bead, metadata, created_by } of waiting) {
    const path = encodeURIComponent(bead);
    // Its own job acts on the answer, such as a release train.
    const external = metadata?.inbox_follow_up === 'external';
    if (outcome && !external)
      // The gate still blocks it until closed below, so force the close.
      await request('POST', path + ':close', {
        actor,
        force: true,
        reason: `${closeWords[outcome]} by owner decision (gate ${id})`
      });
    // append_notes is atomic in the core, so a concurrent note is never lost.
    // The task may have lost its session: hand it to dispatch with the answer.
    else
      await request('PATCH', path, {
        actor,
        patch: {
          // The answer settles the question, not the diff: a bot's own task
          // still opens a PR that waits for the owner.
          ...(external
            ? {}
            : {
                add_labels: needsReview(policy, created_by?.split('/')[0])
                  ? ['dispatch', REVIEW_LABEL]
                  : ['dispatch']
              }),
          append_notes: `Inbox ${id}: ${answer}`
        }
      });
  }
  await request('POST', encodeURIComponent(id) + ':close', {
    actor,
    reason:
      Array.from(answer).length <= 255
        ? answer
        : 'The owner answered. See the linked task notes for the full answer.'
  });
}

/**
 * Only the owner page signs an answer. A job can then trust the signature on a
 * closed gate, because no client can write one.
 *
 * @param {string} answer
 * @param {string} person
 */
export const signed = (answer, person) => `${answer} (answered by ${person})`;

/**
 * Whether a client's write carries the owner page's signature.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function forgesAnswer(value) {
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, inner]) =>
    typeof inner === 'string'
      ? /^(close_)?reason$/i.test(key) && /\(answered by /i.test(inner)
      : forgesAnswer(inner)
  );
}
export const FORGED_ANSWER =
  'Only the owner page signs an answer. Leave "(answered by …)" out of the reason.';

/**
 * The ask: the gate's reason, without the core's "Ad-hoc gate blocking" header.
 *
 * @param {string} [description]
 */
export function askOf(description) {
  const text = (description ?? '').trim();
  const reason = text.match(/^Reason:\s*([\s\S]*)$/m);
  return (reason ? reason[1] : text).trim() || 'A decision is waiting.';
}

/**
 * @param {Ask|undefined} ask
 * @param {{choice?:string, comment?:string}} given - The label picked, or what the owner wrote.
 * @returns {{answer:string, outcome?:Outcome}}
 */
export function answerOf(ask, { choice, comment }) {
  const said = comment ? 'Owner answered: ' + comment : '';
  if (ask?.kind === 'task')
    return { answer: [acceptedAnswer(ask), said].filter(Boolean).join(' ') };
  // A comment says something the options did not, so an agent reads it.
  if (said) return { answer: said };
  if (!ask) return { answer: 'Accepted the recommendation.' };
  const picked = ask.options.find((o) => o.label === choice);
  if (!picked) throw new Error('Unknown option');
  return {
    answer: picked.recommended
      ? acceptedAnswer(ask)
      : `Owner chose: ${picked.label}. ${picked.outcome}`,
    ...(picked.close ? { outcome: picked.close } : {})
  };
}
