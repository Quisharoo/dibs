# Weekly delegation evidence

On the hub host, read `~/.local/state/beads-hub/weekly.jsonl` with
`tail -1 ~/.local/state/beads-hub/weekly.jsonl | jq`. Each line covers one
Monday through Sunday UTC. The first run records the latest week with seven full
days of follow-up. The daily 04:15 UTC timer catches up missing weeks after
downtime. To retry, run `systemctl --user start beads-hub-weekly.service`. A
failed query leaves that week unwritten.

The job uses the ops host's existing GitHub CLI access and reads the local hub
workspace. Only aggregates go into the private file.

- For each `pr_repos` entry in the ops config (`ops.json` or `watch.json`),
  count merged PRs and distinct PRs referenced by a default-branch revert commit
  or a bug created in the next seven days (`reverted`, `linked_bug`), and the
  union (`either`). Match a full merge SHA, PR URL or owner/repo#number in bug
  titles, descriptions or external references. Revert messages can also use
  local #numbers. Links indicate follow-up, not necessarily causation. Unlinked
  bugs and unmarked rollbacks are invisible.
- Review evidence is gone: PRs are not human-reviewed by design, so the "no
  human review" cohort equalled `merged`. Direct user merges, shell closes,
  unclassified closes and unknown reviews went earlier: agents share user
  accounts, so none proved human involvement.

## Signals: did failing systems go green and stay green

Each row's `signals` key comes from GitHub Actions runs of the workflows in
`ops.json` `workflows` (repo `workflow_repo`), never from bead state, so closing
or relabelling a bead cannot move it. The monitor counts `schedule`, `push` and
`workflow_dispatch` runs on `main`. For workflows with a `workflow_modes` entry,
it counts only dispatches on `main` whose title matches one of the configured
`titles`. A success whose title ends with `held_suffix` is a budget hold:
neither red nor green. Runs come from `gh run list` per workflow, newest 1000
created in the last five weeks, so a busier workflow loses its oldest runs.

A red episode starts at the first counted failure. It ends on a successful run
once every failed job group has passed. As in `ops/sync.py`, all jobs in a
matching group must succeed together. Groups can pass on different runs, and a
new failure reopens that group. A skipped job keeps the episode open even when
the workflow succeeds. If a group disappears after a rename or removal, a
successful run without it clears it at least seven days after its last
appearance. A skip counts as an appearance. If no job identifies the failure,
the next successful run suffices. Only failed runs and potential recovery runs
need job lookups.

- `workflows.<name>.red_hours`: hours red inside the week. `episodes`: those
  that began that week, each `first_red`, `next_green` (null while red),
  `red_runs` and `bead` (a bead with external ref `github:<repo>:<name>:...`
  existed within an hour of first red and was not closed before it).
- `episodes`, `detected`: all workflows summed. `detected / episodes` is
  detection coverage.
- `closed`, `held`: beads with such a ref closed that week, and how many of
  those saw the workflow green and not red again within seven days of close (a
  close while still red is a recurrence). `held / closed` is the fix-hold rate.
- `unwatched`: active workflows in the repo that `workflows` does not name.
- Not done: worker yield (publish, verified, blocked). The dispatch outcomes are
  not stored anywhere this job reads; it needs dispatch to write them first.

`python3 ~/services/beads-hub/current/ops/weekly.py --signals` prints the
workflows red now (since, runs, hours) and the unwatched ones, writing nothing.
The daily run files one P2 `dispatch` task (`signal:red:<repo>:<workflow>`) for
a workflow red 48 hours or more when no open bead has its `github:` ref or this
one.

## Flow: where each bead's time goes

The same daily run rewrites `~/.local/state/beads-hub/flow.jsonl`, one record
per bead. It files no beads and raises no alarms. From the hub workspace:

- `python3 ~/services/beads-hub/current/ops/flow.py` refreshes the records,
  audits them and prints the report, in a few seconds after the first run. Run
  it as often as you like. `--label repo:NAME` limits it to one project,
  `--json` prints all of it and `--days` changes the 28-day window.
- Each run compares the rebuilt status of about 50 random moments with Dolt
  history. If one is wrong or unanswered, the page opens with `DO NOT RELY`, the
  command exits 1 and the daily unit fails. A sample finds a widespread fault at
  once and a rare one over many runs. A failed refresh prints an error, never
  older figures.
- It shows hours for closed beads (p50 from ten beads, p90 from thirty), what
  became of the beads created each week, the age of open work, and the extreme
  beads by a few measures. The extremes are places to start reading, not
  findings.

Each record has `steps` (`[time, status]` for every change), `hours` per stage,
`claims`, `reclaims` and `reopens`. Work out new measures from `steps`; the
history goes back to the hub's first bead. The stages plus `closed`, the time
between a close and a reopen, add up to created-to-closed time.

- `waiting` is status open, including waiting on an open dependency.
- `claimed` is how long a claim was held, not proof that someone was active. An
  abandoned claim counts until its lease is reclaimed.
- `blocked` and `deferred` are those statuses. Review time is not recorded.
- Priority and labels are the current ones.

`status_changed` events do not say what changed, so the job reads that moment
from Dolt history once and keeps the answer in `history`. The first run takes a
few minutes. A record whose rebuilt status differs from the bead's real one has
`ok: false`, is left out of every figure and is listed as `unreconciled`.

## Owner attention, for agents

Every connected Claude Code and Codex client sends one tick per prompt the owner
types: `dibs setup` installs a `UserPromptSubmit` hook, which runs
`bdh attention <tool> <start|reply> <session hash>` in the background and never
delays the prompt. The first prompt in a session is a `start` (the owner
choosing to delegate), later ones a `reply` (the agent needed the owner). The
hub stores `{ts, actor, tool, kind, session}` in `attention.jsonl` in its config
directory, with its own clock and the authenticated machine as actor; the
endpoint refuses any other field. Dispatch workers set `DIBS_HEADLESS` and send
none. Not covered yet: Antigravity, Cursor, cloud workspaces, chat apps over
MCP, and Windows without bash.

### Stopgap until the ticks have a baseline

The owner's time is the cost Dibs exists to reduce, so it is measured like any
other stage. On each machine the owner works from, `ops/attention.py` (launchd,
through `beads-run-latest`) counts the prompts the owner typed per UTC day into
Claude Code and Codex sessions, and active hours: the gaps between prompts, each
capped at 15 minutes, plus 15 minutes. Tool results, injected context, subagent
turns and messages from other sessions don't count. Only counts and times leave
the machine, appended to `attention.jsonl` beside `weekly.jsonl` on the
`log_archive` host from `dispatch.json`. Quiet days are sent as zeros.

The daily run adds the owner's hub acts: releases on the owner page and gates
answered. Machines overlap, so a day's hours are its busiest machine's. When
this week's mean rises to 1.25 times the four weeks before and by at least an
hour, it files one P2 `dispatch` task (`attention:owner`) for an agent to find
what pulled the owner in and fix the most frequent cause. Jobs that act for the
hub write as their own actors, never `owner/admin`.
