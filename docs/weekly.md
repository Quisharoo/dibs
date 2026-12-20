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
  count all merged PRs and those with no GitHub User review submitted by merge
  time. Bot reviews don't count. Missing reviewer identities are unknown unless
  a user review is also present.
- Within the latter cohort, count distinct PRs referenced by a default-branch
  revert commit or a bug created in the next seven days, and the union
  (`either`). Match a full merge SHA, PR URL or owner/repo#number in bug titles,
  descriptions or external references. Revert messages can also use local
  #numbers. Links indicate follow-up, not necessarily causation. Unlinked bugs
  and unmarked rollbacks are invisible.
- Intervention proxies have different units. `direct_user_merges` counts
  user-account merges without GitHub auto-merge metadata across all PRs.
  `shell_closes` counts distinct hub beads last closed that week by a shell
  caller. Agents share user accounts and scripts can run in shells. Neither
  proves human involvement. Bare legacy or service actors are unclassified.

## Flow

From the hub workspace, run
`python3 ~/services/beads-hub/current/ops/weekly.py --flow` for a read-only JSON
report. No GitHub query or dispatch runs. Under `labels`, each available window
(`week` or `before`) has a completion count (`done`) and median hours for
waiting, work and total time. Records missing a start time contribute only to
the count and total. Even one completion appears.

For scheduled measurement without Flow tasks, set `"flow_mode": "measure"` in
`ops.json`. Each run replaces `~/.local/state/beads-hub/flow.json` with the
latest snapshot. Existing tasks and the weekly GitHub evidence job are
unaffected. Omitting the setting or choosing `"dispatch"` retains the existing
behaviour below.

### Automatic investigations

The same run measures how long work takes for any process kept as beads. For
each label (repo labels excluded; gates as one group) it takes the median hours
from created to claimed (wait) and from created to closed (total), this week
against the four weeks before. When either doubles and grows by at least an
hour, with ten or more closed beads in each window, it files a P2 `dispatch`
task with `--external-ref flow:<label>:<wait|total>` for an agent to find the
cause. An open task for the same slowdown is not repeated. Each run also names
the steady bottleneck: the label with ten or more closed beads whose median wait
to be claimed is at least an hour and at least twice its median work, weighted
by volume. It files one `flow:bottleneck:<label>` task, and no other while that
one is open. Nothing is sent to the owner. Thresholds are the constants above
`flow()` in `ops/weekly.py`.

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
answered in Telegram. Machines overlap, so a day's hours are its busiest
machine's. When this week's mean rises to 1.25 times the four weeks before and
by at least an hour, it files one P2 `dispatch` task (`attention:owner`) for an
agent to find what pulled the owner in and fix the most frequent cause. Jobs
that act for the hub write as their own actors, never `owner/admin`.
