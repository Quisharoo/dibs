# Dispatch on macOS

The hub owns the queue. The operator supplies a local
`~/.config/beads-hub/dispatch.json` with a default repository and an argument
array that reads just the gateway policy's dispatch keys. For example:

```json
{
  "workflow_repo": "example-owner/app",
  "read_labels": [
    "jq",
    "-c",
    "{dispatch_labels, dispatch_actors}",
    "/path/to/policy.json"
  ]
}
```

Before the first run, decide [who may dispatch](#who-may-dispatch). By default
any machine on the hub can start an agent here.

Install `ops/run-latest.sh` as `~/.local/bin/beads-run-latest` and run
`ops/install-dispatch.sh` in the permanent checkout. Switch launchd only when
the previous job is idle. The launcher fetches the dispatcher from hub main. The
hub's ops-sync timer owns merge retirement and verification waits. Include their
repositories in `pr_repos`
([where the watch list lives](beads-hub.md#where-the-watch-list-lives)). The
workflow repository is the default for older merge links. Disable the previous
client merge timer when switching over. Keep its saved configuration for
rollback.

Agents only hand work to dispatch if the hub's conventions tell them to. Add a
line to its [`conventions.md`](beads-hub.md#conventions):

```markdown
- Unattended work: label it `dispatch`. It runs headlessly and exits when done.
```

## Who may dispatch

A dispatch label starts an agent on this machine, and its PR can merge without
you. Limit who can add one in the hub's
[`policy.json`](beads-hub.md#write-policy):

```json
{
  "dispatch_labels": ["dispatch", "ci-review", "github-actions"],
  "dispatch_actors": ["owner-machine", "hub-machine"],
  "dispatch_review_actors": ["chat-bot"]
}
```

- `dispatch_labels`: the labels dispatch picks work up by. Without it the other
  two keys do nothing.
- `dispatch_actors`: machines that may add them. The hub refuses the label from
  any other machine, which can still create the bead. Include the machine that
  runs ops-sync. **Without this key, any machine may dispatch**, and each
  dispatch run says so in its log.
- `dispatch_review_actors`: machines that may add them only for work you
  approve. The hub adds the `external-input` label in the same write, and
  dispatch opens the PR as a draft. Drafts never merge themselves: read the
  diff, then mark the PR ready or close it. Only a machine in `dispatch_actors`
  can remove the label. A machine on both lists is treated as review-only.

A P1 bug filed with a `repo:` label but no dispatch label is accepted, and the
hub notes on it that no worker will take it and whether that machine may queue
it. `dibs create` shows the filer the note.

Use machine names as the hub's owner page shows them. Edits need no restart.

If `read_labels` returns only the list of labels, dispatch still runs, but logs
that it can't tell who may dispatch. Use the command above instead.

A machine without the label can still edit the text of open beads, including
ones already queued. The draft rule covers work a listed machine queues, and its
own beads that your answer to a question queues. It doesn't cover its edits to
beads queued by others. Workers also read whatever logins you gave them, before
any PR exists. Run them under a separate account (`worker_user` in
[Dispatch lifecycle](#dispatch-lifecycle)) with only what they need.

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
remote default branch and uses a separate worktree for each task. Checkout hooks
don't run there, so a repository's own setup can't link your local secrets in.

Every task gets the same short prompt (`brief` in `ops/dispatch.py`): fix the
cause, stay within the task, prove it, never publish. Put what is specific to a
task in its acceptance criteria, not in the prompt. The worker ends with
`{"result": "done" | "stuck", "summary": "..."}` and the supervisor does the
rest:

- `done` with changes in the checkout: commits them, opens or updates the PR.
- `done` with none: closes the bead with the evidence. A monitored CI job or PR
  waits for ops-sync to confirm it.
- `stuck`: dispatch comments with the summary and blocks the bead. Monitored CI
  and PR beads stay open under `needs:host`. If delivery fails, dispatch keeps
  the summary locally and retries delivery before starting another worker for
  that bead. Dispatch never files a human gate.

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

- `untouched_seconds` (default 3600) sets how long a ready, unassigned
  `dispatch` bead can go without an attempt before dispatch files one task.
  Dispatch measures from the last update, falling back to creation, and
  preserves that time when recording a skip reason on the bead. It closes the
  task once the bead has been started, claimed or closed. A ready P1 bug with a
  `repo:` label but no dispatch label gets one task after the same wait, because
  the machine that filed it may not be allowed to queue it. Dispatch never adds
  the label itself.
- `notification_target` (default `ops`) sets the label for those tasks. Choose a
  label outside the dispatch queue, for example `triage`.
- `max_workers` (default 1, serial as before): the one locked supervisor runs up
  to this many workers at once, never two in the same repository. Each bead is
  still claimed before its worker starts and unclaimed after. This is the only
  limit on load. Dispatch refuses the retired `max_load` and `min_idle_cpu`. A
  project with heavy builds should queue them itself, as a machine-wide lock
  does.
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
  `container` set, every bead runs this worker on the host. With `worker_user`
  set it runs as that account instead of the operator, and dispatch also takes
  `needs:host` beads.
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
  `dispatch.json` to run workers, `host_worker` included, under a separate OS
  account. It cannot reach the operator's home, so it has only the logins you
  give it. Its brief lets it use those to read, and in Dibs also to file tasks
  and add notes. The brief is not a control: give it read-only tokens, its own
  Dibs client, and nothing that can deploy. Each run gets its own copy of the
  checkout's git history with no remote; dispatch discards that copy, and any
  other `.git` the worker made, before it publishes. If the account cannot
  start, the run fails; it never falls back to the operator. A process the
  worker detaches into its own session can outlive the run. Per-user locks are
  not shared between accounts: pass a shared path in the argv, such as
  `["/usr/bin/env", "LOCK_PATH=/Users/Shared/…", "codex", …]`. Remove
  `worker_user` before enabling `container`.
- A bead needs exactly one `repo:` label: without one dispatch blocks it at once
  instead of defaulting to the workflow repository. Provider errors (`gh`,
  network) before checkout back off to the next run and spend no attempt, up to
  six times.
- For work requiring a host, private media or measurements, add `needs:host`,
  `needs:media` or `needs:metrics` at intake. These labels restrict execution
  and never grant access. The checkout worker skips unknown needs too, except
  `needs:repo`, which it can meet, and `needs:host` when `host_worker` and
  `worker_user` are both set. Even then it leaves a monitored bead dispatch gave
  up on, and one whose PR merged and awaits a live check (`live_check`), to an
  operator. It also leaves host-health and deploy-lag tasks to the operator
  ([host and backup incidents](beads-hub.md#host-and-backup-incidents)). A check
  of how agents behave (a fresh agent, another model, a connector) is
  `needs:agent` and goes to another agent, never to the owner. An authorized
  operator can find the original item with `dibs ready --label needs:host` (or
  its equivalent), claim it and remove the need only after resolving it. A CI
  bead (GitHub, TestFlight) is the exception: a fresh failure on it, unassigned,
  removes `needs:host`, since the new run carries new evidence.
- Stalled deployment observations go directly to ops. A held release already has
  its own incident or decision.
- Before spending an attempt on a stuck PR, dispatch checks whether it has
  already merged or closed. A worker's `done` without changes on a monitored PR
  or CI job waits for ops-sync (`awaiting_source`). Fresh failure releases the
  wait without refunding retries. Missing evidence keeps the task parked. A
  green PR requires all required results. Merge alone cannot prove deployment.
- A stuck-PR bead quotes the errors and log tail of every failed job, not only
  the required ones, so a worker sees the failing lane behind a summary check.
- For a conflicting PR the supervisor merges the PR's base into the worktree
  without committing. The worker resolves the conflicts. Publication commits the
  merge with the base's other changes and rejects leftover markers.
- Publication uses a conventional single-line subject. A failed hook or push is
  retried like any other failure; a push that did land is found and reused.
- A checkout never outlives its run. Changes that were not published are saved
  as `<bead>.patch` beside the local logs and named in the notes. The next run
  starts clean. Nothing needs inspecting before a retry; to reuse the work, run
  `git apply` on the patch.
- Work from a `sentry` or `betterstack` bead opens a draft PR: outsiders can
  write that text (a Sentry event needs only the app's public DSN), so it never
  merges itself. So does work queued by a machine in
  [`dispatch_review_actors`](#who-may-dispatch). Dispatch checks the source
  label, the `external-input` label and the external reference. Before pushing a
  repair to a ready PR, dispatch returns it to draft and confirms the same head
  is still open as a draft. Review the new diff, then mark the draft ready or
  close it.

- Dispatch records the Codex session that did the work in
  metadata.worker_session. `claimed_via.session` is the supervisor's own run.
  The default workers use `--ephemeral`, so Codex saves no transcript to open.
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
  recording pr or awaiting_source metadata. ops-sync migrates existing open
  waits and restores `open` when the last wait clears. Blocks without the
  `parked` label belong to other workflows.
- pr suppresses dispatch until ops-sync sees the PR settle. A closed unmerged PR
  goes back for repair.
- Attempts survive restarts. Two unsuccessful attempts or six total cycles leave
  the bead `blocked` with the reason in its notes, and `dibs moved` counts it as
  stuck. Setting it to `open` buys a fresh run. A CI or PR bead instead stays
  open with `needs:host`: ops-sync closes it on recovery and returns it to
  dispatch only for a new failure. When dispatch itself failed (not the worker's
  verdict, not the six-cycle bound), the bead records which dispatch gave up,
  and the first run of a changed dispatch removes `needs:host` and resets its
  attempts.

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
