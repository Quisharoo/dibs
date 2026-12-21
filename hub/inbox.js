// Each decision channel reports who acted. The inbox checks those identities
// against the configured approvers and decides what the answer means.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { parseGate, renderGate } from './human-gate.js';

/** @typedef {NonNullable<ReturnType<typeof parseGate>['data']>} Ask */

/**
 * What a channel reports about one posted gate. The channel says who acted;
 * the core decides whether they can answer.
 *
 * @typedef {object} Reading
 * @property {boolean} closed - The owner (or someone) marked it answered.
 * @property {string} link - Where the owner can reread the decision.
 * @property {string} [by] - Channel identity that closed or answered it. The
 * resolution names it, so it must be a public id, never a token.
 * @property {boolean} [declined] - Answered no, or the task was not done.
 * @property {string} [choice] - Label of the option picked, if the channel has buttons.
 * @property {string} [at] - When it was answered (ISO 8601).
 * @property {{sender:string,text:string}[]} [replies] - Free-text replies, oldest first.
 */

/**
 * A way to reach the owner. Implement this to add a channel; the
 * contract tests in inbox.spec.js hold every channel to the same rules.
 *
 * @typedef {object} DecisionChannel
 * @property {string} name - Stable id, stored with each posted gate.
 * @property {{allows:(login?:string)=>boolean}} approvers - Who can answer.
 * @property {(id:string, ask:Ask|undefined, legacy:string,prompt?:string)=>Promise<string>} open - Post a gate; return a channel ref.
 * @property {(ref:string)=>Promise<Reading>} read
 * @property {(ref:string)=>Promise<void>} reopen - Undo an unauthorized close.
 * @property {(ref:string)=>Promise<void>} retire - The gate was answered elsewhere.
 * @property {(ref:string,id:string,status:'recorded'|'retrying',reading:Reading)=>Promise<void>} [resolution] - Report the result of applying an answer.
 * @property {(text:string)=>Promise<void>} [notify] - Send plain text with nothing
 * to answer, such as a handoff wake. It never opens or resolves a gate.
 */

const accepted =
  'Accepted the recommendation (inbox issue closed without a comment).';
// "Close as not planned" is a no. Never read it as approval or as a finished task.
const declined =
  'Declined the recommendation (inbox issue closed as not planned without a comment). Do not act on it.';
const notDone =
  'Owner closed the task as not planned: it was not done. Do not treat it as complete.';

/**
 * A picked option that settles the waiting work, and where the owner decided.
 *
 * @typedef {{close:'superseded'|'wont_do', link:string}} Outcome
 */
const closeWords = { superseded: 'Superseded', wont_do: "Won't do" };

/**
 * How one transport reads and writes the core. `resolveGate` is the only owner
 * of what happens to a gate's waiting work; adapters only move bytes.
 *
 * @typedef {object} GateTransport
 * @property {(id:string)=>Promise<string[]>} blocked - Ids the gate blocks.
 * @property {(ids:string[])=>Promise<{id:string, external:boolean}[]>} followUps
 * @property {(id:string, reason:string)=>Promise<void>} forceClose
 * @property {(id:string, line:string, dispatch:boolean)=>Promise<void>} appendNote
 * @property {(id:string, summary:string)=>Promise<void>} resolve
 */

const dependents = z.array(
  z.object({ id: z.string(), dependency_type: z.string() })
);
const followUpRow = z.object({
  id: z.string(),
  notes: z.string().nullish(),
  revision: z.string().optional(),
  metadata: z
    .object({ inbox_follow_up: z.literal('external').optional() })
    .nullish()
});

/** @param {unknown} shown */
function blockedIds(shown) {
  const row = /** @type {{dependents?: unknown}|undefined} */ (
    Array.isArray(shown) ? shown[0] : shown
  );
  return dependents
    .parse(row?.dependents ?? [])
    .filter((d) => d.dependency_type === 'blocks')
    .map((d) => d.id);
}

/** @param {z.output<typeof followUpRow>} row */
const isExternal = (row) => row.metadata?.inbox_follow_up === 'external';

/**
 * @param {GateTransport} core
 * @param {string} id
 */
export async function gateTargets(core, id) {
  // The waiting work may have lost its session: hand it to ops-dispatch with the answer.
  const ids = await core.blocked(id);
  // Dependency edges omit task metadata. Require the complete routing decision
  // before making any writes, including when a gate blocks several tasks.
  const external = new Set();
  if (ids.length) {
    const rows = await core.followUps(ids);
    if (ids.some((b) => !rows.some((row) => row.id === b)))
      throw new Error('Missing inbox follow-up task. Retry before resolving.');
    for (const row of rows) if (row.external) external.add(row.id);
  }
  return { ids, external };
}

/**
 * @param {GateTransport} core
 * @param {string} id
 * @param {string} reason
 * @param {string} [receipt] - Link and time of the observed inbox closure.
 * @param {Outcome} [outcome] - The answer settles the waiting work.
 */
export async function resolveGate(core, id, reason, receipt, outcome) {
  const { ids, external } = await gateTargets(core, id);
  // An external owner re-reads the issue at action time. A later comment
  // can change the decision, so never cache an approval for it.
  if (external.size && !receipt)
    throw new Error('External follow-up requires a channel receipt.');
  const reference = receipt ?? reason;
  for (const bead of ids) {
    const managed = external.has(bead);
    if (outcome && !managed) {
      // The gate still blocks it until resolved below, so force the close.
      // A failure here leaves the gate open for the next run to retry.
      await core.forceClose(
        bead,
        `${closeWords[outcome.close]} by owner decision ${outcome.link} (gate ${id})`
      );
      continue;
    }
    await core.appendNote(
      bead,
      `Inbox ${id}: ${managed ? reference : reason}`,
      !managed
    );
  }
  const answer = external.size ? reference : reason;
  const summary =
    Array.from(answer).length <= 255
      ? answer
      : 'Owner replied in the decision inbox. See the linked task notes for the full answer.';
  await core.resolve(id, summary);
}

/**
 * @param {(...args:string[])=>Promise<{stdout:string}>} run
 * @returns {GateTransport}
 */
export function bdhTransport(run) {
  return {
    async blocked(id) {
      const { stdout } = await run(
        'show',
        id,
        '--json',
        '--include-dependents'
      );
      return blockedIds(JSON.parse(stdout));
    },
    async followUps(ids) {
      const { stdout } = await run(
        'list',
        '--id',
        ids.join(','),
        '--all',
        '--brief',
        '--json'
      );
      return z
        .array(followUpRow)
        .parse(JSON.parse(stdout))
        .map((row) => ({ id: row.id, external: isExternal(row) }));
    },
    async forceClose(id, reason) {
      await run('close', id, '--force', '--reason', reason);
    },
    async appendNote(id, line, dispatch) {
      await run(
        'update',
        id,
        ...(dispatch ? ['--add-label', 'dispatch'] : []),
        '--append-notes',
        line
      );
    },
    async resolve(id, summary) {
      await run('gate', 'resolve', id, '--reason', summary);
    }
  };
}

/**
 * Resolve a gate through the hub client, as this host's identity.
 *
 * @param {string} id
 * @param {string} reason
 * @param {(...args:string[])=>Promise<{stdout:string}>} [run]
 * @param {string} [receipt] - Link and time of the observed inbox closure.
 * @param {Outcome} [outcome] - The answer settles the waiting work.
 */
export function resolveWithBdh(
  id,
  reason,
  run = (...args) => promisify(execFile)('bdh', args, { timeout: 30000 }),
  receipt,
  outcome
) {
  return resolveGate(
    bdhTransport(run),
    id,
    reason,
    receipt ?? 'See the linked decision inbox issue.',
    outcome
  );
}

/**
 * Talk to the local core HTTP API directly, so a hub host need not enroll
 * itself as a bdh client.
 *
 * @param {object} options
 * @param {string} options.token - Core gateway bearer token.
 * @param {string} [options.core] - Core base URL.
 * @param {typeof fetch} [options.send]
 * @param {string} [options.actor]
 * @returns {GateTransport}
 */
export function coreTransport({
  token,
  core = 'http://127.0.0.1:18131',
  send = fetch,
  actor = 'inbox'
}) {
  /**
   * @param {string} method
   * @param {string} path
   * @param {object} [body]
   */
  async function request(method, path, body) {
    const reply = await send(core + '/v0/beads' + path, {
      method,
      headers: {
        Authorization: 'Bearer ' + token,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(15000)
    });
    if (!reply.ok) {
      throw Object.assign(
        new Error(`Core returned HTTP ${reply.status} for ${method} ${path}`),
        { status: reply.status }
      );
    }
    return reply.json();
  }
  /** @param {string} id */
  async function show(id) {
    const raw = await request('GET', `/issues/${encodeURIComponent(id)}`);
    return followUpRow.parse(Array.isArray(raw) ? raw[0] : raw);
  }
  return {
    async blocked(id) {
      return blockedIds(
        await request(
          'GET',
          `/issues/${encodeURIComponent(id)}?include_dependents=true`
        )
      );
    },
    async followUps(ids) {
      const rows = [];
      for (const id of ids) {
        const row = await show(id);
        rows.push({ id: row.id, external: isExternal(row) });
      }
      return rows;
    },
    async forceClose(id, reason) {
      await request('POST', `/issues/${encodeURIComponent(id)}:close`, {
        actor,
        force: true,
        reason
      });
    },
    async appendNote(id, line, dispatch) {
      // append_notes is atomic in the core, so a concurrent note is never
      // lost. Writing the whole notes field back is refused once a bead has
      // notes (409 notes_overwrite_refused), which wedged every later answer.
      await request('PATCH', `/issues/${encodeURIComponent(id)}`, {
        actor,
        patch: {
          ...(dispatch ? { add_labels: ['dispatch'] } : {}),
          append_notes: line
        }
      });
    },
    async resolve(id, summary) {
      await request('POST', `/issues/${encodeURIComponent(id)}:close`, {
        actor,
        reason: summary
      });
    }
  };
}

/**
 * Resolve a gate against the local core without spawning a loopback `bdh`.
 *
 * @param {object} options
 * @param {string} [options.directory] - Hub configuration directory holding gateway-token.
 * @param {string} [options.token] - Direct bearer token (used when directory is omitted).
 * @param {string} [options.core] - Core base URL.
 * @param {typeof fetch} [options.send]
 * @param {string} [options.actor]
 * @param {string} id
 * @param {string} reason
 * @param {string} [receipt] - Link and time of the observed inbox closure.
 * @param {Outcome} [outcome] - The answer settles the waiting work.
 */
export async function resolveWithCore(
  { directory, token, ...options },
  id,
  reason,
  receipt,
  outcome
) {
  const bearer =
    token ??
    (directory
      ? (await readFile(join(directory, 'gateway-token'), 'utf8')).trim()
      : '');
  if (!bearer) throw new Error('Missing core gateway token for inbox resolve.');
  return resolveGate(
    coreTransport({ token: bearer, ...options }),
    id,
    reason,
    receipt,
    outcome
  );
}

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

/** @param {unknown} value */
function fingerprint(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

const voteSchema = z.object({
  person: z.string(),
  sender: z.string(),
  fingerprint: z.string(),
  link: z.string()
});
const noticeAfter = 3;
const entry = z.object({
  channel: z.string(),
  ref: z.string().nullable(), // null while posting is failing
  question: z.string().optional(),
  vote: voteSchema.optional(),
  retryNotified: z.boolean().optional(),
  failures: z.number().int().positive().optional()
});
const state = z.record(
  z.string(),
  z.preprocess(
    (value) =>
      typeof value === 'number'
        ? { channel: 'github', ref: String(value) }
        : value,
    entry
  )
);

/**
 * @param {Ask|undefined} ask
 * @param {Reading} reading
 * @param {string} id
 * @param {DecisionChannel['approvers']} approvers
 * @returns {{answer:string, who?:string, outcome?:Outcome}}
 */
export function answerOf(ask, reading, id, approvers) {
  const latest = (reading.replies ?? [])
    .filter((r) => approvers.allows(r.sender))
    .at(-1);
  const reply = latest?.text;
  const picked =
    ask?.kind === 'decision' && reading.choice
      ? ask.options.find((o) => o.label === reading.choice)
      : undefined;
  const fallback = reading.declined
    ? ask?.kind === 'task'
      ? notDone
      : declined
    : picked && !picked.recommended
      ? `Owner chose: ${picked.label}. ${picked.outcome}`
      : ask
        ? renderGate(id, ask).answer
        : accepted;
  const comment = reply
    ? (reading.declined
        ? 'Owner answered (closed as not planned): '
        : 'Owner answered: ') + reply
    : '';
  const answer =
    ask?.kind === 'task'
      ? [fallback, comment].filter(Boolean).join(' ')
      : comment || fallback;
  // Only a clean pick settles the work. A comment or a decline means the owner
  // said something the option did not, so an agent reads it.
  const chosen =
    ask?.kind === 'decision' && !reply && !reading.declined
      ? (picked ?? ask.options.find((o) => o.recommended))
      : undefined;
  return {
    answer,
    // With several approvers the record must say which one answered. The id is
    // the channel's own identity for them (a login, user id or Matrix id).
    who: latest?.sender ?? reading.by,
    ...(chosen?.close
      ? { outcome: { close: chosen.close, link: reading.link } }
      : {})
  };
}

/**
 * Sync open human gates with the owner's decision channels.
 * Returns [opened, answered].
 *
 * @param {object} options
 * @param {import('./people.js').People} [options.team]
 * @param {DecisionChannel[]} options.channels - The first posts new gates.
 * @param {{id:string,description?:string,channelOnly?:boolean}[]} options.open - Open human gates.
 * @param {string} options.stateFile - Gate id to {channel, ref}.
 * @param {(id:string, reason:string, receipt:string, outcome?:Outcome)=>Promise<void>} [options.resolve]
 */
export async function syncInbox({
  team,
  channels,
  open,
  stateFile,
  resolve = (id, reason, receipt, outcome) =>
    resolveWithBdh(id, reason, undefined, receipt, outcome)
}) {
  const posted = state.parse(
    JSON.parse(
      await readFile(stateFile, 'utf8').catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return '{}';
      })
    )
  );
  const save = async () => {
    await writeFile(stateFile + '.next', JSON.stringify(posted), {
      mode: 0o600
    });
    await rename(stateFile + '.next', stateFile);
  };
  const byName = new Map(channels.map((c) => [c.name, c]));
  const questions = new Map(
    open.map((gate) => {
      const ask = parseGate(gate.description).data;
      const legacy = ask ? '' : askOf(gate.description);
      return [
        gate.id,
        { ask, legacy, question: team ? fingerprint([ask, legacy]) : undefined }
      ];
    })
  );
  const prompt =
    team?.approvals_required === 2
      ? 'Two people must give the same answer.\n\n'
      : '';
  let opened = 0;
  let answered = 0;
  const [route] = channels;
  if (!route) throw new Error('No decision channel is configured');
  /** @type {unknown[]} */
  const errors = [];
  /**
   * @param {string} id
   * @param {unknown} error
   */
  const failed = async (id, error) => {
    errors.push(error);
    const line = (error instanceof Error ? error.message : String(error)).split(
      /[\r\n]/
    )[0];
    console.error(`inbox ${id}: ${line}`);
    const item = posted[id];
    item.failures = (item.failures ?? 0) + 1;
    if (item.failures === noticeAfter && !item.retryNotified) {
      // The owner reads this on a phone: plain words, no error text. The
      // cause stays in the journal for whoever fixes it.
      const ask = questions.get(id)?.ask;
      const question = ask && 'question' in ask ? ask.question : 'a decision';
      const message =
        item.ref === null
          ? `A decision for you (${id}) couldn't be posted yet. Dibs keeps retrying; nothing for you to do.`
          : `Your answer to "${question}" is saved but not applied yet. Dibs keeps retrying; nothing for you to do. (${id})`;
      const channel = byName.get(item.channel);
      const target = channel?.notify ? channel : channels.find((c) => c.notify);
      try {
        await target?.notify?.(message);
      } catch (cause) {
        console.error('inbox %s: notice failed', id, cause);
        item.failures--; // retry the notice on the next failure
      }
    }
    await save();
  };
  for (const gate of open) {
    const { id } = gate;
    // Page gates can still have outstanding cards from before the switch.
    if (gate.channelOnly === false || posted[id]?.ref != null) continue;
    const { ask, legacy, question } =
      /** @type {NonNullable<ReturnType<typeof questions.get>>} */ (
        questions.get(id)
      );
    const item = (posted[id] ??= { channel: route.name, ref: null });
    item.channel = route.name;
    item.question = question;
    try {
      item.ref = await route.open(id, ask, legacy, prompt);
    } catch (error) {
      await failed(id, error);
      continue;
    }
    opened++;
    await save();
  }
  const openIds = new Set(open.map((gate) => gate.id));
  /**
   * @param {string} id
   * @param {DecisionChannel} channel
   * @param {string} ref
   */
  const settled = async (id, channel, ref) => {
    const current = questions.get(id);
    if (!current) {
      // Answered elsewhere: retire it so the channel only holds real asks.
      await channel.retire(ref);
    } else {
      const { ask, legacy, question } = current;
      const { channel: name, vote } = posted[id];
      /**
       * Post a fresh copy and retire this one, keeping the gate open.
       *
       * @param {string} text
       * @param {typeof vote} [next]
       */
      const repost = async (text, next) => {
        const fresh = await channel.open(id, ask, legacy, text);
        posted[id] = { channel: name, ref: fresh, question, vote: next };
        await save();
        await channel.retire(ref);
        return false;
      };
      // Never apply a response to an earlier version of the question.
      if (team && posted[id].question !== question) return repost(prompt);
      const reading = await channel.read(ref);
      if (!reading.closed) return false;
      if (!channel.approvers.allows(reading.by)) {
        console.error(
          'inbox %s closed by %s, not an approver: reopened',
          id,
          reading.by ?? 'unknown'
        );
        await channel.reopen(ref);
        return false;
      }
      const person = team?.lookup(name, reading.by);
      // A closer can vote only for their own words. Comments by another
      // account must never turn a second close into assent to its text.
      const result = answerOf(
        ask,
        reading,
        id,
        team
          ? {
              allows: (sender) =>
                Boolean(person) &&
                team.lookup(name, sender) === person &&
                channel.approvers.allows(sender)
            }
          : channel.approvers
      );
      const { answer, outcome } = result;
      let who = person ?? result.who;
      let evidence = '';
      if (team) {
        const decision = fingerprint([
          answer,
          outcome?.close,
          Boolean(reading.declined)
        ]);
        const valid =
          vote &&
          vote.fingerprint === decision &&
          channel.approvers.allows(vote.sender) &&
          team.lookup(name, vote.sender) === vote.person;
        if (
          !person ||
          !reading.by ||
          (team.approvals_required === 2 && (!valid || vote.person === person))
        ) {
          const next =
            person && reading.by
              ? {
                  person,
                  sender: reading.by,
                  fingerprint: decision,
                  link: reading.link
                }
              : vote;
          // A fresh post gives chat channels fresh buttons and keeps old
          // comments out of the next person's answer.
          return repost(
            next
              ? 'Another person must independently match the answer from ' +
                  next.person +
                  '.\n\n'
              : 'A named approver must answer.\n\n',
            next
          );
        }
        if (team.approvals_required === 2 && valid) {
          who = vote.person + ' and ' + person;
          evidence = ' First approval: ' + vote.link + '.';
        }
      }
      try {
        await resolve(
          id,
          who ? `${answer} (answered by ${who})` : answer,
          `Closed ${reading.at ?? new Date().toISOString()}.${team ? ' Answered by ' + who + '.' + evidence : ''} Check ${reading.link} for the current decision before acting.`,
          outcome
        );
      } catch (error) {
        const item = posted[id];
        if (channel.resolution && !item.retryNotified) {
          try {
            await channel.resolution(ref, id, 'retrying', reading);
            item.retryNotified = true;
          } catch {
            console.error('inbox %s: retry notice failed', id);
          }
        }
        throw error;
      }
      // A missed confirmation must never cause a second resolution.
      try {
        await channel.resolution?.(ref, id, 'recorded', reading);
      } catch {
        console.error('inbox %s: confirmation failed', id);
      }
      answered++;
    }
    return true;
  };
  for (const [id, item] of Object.entries(posted)) {
    if (item.ref === null && openIds.has(id)) continue;
    let done = true;
    try {
      if (item.ref !== null) {
        const channel = byName.get(item.channel);
        if (!channel)
          throw new Error(`channel ${item.channel} is not configured`);
        done = await settled(id, channel, item.ref);
      }
    } catch (error) {
      await failed(id, error);
      continue;
    }
    if (done) delete posted[id];
    else if (item.failures) {
      delete item.failures;
      delete item.retryNotified;
    } else continue;
    await save();
  }
  if (errors.length)
    throw new AggregateError(errors, `${errors.length} inbox gate(s) failed`);
  return [opened, answered];
}
