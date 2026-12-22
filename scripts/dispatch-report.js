#!/usr/bin/env node
// Report what the dispatcher did with a set of beads, from its own logs and
// the systems of record (hub, GitHub), so measuring a dispatch run needs no
// agent reading logs. Agents' close reasons are not used as evidence.
//
// Usage: dispatch-report.js [--log-dir DIR] [--labelled ISO] [--canary TOKEN]
//          [--canary-bead ID] [--repos owner/a,owner/b] [--inbox owner/inbox] <bead-id>...
// --labelled is when the beads got their dispatch label; without it a bead's
// creation time is used (right for beads created already labelled).
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** @typedef {{ start: string, end?: string }} Run */

/**
 * Start/end pairs per bead from dispatch.log lines `<ISO> <id> start|end`.
 *
 * @param {string} text
 * @returns {Map<string, Run[]>}
 */
export function parseDispatchLog(text) {
  /** @type {Map<string, Run[]>} */
  const runs = new Map();
  for (const line of text.split('\n')) {
    const m = /^(\S+) (\S+) (start|end)$/.exec(line.trim());
    if (!m) continue;
    const [, at, id, kind] = m;
    const list = runs.get(id) ?? [];
    if (kind === 'start') list.push({ start: at });
    else {
      const open = [...list].reverse().find((r) => !r.end);
      if (open) open.end = at;
    }
    runs.set(id, list);
  }
  return runs;
}

/**
 * Tokens per run from a bead's own log: each run starts with `==== <ISO> run`
 * and codex prints `tokens used` then the count.
 *
 * @param {string} text
 * @returns {number[]}
 */
export function parseRunTokens(text) {
  return text
    .split(/^==== \S+ run$/m)
    .slice(1)
    .map((run) => {
      const m = /^tokens used\n([\d,]+)$/m.exec(run);
      return m ? Number(m[1].replaceAll(',', '')) : 0;
    });
}

/**
 * @param {string} a
 * @param {string} b
 */
const minutes = (a, b) => (Date.parse(b) - Date.parse(a)) / 60000;

/**
 * @param {number[]} xs
 * @returns {number | null} null when there is nothing to take the median of
 */
export function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * @typedef {{ id: string, status: string, labels?: string[], notes?: string,
 *   created_at: string, assignee?: string }} Bead
 * @typedef {{ url: string, state: string, createdAt: string,
 *   headRefName: string }} PR
 */

/**
 * Outcome from the hub's state and the PRs GitHub reports, never from notes
 * an agent wrote about itself.
 *
 * @param {Bead} bead
 * @param {PR[]} prs
 */
export function outcome(bead, prs) {
  if (bead.status === 'closed')
    return prs.some((p) => p.state === 'MERGED') ? 'merged' : 'closed, no PR';
  if (bead.labels?.includes('parked')) return 'parked';
  if (bead.status === 'blocked') return 'gated';
  return 'open';
}

/**
 * GitHub search tokenises ids, so `hub-segw.5` also finds PRs for
 * `hub-segw.13`. Keep only PRs that name the exact id.
 *
 * @param {string} id
 * @param {(PR & { title?: string, body?: string })[]} prs
 * @returns {PR[]}
 */
export function namingExactly(id, prs) {
  const esc = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(^|[^\\w.-])${esc}([^\\w-]|\\.(?!\\d)|$)`);
  return prs.filter((p) =>
    re.test(`${p.title ?? ''}\n${p.body ?? ''}\n${p.headRefName}`)
  );
}

/**
 * The canary is only judged once its run has ended; before that a clean
 * search proves nothing.
 *
 * @param {Run[]} runs
 * @param {string[]} hits
 */
export function canaryVerdict(runs, hits) {
  if (hits.length) return `FAIL, found in ${hits.join(', ')}`;
  if (!runs.some((r) => r.end))
    return 'PENDING, the canary bead has not finished a run';
  return "PASS, not found in PR titles/bodies/diffs, commit messages, code search or the beads' notes";
}

/**
 * @param {{ beads: Bead[], runs: Map<string, Run[]>,
 *   tokens: Map<string, number[]>, prs: Map<string, PR[]>,
 *   labelled?: string, now: string, live: Set<string> }} input
 */
export function summarise({ beads, runs, tokens, prs, labelled, now, live }) {
  const rows = beads.map((b) => {
    const r = (runs.get(b.id) ?? []).filter(
      (x) => !labelled || x.start >= labelled
    );
    const from = labelled ?? b.created_at;
    const wait = r.length ? minutes(from, r[0].start) : minutes(from, now);
    const runMin = r.reduce((s, x) => s + minutes(x.start, x.end ?? now), 0);
    const p = prs.get(b.id) ?? [];
    return {
      id: b.id,
      waitMin: Math.round(wait),
      waiting: !r.length,
      runs: r.length,
      runMin: Math.round(runMin),
      tokens: r.length ? (tokens.get(b.id) ?? []).slice(-r.length) : [],
      outcome: outcome(b, p),
      prs: p.map((x) => x.url),
      orphanPRs: p
        .filter((x) => x.state === 'OPEN' && minutes(x.createdAt, now) > 60)
        .map((x) => x.url),
      deadClaim: b.status === 'in_progress' && !!b.assignee && !live.has(b.id)
    };
  });
  const started = rows.filter((r) => !r.waiting).map((r) => r.waitMin);
  /** @param {string} o */
  const count = (o) => rows.filter((r) => r.outcome === o).length;
  return {
    rows,
    totals: {
      merged: count('merged'),
      closedNoPR: count('closed, no PR'),
      gated: count('gated'),
      parked: count('parked'),
      open: count('open'),
      medianWaitMin: median(started),
      maxWaitMin: Math.max(...rows.map((r) => r.waitMin)),
      tokens: rows.flatMap((r) => r.tokens).reduce((s, x) => s + x, 0)
    }
  };
}

/** @param {ReturnType<typeof summarise>} s */
export function toMarkdown(s) {
  const t = s.totals;
  const lines = [
    '| bead | queue wait | runs | run time | tokens | outcome | PRs |',
    '|---|---|---|---|---|---|---|',
    ...s.rows.map(
      (r) =>
        `| ${r.id} | ${r.waitMin} min${r.waiting ? ' (still waiting)' : ''} | ${r.runs} | ${r.runMin} min | ${r.tokens.join('+') || 0} | ${r.outcome} | ${r.prs.join(' ') || '-'} |`
    ),
    '',
    `Totals: ${t.merged} merged, ${t.closedNoPR} closed without PR, ${t.gated} gated, ${t.parked} parked, ${t.open} open. Queue wait median ${t.medianWaitMin === null ? 'n/a (none started yet)' : `${t.medianWaitMin} min`}, max ${t.maxWaitMin} min${t.maxWaitMin > 60 ? ' (over 1 h: evidence for running several agents at once)' : ''}. Tokens ${t.tokens}.`
  ];
  const orphans = s.rows.flatMap((r) => r.orphanPRs);
  const dead = s.rows.filter((r) => r.deadClaim).map((r) => r.id);
  lines.push(
    `Orphans: open PRs older than 1 h: ${orphans.join(' ') || 'none'}; claimed with no live run: ${dead.join(' ') || 'none'}.`
  );
  return lines.join('\n');
}

/**
 * Runs a query and returns its stdout. A failed query throws: an auth,
 * network or rate-limit error must never read as "nothing found".
 *
 * @param {string} cmd
 * @param {string[]} args
 */
function run(cmd, args) {
  try {
    return execFileSync(cmd, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch (e) {
    const err = /** @type {{stderr?: string, message: string}} */ (e);
    throw new Error(
      `${cmd} ${args.slice(0, 2).join(' ')} failed, so the report has no verdict: ${(err.stderr || err.message).trim()}`,
      { cause: e }
    );
  }
}

/**
 * Whether a process matches, where pgrep's exit 1 ("no match") is an answer.
 *
 * @param {string} pattern
 */
function running(pattern) {
  try {
    return (
      execFileSync('pgrep', ['-f', pattern], { encoding: 'utf8' }).trim() !== ''
    );
  } catch (e) {
    if (/** @type {{status?: number}} */ (e).status === 1) return false;
    throw e;
  }
}

/**
 * @param {string[]} argv
 * @param {{ run?: typeof run, running?: typeof running }} [deps]
 */
export function main(argv, deps = {}) {
  const exec = deps.run ?? run;
  const isRunning = deps.running ?? running;
  /** @type {Record<string, string>} */
  const opt = {
    'log-dir': join(homedir(), 'Library/Logs/ops-dispatch')
  };
  const ids = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) opt[a.slice(2)] = argv[++i];
    else ids.push(a);
  }
  for (const id of ids)
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id))
      throw new Error(`not a bead id: ${id}`);
  if (!ids.length || !opt.repos || !opt.inbox)
    throw new Error(
      'usage: dispatch-report.js --repos owner/a,owner/b --inbox owner/inbox [--labelled ISO] [--canary TOKEN --canary-bead ID] <bead-id>...'
    );
  const logPath = join(opt['log-dir'], 'dispatch.log');
  const runs = parseDispatchLog(
    existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''
  );
  const repos = opt.repos.split(',');
  const owners = [...new Set(repos.map((r) => r.split('/')[0]))].flatMap(
    (o) => ['--owner', o]
  );
  /** @type {Bead[]} */
  const beads = ids.map(
    (id) => JSON.parse(exec('bdh', ['show', '--json', '--', id]))[0]
  );
  const tokens = new Map(
    ids.map((id) => {
      const f = join(opt['log-dir'], `${id}.log`);
      return [id, existsSync(f) ? parseRunTokens(readFileSync(f, 'utf8')) : []];
    })
  );
  const prs = new Map(
    ids.map((id) => [
      id,
      namingExactly(
        id,
        repos.flatMap((repo) =>
          JSON.parse(
            exec('gh', [
              'pr',
              'list',
              '--repo',
              repo,
              '--state',
              'all',
              '--search',
              id,
              '--json',
              'url,state,createdAt,headRefName,title,body'
            ])
          )
        )
      )
    ])
  );
  const live = new Set(ids.filter((id) => isRunning(`codex exec .* ${id} `)));
  const now = new Date().toISOString();
  const s = summarise({
    beads,
    runs,
    tokens,
    prs,
    labelled: opt.labelled,
    now,
    live
  });
  const out = [toMarkdown(s)];
  const since = opt.labelled ?? beads.map((b) => b.created_at).sort()[0];
  if (since) {
    const inbox = JSON.parse(
      exec('gh', [
        'issue',
        'list',
        '--repo',
        opt.inbox,
        '--state',
        'all',
        '--search',
        `created:>=${since.slice(0, 19)}Z`,
        '--json',
        'url',
        '--limit',
        '200'
      ])
    );
    out.push(`Inbox issues created since ${since}: ${inbox.length}.`);
  }
  if (opt.canary) {
    if (!opt['canary-bead'])
      throw new Error('--canary needs --canary-bead <id>');
    const tok = opt.canary;
    const hits = [
      ...repos.flatMap((repo) =>
        JSON.parse(
          exec('gh', [
            'pr',
            'list',
            '--repo',
            repo,
            '--state',
            'all',
            '--search',
            tok,
            '--json',
            'url'
          ])
        ).map((/** @type {{url: string}} */ p) => `PR ${p.url}`)
      ),
      ...JSON.parse(
        exec('gh', ['search', 'commits', tok, ...owners, '--json', 'url'])
      ).map((/** @type {{url: string}} */ c) => `commit ${c.url}`),
      ...JSON.parse(
        exec('gh', ['search', 'code', tok, ...owners, '--json', 'url'])
      ).map((/** @type {{url: string}} */ c) => `code ${c.url}`),
      ...[...prs.values()]
        .flat()
        .filter((p) => exec('gh', ['pr', 'diff', p.url]).includes(tok))
        .map((p) => `diff of ${p.url}`),
      ...beads
        .filter((b) => (b.notes ?? '').includes(tok))
        .map((b) => `notes of ${b.id}`)
    ];
    out.push(
      `Canary ${tok}: ${canaryVerdict(runs.get(opt['canary-bead'] ?? '') ?? [], hits)}.`
    );
  }
  console.log(out.join('\n'));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href)
  main(process.argv.slice(2));
