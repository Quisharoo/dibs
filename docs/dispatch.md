# Dispatch on macOS

The hub owns the queue. The operator supplies a local
`~/.config/beads-hub/dispatch.json` with a default repository, an argument array
that reads just the gateway policy's dispatch labels, and optional CI workflows
safe to run on main without inputs. For example:

```json
{
  "workflow_repo": "example-owner/app",
  "read_labels": ["jq", "-c", ".dispatch_labels", "/path/to/policy.json"],
  "ci": { "example-owner/app": "check.yml" }
}
```

For a custom work gate policy, add
`"read_gate": ["jq", "-c", ".human_gate", "/path/to/policy.json"]` to
`dispatch.json` using an operator-controlled command, like `read_labels`. It
supplies the worker prompt with the rule and examples. Omitting it or returning
`null` keeps the standard prompt. This only changes worker instructions.
Automatic recovery and draft review gates still send the built-in format.

Install `ops/run-latest.sh` as `~/.local/bin/beads-run-latest` and run
`ops/install-dispatch.sh` in the permanent checkout. Switch launchd only when
the previous job is idle. The launcher fetches the dispatcher from hub main. The
hub's ops-sync timer owns merge retirement, CI and verification waits. Include
their repositories in `pr_repos`
([where the watch list lives](beads-hub.md#where-the-watch-list-lives)). The
workflow repository is the default for older merge links. Disable the previous
client merge timer when switching over. Keep its saved configuration for
rollback.

## Launchd heartbeats

Install the current `ops/run-latest.sh` as `~/.local/bin/beads-run-latest` on
each scheduler. Create a separate Better Stack heartbeat for each installed job.
Assign the on-call escalation policy to each heartbeat and monitor, including
ops-sync. Check the recipient and fallback in that policy. Dispatch starts every
ten minutes. Allow grace for a full batch (up to twelve hour-long workers).

Store only the installed jobs in `~/.config/beads-hub/launchd-heartbeats.json`
(mode 0600). Replace these placeholders with the private ping URLs.

```json
{
  "ops/dispatch.py": "https://example.invalid/dispatch"
}
```

Without the file, the launcher runs unmonitored. Check that each clean run
updates its own heartbeat. Fetch failures, failed jobs and dispatch batches with
worker timeouts or caught errors miss the ping. Delivery errors go to the job's
stderr without triggering a retry. Verify a missed ping reaches the on-call
policy and a subsequent clean run resolves the incident.

## Dispatch lifecycle

The supervisor holds a process lock, claims the current revision, fetches the
remote default branch and uses a separate worktree for each task. The worker can
edit and test locally. Its network is disabled. The supervisor handles the
reported paths, PR, workflow, gate and Beads operations. Only decisions that
require the owner go to the inbox.

`ops/dispatch.py` selects the inline dispatch profile for each Codex run. It
ignores user configuration, disables apps, plugins and automatic MCP
installation, and excludes personal skills from both user skill directories.
Bundled and repository skills keep their descriptions. No separate profile file
is needed by the single-script launcher.

Before merging a dispatcher change, run
`python3 ops/dispatch.py --dry-run <bead>` from the candidate checkout while
dispatch is idle. This selects one bead directly, bypassing queue eligibility
and claim checks. It reads Beads and GitHub, fetches the linked repair PR or
default branch into a disposable worktree, merges the base for a conflicting PR,
and runs the configured worker. It prints JSON with the checkout SHA, merge
details and worker report, then removes the worktree and its edits. Local logs
remain. The supervisor never acts on the report, pushes, or writes to GitHub or
Beads.

One run starts at most 12 beads. Optional `dispatch.json` settings:

- `max_workers` (default 1, serial as before): the one locked supervisor runs up
  to this many workers at once, never two in the same repository. Workers report
  changed files only after they run, so beads sharing a repository stay serial.
  Each bead is still claimed before its worker starts and unclaimed after.
- `max_load`: starts no further worker once the 1-minute load average reaches
  it. Running workers finish; the next scheduled run tries again.
- `worker`: the worker argv, replacing Codex. `{root}` is the checkout,
  `{report}` the report file; without `{report}` the worker's stdout is the
  report (a fenced JSON object is accepted). The brief comes on stdin. Codex's
  sandbox (no network, writes only to the checkout) comes from its own flags; a
  replacement command, such as Claude Code, must enforce the same itself.

- `host_worker` (hub-jjg27): a worker argv in the form of `worker`, used only
  for a bead ops-sync filed from a failing GitHub Actions job (`github-actions`
  label, `github:` ref) on a checkout of main. That worker runs on the dispatch
  Mac as the operator, so it can build, run simulators, read the failing run
  with `gh` and clean up the machine; its brief, not a sandbox, keeps remote
  writes with the supervisor. A PR head, Sentry or Better Stack input and every
  other bead keep the configured sandbox. Works alongside `container`; with no
  `container` set, every bead runs this worker on the host.
- `container` (hub-uzp4x): `{"image", "codex_home", "hosts"?, "docker"?}` runs
  each worker as a Codex agent inside a Docker container instead of Codex's
  Seatbelt over a host worktree. Absent keeps Seatbelt. The container holds a
  self-contained `.git` (only the checkout's commit, no remotes), has loopback
  of its own so the repo's tests run, drops every capability and joins an
  internal network whose only neighbour is `ops/sandbox/sandbox-proxy.py`. The
  proxy tunnels port 443 to `hosts` (default the OpenAI API names) and refuses
  names that resolve to private addresses. `codex_home` is a folder holding a
  **dedicated** worker `auth.json` (never `~/.codex`; dispatch refuses it); each
  run gets a copy. Dependencies install in a throwaway container (Linux
  binaries, registry access, no operator credentials), including nested
  `package-lock.json` and `bun.lock` two folders deep. Build the image with
  `docker build -t dibs-worker:1 ops/sandbox` on the dispatch Mac, then
  `python3 ops/dispatch.py --dry-run <bead>` once. Replaces `worker` and
  `worker_user`.
- For the non-container fallback on macOS, omit `container` and run
  `sudo ops/install-dispatch-user.sh "$USER" "$(command -v node)"` as the
  operator. Follow the printed login steps and copy the `worker_user` block into
  `dispatch.json` to run workers under a separate OS account. Remove
  `worker_user` before enabling `container`.
- A bead needs exactly one `repo:` label: without one dispatch gates it to the
  owner at once instead of defaulting to the workflow repository. Provider
  errors (`gh`, network) before checkout back off to the next run and spend no
  attempt, up to six times.
- For work requiring a host, private media or measurements, add `needs:host`,
  `needs:media` or `needs:metrics` at intake. These labels restrict execution
  and never grant access. The checkout worker skips unknown needs too, except
  `needs:repo`, which it can meet. It also leaves host-health and deploy-lag
  tasks to the operator
  ([host and backup incidents](beads-hub.md#host-and-backup-incidents)). If a
  worker discovers missing access, it reports `blocked` with `needs` set to
  `host`, `media` or `metrics` and says what is missing. A check of how agents
  behave (a fresh agent, another model, a connector) is `needs:agent` and goes
  to another agent, never to the owner. An authorized operator can find the
  original item with `dibs ready --label needs:host` (or its equivalent), claim
  it and remove the need only after resolving it. A CI bead (GitHub, TestFlight)
  is the exception: a fresh failure on it, unassigned, removes `needs:host`,
  since the new run carries new evidence. A worker's `blocked` verdict adds no
  `needs:*` label (except `agent`): the bead gets one more run with the worker's
  reason in its notes, then one inbox gate carrying that reason.
- Stalled deployment observations go directly to ops. A held release already has
  its own incident or decision.
- Before spending an attempt on a stuck PR, dispatch checks whether it has
  already merged or closed. A worker's verified report on a monitored PR or CI
  job waits for ops-sync (`awaiting_source`). Fresh failure releases the wait
  without refunding retries. Missing evidence keeps the task parked. A green PR
  requires all required results. Merge alone cannot prove deployment.
- A stuck-PR bead quotes the errors and log tail of every failed job, not only
  the required ones, so a worker sees the failing lane behind a summary check.
- For a conflicting PR the supervisor merges the PR's base into the worktree
  without committing. The worker resolves the conflict markers and lists those
  files. Publication commits the merge with the base's other changes and rejects
  unresolved paths or leftover markers. A run that does not publish undoes the
  merge.
- Publication uses a conventional single-line subject. If a hook or push fails,
  inspect the gate, preserved worktree and remote before retrying.
- Work from a `sentry` or `betterstack` bead opens a draft PR plus an inbox
  task: outsiders can write that text (a Sentry event needs only the app's
  public DSN), so it never merges itself. Dispatch checks both the source label
  and the external reference. Before pushing a repair to a ready PR, dispatch
  returns it to draft and confirms the same head is still open as a draft.
  Review the new diff, then mark the draft ready or close it.

- Dispatch records published PRs in metadata.pr. Ops-sync closes the task when
  the PR merges with required checks green. CI incidents still wait for the
  matching job to pass on main.
- For work outside supervisor waits, ops-sync reads standalone `Bead: hub-…`
  lines on same-repository PRs merged to main in the last seven days. It can
  close an open or in-progress task even while the holder is heartbeating.
  Gates, epics and later claims stay out of this path.
- A merged PR whose title names the bead, such as one a session opened and
  recorded only in notes, goes into the worker's brief: the worker verifies it
  on main and changes code only for what is still missing.
- Dispatch sets status to `blocked`, adds `parked` and clears the claim when
  recording pr, dispatch_run, awaiting_source or recovery metadata. ops-sync
  migrates existing open waits and restores `open` when the last wait clears.
  Blocks without the `parked` label belong to other workflows.
- pr and dispatch_run suppress dispatch until ops-sync sees the PR settle or the
  run complete. A closed unmerged PR goes back for repair.
- Attempts survive restarts. Gates and green runs reset the retry count but
  leave dispatch_cycles intact. Two unsuccessful attempts, six total cycles
  without completion produce one inbox gate on the bead itself, with the reason;
  there is no recovery task. Closing the gate resets attempts (and cycles, if
  the cap was reached). Inspect the preserved changes and logs first. Do not
  retry an uncertain remote write blindly.

Set `log_archive` in `~/.config/beads-hub/dispatch.json` to
`{"host": "<ssh host>", "dir": "<absolute path>"}` to archive worker logs on
hel. Recovery, failure and timeout notes and close reasons name the owner-only
copy. When sync handles closure, dispatch records the path in the merge or
verification note before handing off. Without configuration or if copying fails,
dispatch still records the local path.

The worker has no network. Before it starts on a checkout of main, the
dispatcher runs `npm ci --ignore-scripts` for each committed `package-lock.json`
at the root or one folder down, so the worker can run the repo's checks. A PR
repair skips this: npm can run code from a PR's `.npmrc` even with scripts off,
and the install runs with the operator's credentials.

Use `npm run test:ops` on the Mac to exercise the installed sandbox. Dispatch
timings and individual logs live under `~/Library/Logs/ops-dispatch`.

## Evening digest

When Telegram is the primary decision channel and ops-sync is configured, the
hub sends one message at 19:00 UTC, even on quiet days. It covers the configured
author's same-repository `dispatch/` PRs targeting main in `pr_repos`. Merges
count since the last successful digest (initially 24 hours). Open PRs are a
snapshot. Stuck is the subset flagged by ops-sync's rules. Needed rework counts
PRs in either group with a follow-up commit, including conflict repairs. Long
lists show a sample alongside the full count.

The digest runs independently of activity-feed targets. After a failure systemd
retries twice at ten-minute intervals. Inspect the user journal for
`beads-hub-digest.service`. A successful send records the cutoff in
`~/.local/state/beads-hub/digest-through` and suppresses repeats that UTC day.
