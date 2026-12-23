// Wake an agent by webhook when a handoff addressed to it is waiting, or when
// one it filed has been closed by another machine.
// Polling the hub costs nothing; the agent only spends a turn when there is work.
import { realpathSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

// How far back to look for finished handoffs, so a hub or webhook outage
// shorter than this loses none.
export const CLOSED_WINDOW_MS = 24 * 60 * 60 * 1000;

// Re-send a handoff nobody has claimed, so one lost webhook cannot lose it.
export const RESEND_MS = 60 * 60 * 1000;

const label = z
  .string()
  .regex(/^handoff-[a-z0-9-]+$/)
  .describe(
    'Wake for open, unclaimed beads with this label, such as `handoff-example`.'
  );
// The one definition of handoff-wake.json. docs/beads-hub.md shows its fields
// from these descriptions (scripts/docs-gen.js), so describe a new field here.
export const config = z.object({
  targets: z
    .array(
      z
        .object({
          label,
          url: z
            .string()
            .url()
            .startsWith('https://')
            .describe(
              'HTTPS webhook the hub POSTs `{"label", "ids"}` to. Secret.'
            ),
          bearer: z
            .string()
            .min(1)
            .optional()
            .describe(
              'Key sent as `Authorization: Bearer <bearer>`, for receivers that need one. Secret.'
            ),
          filed_by: z
            .string()
            .regex(/^[a-zA-Z0-9_.-]+$/)
            .optional()
            .describe(
              'This agent\'s machine name in Dibs. Set it to also POST `{"label", "ids", "event": "closed"}` when another machine closes a `handoff-*` bead this one filed.'
            )
        })
        .describe('Webhook target')
    )
    .min(1)
    .describe('One entry per agent to wake.')
});

/** The handoff-wake.json schema as JSON Schema, for the docs (zod lives in hub/ only). */
export function configSchema() {
  return z.toJSONSchema(config, { io: 'input' });
}

/**
 * Says what is wrong with handoff-wake.json and what each field means, so an
 * agent can fix it from the error alone.
 *
 * @param {string} file
 * @param {z.ZodError} error
 */
export function configError(file, error) {
  const schema = /** @type {any} */ (configSchema());
  const fields = [];
  const item = schema.properties.targets.items;
  const required = new Set(item.required ?? []);
  for (const [name, field] of Object.entries(item.properties))
    fields.push(
      `  ${item.description}: ${name}${required.has(name) ? '' : ' (optional)'}: ${field.description}`
    );
  return [
    `${file} is invalid:`,
    ...error.issues.map(
      (issue) => `  ${issue.path.join('.') || '(top level)'}: ${issue.message}`
    ),
    `Expected {"targets": [...]}; ${schema.properties.targets.description} Fields:`,
    ...fields
  ].join('\n');
}

const issues = z.object({
  has_more: z.boolean(),
  items: z.array(
    z.object({
      id: z.string(),
      title: z.string().nullish(),
      status: z.string(),
      assignee: z.string().nullish()
    })
  )
});

const closedIssues = z.object({
  has_more: z.boolean(),
  items: z.array(
    z.object({
      id: z.string(),
      closed_at: z.string(),
      created_by: z.string().nullish(),
      assignee: z.string().nullish(),
      labels: z.array(z.string()).nullish()
    })
  )
});

/** @param {string | null | undefined} actor - `machine/tool/session`. */
const machineOf = (actor) => (actor ?? '').split('/')[0];

/** @param {string} file */
async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT')
      return undefined;
    throw error;
  }
}

/**
 * @param {object} options
 * @param {string} options.directory - Hub configuration directory.
 * @param {string} options.stateFile - `label:id` to when it was last sent.
 * @param {string} [options.core]
 * @param {typeof fetch} [options.send]
 * @param {() => number} [options.now]
 * @returns {Promise<number>} Handoffs sent.
 */
export async function handoffWake({
  directory,
  stateFile,
  core = 'http://127.0.0.1:18131',
  send = fetch,
  now = Date.now
}) {
  const raw = await readJson(join(directory, 'handoff-wake.json'));
  if (!raw) {
    console.error('Handoff wake requires handoff-wake.json in %s', directory);
    return 0;
  }
  const parsed = config.safeParse(raw);
  if (!parsed.success)
    throw new Error(
      configError(join(directory, 'handoff-wake.json'), parsed.error)
    );
  const { targets } = parsed.data;
  const token = (
    await readFile(join(directory, 'gateway-token'), 'utf8')
  ).trim();
  /** @type {Record<string, number>} */
  const previous = (await readJson(stateFile)) ?? {};
  /** @type {Record<string, number>} */
  const next = {};
  let sent = 0;
  // Read every list before the first POST, so a core failure cannot lose the
  // record of a wake already sent.
  const waits = [];
  for (const target of targets) {
    const { label } = target;
    const result = await send(
      core +
        '/v0/beads/issues?status=open&limit=1000&label=' +
        encodeURIComponent(label),
      {
        headers: { Authorization: 'Bearer ' + token },
        redirect: 'error',
        signal: AbortSignal.timeout(10000)
      }
    );
    if (!result.ok)
      throw new Error('Core refused the handoff list: ' + result.status);
    const list = issues.parse(await result.json());
    if (list.has_more) throw new Error('Over 1000 open ' + label + ' beads');
    const open = list.items.filter((i) => i.status === 'open' && !i.assignee);
    waits.push({ target, waiting: open.map((i) => i.id) });
  }
  // Together, so webhooks that hang cannot add up to the unit's time limit.
  await Promise.all(
    waits.map(async ({ target, waiting }) => {
      const { label } = target;
      // One bead can wait for several agents, so remember each wake by label.
      // State written before that is keyed by the bare id.
      const key = (/** @type {string} */ id) => label + ':' + id;
      const last = (/** @type {string} */ id) =>
        previous[key(id)] ?? previous[id];
      const due = waiting.filter(
        (id) => last(id) === undefined || now() - last(id) >= RESEND_MS
      );
      for (const id of waiting) if (!due.includes(id)) next[key(id)] = last(id);
      if (!due.length) return;
      const failure = await deliver(target, label, due);
      if (failure) {
        // Leave them unsent so the next run tries again.
        console.error('%s wake failed: %s', label, failure);
        for (const id of due)
          if (last(id) !== undefined) next[key(id)] = last(id);
        return;
      }
      for (const id of due) next[key(id)] = now();
      sent += due.length;
      console.info('woke %s ids=%s', label, due.join(','));
    })
  );
  await reportClosed();
  await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 });
  await writeFile(stateFile + '.tmp', JSON.stringify(next) + '\n', {
    mode: 0o600
  });
  await rename(stateFile + '.tmp', stateFile);
  return sent;

  /**
   * Tell the agent that filed a handoff that another machine closed it. A
   * failure here must not lose the record of wakes already sent above.
   */
  async function reportClosed() {
    const asking = targets.filter((target) => target.filed_by);
    if (!asking.length) return;
    for (const key in previous)
      if (key.startsWith('closed:')) next[key] = previous[key];
    const after = new Date(now() - CLOSED_WINDOW_MS).toISOString();
    try {
      const result = await send(
        core +
          '/v0/beads/issues?status=closed&limit=1000&closed_after=' +
          encodeURIComponent(after),
        {
          headers: { Authorization: 'Bearer ' + token },
          redirect: 'error',
          signal: AbortSignal.timeout(10000)
        }
      );
      if (!result.ok) throw new Error('core answered ' + result.status);
      const list = closedIssues.parse(await result.json());
      if (list.has_more)
        console.error('Over 1000 beads closed in a day; some may be missed');
      const seen = new Set(list.items.map(closedKey));
      for (const key in next)
        if (key.startsWith('closed:') && !seen.has(key)) delete next[key];
      const report = async (/** @type {typeof targets[number]} */ target) => {
        const { label, filed_by } = target;
        const due = list.items.filter(
          (i) =>
            machineOf(i.created_by) === filed_by &&
            machineOf(i.assignee) !== filed_by &&
            i.labels?.some((name) => name.startsWith('handoff-')) &&
            !(closedKey(i) in next)
        );
        if (!due.length) return;
        const ids = due.map((i) => i.id);
        const failure = await deliver(target, label, ids, 'closed');
        if (failure) {
          console.error('%s closed wake failed: %s', label, failure);
          return;
        }
        for (const i of due) next[closedKey(i)] = now();
        sent += due.length;
        console.info('told %s closed ids=%s', label, ids.join(','));
      };
      await Promise.all(asking.map(report));
    } catch (error) {
      console.error('Closed handoffs not checked: %s', error);
    }
  }

  /** @param {{id:string, closed_at:string}} issue - Reopened and closed again is news. */
  function closedKey({ id, closed_at }) {
    return `closed:${id}:${closed_at}`;
  }

  /**
   * Ids only: the agent reads the beads itself, with its own credentials.
   *
   * @param {{url:string, bearer?:string}} hookTarget
   * @param {string} label
   * @param {string[]} ids
   * @param {'closed'} [event]
   * @returns {Promise<string|null>} Why it failed, or null.
   */
  async function deliver({ url, bearer }, label, ids, event) {
    /** @type {Record<string,string>} */
    const headers = { 'Content-Type': 'application/json' };
    if (bearer) headers.Authorization = 'Bearer ' + bearer;
    try {
      const hook = await send(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ label, ids, event }),
        redirect: 'error',
        signal: AbortSignal.timeout(10000)
      });
      return hook.ok ? null : `webhook answered ${hook.status}`;
    } catch (error) {
      // One unreachable webhook must not stop the others or lose the state.
      // The URL and key are secret, so log only the kind of failure.
      const { name, cause } = /** @type {Error & {cause?: {code?: string}}} */ (
        error
      );
      return 'webhook unreachable: ' + (cause?.code ?? name);
    }
  }
}

// The unit runs this through the `current` symlink, so compare real paths.
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await handoffWake({
    directory: join(homedir(), '.config/beads-hub'),
    stateFile: join(homedir(), '.local/state/beads-hub/handoff-wake.json')
  });
}
