# Changelog

Notable changes to Beads Hub, newest first. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Beads Hub is at 0.x: a minor release may change the HTTP API, the MCP tools,
`bdh` commands or configuration files. Each such change is listed here under
**Changed** or **Removed** with what to do. [Releasing](docs/releasing.md) says
what counts as the public interface.

## Unreleased

### Security

- `dispatch_review_actors` in `policy.json` lets named machines, such as chat
  bots, dispatch work whose PR stays a draft until the owner approves it.
  Dispatch now warns when `dispatch_actors` is unset, which lets any machine on
  the hub start an agent. To let it check, have `read_labels` return
  `{dispatch_labels, dispatch_actors}`; a bare label list still works
  (hub-7zw3x).
- A child bead no longer copies any label in `dispatch_labels` from its parent,
  not just `dispatch` (hub-7zw3x).
- With `worker_user` set, `host_worker` runs as that account instead of the
  operator, and dispatch then takes `needs:host` beads. Dispatch drops any
  `.git` the worker wrote before it runs git itself. Without `worker_user`
  nothing changes (hub-bynay).
- The hub refuses a client write whose close reason contains `(answered by `.
  Only the owner page signs an answer, so a job can rely on it (hub-flm87).

### Added

- MCP and HTTP `list`, `ready`, `activity` and `create` accept a GitHub
  repository as `owner/name` or `repo:owner/name` once the space links it with
  `project_repos` in its [write policy](docs/beads-hub.md#write-policy). A
  renamed project is found under its current and former labels (hub-04v3k).
- `show` takes `view: "compact"` for current state, bounded text and the latest
  comments, naming everything it shortened or left out. `section` pages through
  one full text or the comment history. The default is still the full task. A
  synthetic task with 14 comments and long notes went from 28.5 KB to 6.0 KB
  (hub-04v3k).

### Changed

- `list` with `q` puts the best match first: ID, whole title, start of title,
  whole word, then other matches. Above 500 matches it stays newest first and
  says so. In a synthetic queue an exact title went from outside the first 100
  results to first (hub-04v3k).
- `brief` rows from `list` and `ready` no longer carry dependencies, metadata,
  owner or timestamps other than due, snooze and close dates. They add `claim`.
  Omit `brief` for full rows. 100 synthetic search rows went from 30.2 KB to
  19.1 KB, and the default 25 are 4.8 KB (hub-04v3k).
- MCP and HTTP `create` files a retired `repo:` label under its replacement
  instead of refusing it. The CLI still names the replacement (hub-04v3k).

- The instructions given to connected agents no longer assume a dispatcher or
  name the maintainer's own tools. If you run dispatch, add the
  [unattended work line](docs/dispatch.md) to `conventions.md` before upgrading,
  or agents stop using the `dispatch` label (hub-icclg).
- `dibs moved` names the P0-P2 work that shipped under its repo and area, marks
  what dispatch did, and counts smaller work and cleared alerts. When nothing
  cites a PR it names the finished work instead. Areas come from a line such as
  ``- One area: `app`, `ops`.`` in `conventions.md`; without it, work is grouped
  by repo only. It also counts closures that say deployed or fixed with a PR
  number, and the "Linked PRs merged" wording it used to miss. The one-line form
  says `N shipped` instead of `N citing a merged PR` (hub-y1rk6).

- MCP and HTTP `ready` now match `dibs ready`. They exclude epics and parked
  tasks before pagination. Request the `parked` label explicitly to include
  parked tasks, or use `list` to see epics (hub-bq22v).

- The client moves to Beads 1.4.2; the hub core stays at 1.4.0. Clients update
  themselves within the hour. `dibs duplicate`, `dibs supersede` and
  `dibs unclaim --reason` now work instead of failing with "not supported by the
  http backend". `dibs dep list` with several ids exits 1 when a request fails,
  not 0 with a partial list, so check its exit code (hub-fok2j).

- Dispatch opens a PR again when a worker finishes with checks left for after
  the merge. The hub had refused the update that saves those checks (hub-me6nu).

- A dispatched fix commits under the worker's own conventional subject with a
  `Bead:` trailer, not `chore: dispatch <bead>`, and comments on a repaired PR
  naming its holder, bead and finding before it pushes (hub-62lq7).

### Added

- On a hub with `dispatch_labels`, a new P1 bug with a `repo:` label but no
  dispatch label gets a note that no worker will take it, and whether the filing
  machine may queue it. `dibs create` prints the note (hub-t0ila).
- `dibs worktree --done [path]` removes a worktree once its PR is open. It
  refuses if work is uncommitted or not in an open or merged PR (hub-s6ypu).
- MCP and HTTP `update` can correct `acceptance_criteria` under the same
  revision and claim checks as other edits. Omit the field to keep it.
- Filter `dibs activity` with `--label` (all) and `--label-any` (any). Repeat a
  flag or separate labels with commas. Filters apply before each section's
  limit, using each human gate's own labels.
- Owners can grant MCP and HTTP `defer`, `undefer` and `unclaim` separately.
  Existing access stays unchanged. Use an ISO timestamp with a time zone for
  timed deferral and the original claiming session for release.
- `dibs defer` and `dibs undefer` now use the supported Beads HTTP update
  operation. Previously the native commands could report an unsupported write
  and still exit successfully.

- MCP `activity` accepts `label` and `label_any` just like `list` and `ready`.
  Filters apply before each section’s page limit. Human gates match their own
  labels. Omit both filters for the whole Space.

- Agent guidance says how to open the session behind a past task, with any
  session tool or none (hub-zqs9n, hub-inuph).

- Dispatch saves the Codex session that did the work as `worker_session` in the
  bead's metadata (hub-3dnfe).

- MCP `list_spaces` includes the current connection’s tool names, parameters,
  top-level enum choices and input schema revision so agents can spot stale
  client definitions.

- MCP `ready` now accepts `brief: true` to omit long text, like `list`. Use
  `show` for details. The default response is unchanged.

- `dibs setup` installs a silent, optional Stop hook for Claude Code and Codex.
  To enable it, set `DIBS_STOP_HANDOFF=1` when starting the agent. To share a
  summary, make the entire final reply one line, for example
  `Dibs handoff hub-x1y2z: Tests pass. Waiting for review.` Only the named task
  receives the summary, and only while this session holds it. Anyone who can
  read the task can read the summary. The hook skips ordinary replies and never
  reads chat transcripts (hub-1f9wj, hub-f0ew7).

- [A Pi Roam plugin](integrations/pi-roam/README.md) lists the queue in Roam,
  starts a session from a task and gives each Roam conversation its own holder
  (hub-lhti7).

- Any CLI agent can use `dibs` under its own name. Set `BEADS_CALLER` and the
  holder shows it, for example `pro/my-agent/…` instead of `pro/shell/…`. A
  claim made from a one-off command shell is now held by the program that
  launched the shell, so it lasts across terminal calls. `dibs` warns when it
  cannot find one, or when several sessions might share it. A job that holds a
  claim under a custom name while its client updates cannot close it; the claim
  lapses when the job ends. Deploy the hub first (hub-3ajz3).

- `dibs` recognises Pi and Pi Roam. Their claims show as `pi` with the Pi
  session, and each Pi Roam session has its own holder that lasts across
  terminal calls and worker restarts. Clients update from the hub, so deploy the
  hub first (hub-roam3).

- The MCP `list` tool accepts `closed_after`, `closed_before` and `brief` to
  narrow history reads before paging. Keep the same filters on each page.
  `dibs list --status closed --sort closed --limit 150` now checks recent
  closures first and searches older history when needed.

- `dibs activity` groups current claims by holder and separates expired leases,
  unleased work and blocked tasks. It includes ready work and human gate
  headlines. `dibs activity --json` and the Space's MCP `activity` tool return
  the same fields. List access is required. Ready work requires its own grant.
  Each section flags incomplete or unavailable results.

- `ops/flow.py` keeps one record per bead of the time it spent waiting, claimed,
  blocked and deferred, and reports p50 and p90. The daily job updates it. It
  files no tasks (hub-rdufj).
- `dibs pickup` starts an agent from cron when a task labelled for it is
  waiting. If that agent dies, its task is freed within a minute or so.
- `handoff-wake.json` targets accept `filed_by`: the agent also hears when
  another machine closes a handoff it filed.
- Pairing with `--no-wait` keeps the installer and prints one short command that
  finishes after approval (hub-el856).
- The approval page has **Approve view only**: it grants the ticked view tools
  and no change tool (hub-t3iqf).
- Dispatch `host_worker`: a red CI job on main can run its worker on the
  dispatch Mac, where it can build, run simulators and read the failing run;
  every other bead keeps the sandbox (hub-jjg27).
- `dibs moved` prints what closed since the last time it was run on this
  machine, how many closures cite a merged PR, what is in progress or blocked
  and how many decisions wait for the owner. `--one-line` gives the counts only;
  session start shows that line. A hub that takes longer than 10s (3.5s for the
  one-line form) is reported as `hub did not answer within Ns`, and one that
  cannot be read as `hub unreachable`.

- A space can retire old project labels with `retired_labels` in its write
  policy, for example `{"retired_labels":{"repo:old":"repo:new"}}`. Attempts to
  add an old label name its replacement. Removing it still works. Remove this
  setting before rolling back to a version that predates it.

- MCP `create_batch` creates tasks, parent links and blockers in one transaction
  for connections with `create`, `show` and `dep_add`. Retry the same items with
  the same `idempotency_key` on that connection to recover the original IDs. For
  CLI plans, `dibs create --graph plan.json` requires a stable first node ID and
  records attribution per node. See `dibs create --help` for an example.
- `list` and `ready` filter by all (`label`) or any (`label_any`) supplied
  labels. `list` also accepts multiple statuses and title or ID search via `q`.
- `dispatch.json` accepts `container`: dispatch workers run in a Docker
  container with their own loopback, no host credentials and egress only to the
  model API through an allowlist proxy. Omit it to keep Seatbelt. See
  [Dispatch](docs/dispatch.md).
- ops-sync reruns the failed jobs of a watched workflow once when no test step
  ran (startup failure, runner selection, queue timeout) and counts the rerun in
  `~/.local/state/beads-hub/infra-reruns.jsonl`. `ops/runner_watchdog.py`
  restarts a self-hosted runner offline for over 15 minutes. See
  [Infrastructure failures](docs/beads-hub.md#infrastructure-failures).
- Configure task spaces independently with `space-<name>-policy.json`. Gate
  instructions follow the active policy.
- The weekly row has a `signals` key: red time and episodes per watched
  workflow, detection coverage, fix holds and unwatched workflows, from GitHub
  Actions runs. `weekly.py --signals` prints what is red now. One P2 task is
  filed for a workflow red 48 hours with no open bead. See
  [Weekly delegation evidence](docs/weekly.md).

- The MCP and HTTP `create` tool schema marks what the space's `policy.json`
  requires (acceptance criteria, a project label with its valid values), and a
  refused create names every missing field at once.
- `create`, `update` and `close` replies include the issue's `revision`, so the
  next update needs no `show` call.
- Gateway request logs name the path and, for a refusal, the reason.

### Changed

- Dispatch no longer checks CPU or load before starting a worker. It refuses a
  `dispatch.json` that sets `max_load` or `min_idle_cpu`: remove them and use
  `max_workers` (hub-9gbes).
- A `dibs create` whose description has an `## Acceptance Criteria` section now
  meets the acceptance policy without `--acceptance`. The hub copies the section
  into the field, so following the bug template no longer ends in a refusal.
- `dibs worktree` installs the locked npm dependencies of a newly created
  worktree (repository root and `hub/`, without lifecycle scripts), so tests and
  lint run at once. It warns and still prints the path if the install fails
  (hub-yse68).

- Dispatch repairs its own stuck PRs again: the owner's name is compared without
  regard to case, as GitHub does (hub-mdz3m).

- Dispatch with `host_worker` and no `container` runs every task on the host,
  with a brief that says so (hub-jjg27).

- Dispatch blocks a bead with no `repo:` label and records the reason in its
  notes. A transient `gh` error no longer spends an attempt.

### Changed

- The weekly job no longer files `flow:<label>` or `flow:bottleneck` tasks, and
  `weekly.py --flow` and `"flow_mode"` in `ops.json` are gone (remove the
  setting; it is ignored). The weekly row drops `direct_user_merges`,
  `unknown_review`, `shell_closes` and `unclassified_closes`.

- A holder’s `comment` or `update` on its own claimed task now renews the
  claim’s lease, so an MCP session that keeps working no longer shows an expired
  lease without calling `heartbeat` (hub-yse68). Core still refuses a renewal
  from anyone but the holder.

- Auto-deploy records a merge that changes no runtime file (prose, CI) as
  deployed without restarting the hub, and a stopping gateway finishes the
  requests in flight before it exits.

- The [local trial](docs/core-setup.md#local-trial-without-docker) runs on macOS
  without Docker, Go or Homebrew. The same setup and launcher commands as on
  Linux download a pinned macOS core, the Beads client and Dolt, and verify each
  checksum.

- `dibs open` prints the owner page address and opens it in the default browser,
  and `dibs health` prints it as `owner_page=`. The hub supplies the address in
  its identity response when a client asks with `owner=1`. The MCP server now
  sends instructions that say what a task id looks like and that a message
  holding only an id means "show that task"; the `show` tool and the generated
  agent guidance say the same. Rerun `dibs setup` in consumer projects to pick
  up the guidance. See [the client guide](docs/client.md#optional-agent-hooks).

- Optional
  [assigned task reader](docs/client.md#read-an-assigned-task-on-a-fresh-machine)
  for cloud workloads with short-lived signed identities. The loopback service
  and outbound tunnel are disabled by default.

- The owner page offers **Connect a workspace** on OAuth-enabled hubs. Agents
  can use the approved MCP connection without installing the CLI. Task spaces
  with write access expose `start_session` and accept an optional `session_id`
  on writes. The new `heartbeat` tool requires its own grant. Existing owners
  can reconnect to grant it. Refresh cached tools and rerun `dibs setup` in
  consumer projects to pick up silent startup when the CLI and cloud token are
  absent. See [parallel agents](docs/chat.md#parallel-agents).

- Agents can find a configured hub, a tagged Tailscale peer or an optional
  private GitHub directory and bring the owner an approval link. Use
  `dibs setup --github-discovery` to create the directory. Disposable agents can
  request 24-hour CLI access with `--pair-session` (installer `--session`,
  enrollment kind `session`). The name prefix `session-` is reserved for new
  enrollments. See
  [agent pairing](docs/client.md#let-your-agent-bring-you-the-approval-link).

- ops-sync can land pull requests on GitHub events: the webhook receiver now
  also accepts pull request, review, comment, check suite and push events at
  `/github` and runs a landing-only pass (`sync.py --pr-only`), so a green PR
  gets `codex-review` and auto-merge within a minute instead of at the next
  ten-minute run. The timer still runs as the safety net.
- New local trials and newly approved work clients can run `dibs blocked` with
  the `blocked.list` read permission. Existing grants are unchanged.

- One Dibs connector with per-space approval, named personal spaces, Beads
  deadlines and a shared reminder inbox.

### Changed

- The `create` tool description and the default `dibs conventions` page state
  the acceptance and project-label rules only when `policy.json` enforces them
  (`require_acceptance`, `projects`), in the words of the refusal. A hub with no
  policy no longer tells agents to follow either. Nothing to do.

- A deploy enables an optional timer only when its configuration exists:
  `handoff-wake.json`, `ops.json` (ops-sync and weekly), and commit signers in
  `deploy.env` for auto-deploy. A default install schedules only backup and
  reclaim. Deploys leave an active auto-deploy timer running even if the signer
  settings are removed. See
  [what a default deploy also starts](docs/core-setup.md#what-a-default-deploy-also-starts).

- `dibs ready` piped to `head` stops quietly instead of printing a Python
  traceback, and the "More available" notice prints after the last item.

- The local launcher (`hub/local.sh`) refuses to run as root and says why. Beads
  refuses a root-owned workspace, which used to fail at core start with only
  usage text.

- New owner-approved `/mcp` connections and private app keys with space grants
  use space-prefixed tool names. Refresh the tool list. Existing OAuth grants
  retain their original scope. [Connection guide](docs/chat.md).

### Removed

- The GitHub decision channel. Answer every human gate on the owner page,
  including those a release job reads. Gone with it: `channels.json`,
  `inbox-app.env`, `inbox-app.pem`, the gate-alerts timer, `github` logins in
  `people.json` (remove them before upgrading, or the gateway stops with an
  error naming them) and named approvers for gates. **`approvals_required: 2`
  now covers connection approvals only: the owner alone answers gates.** A
  deploy stops and removes the old units. Answer or note any open inbox issue on
  the page, then delete the files and the GitHub App (hub-flm87).
- `scripts/dispatch-report.js --inbox`.
- Dispatch files no human gates. Work it cannot finish becomes `blocked` with
  the reason in its notes; set it to `open` for a fresh run (hub-e28k6).
- Claims on tasks that are not in progress. The reclaim timer clears the holder
  of any open, blocked or deferred task, including one assigned to a bare
  machine or person name; use a label for standing ownership (hub-5ocz8).
- Coordinator release: `hub/grant-release.sh`, the `issues.release.any` scope
  and `bdh unclaim --force`. Release a live claim from `/admin` (hub-5ocz8).
- The activity feed: `hub/activity-feed.js`, its timer and `activity-feed.json`.
  A deploy stops and removes the units; delete the file if you have one. Read
  progress with `dibs moved` (hub-cbyr9).
- Dispatch's per-action worker report. A worker now ends with
  `{"result": "done" | "stuck", "summary"}`; dispatch reads the changed files
  from Git and decides whether to publish or close. A custom `worker` or
  `host_worker` command needs no change if it follows the prompt on stdin.
  Remove `ci` from `dispatch.json`: workers no longer start CI runs, and
  `dispatch_run` waits are gone (hub-gsq4z).
- Dispatch's leftover checkouts. A run that does not publish saves its changes
  as `<bead>.patch` beside the local logs, deletes the checkout and retries
  within the usual limits. `recovery` metadata no longer holds a task
  (hub-900q9).
- "PR names unclaimed work" beads from ops-sync. Close any still open by hand
  (hub-5ocz8).

- The Telegram and Matrix decision channels, Telegram pairing, the evening
  digest and every pushed notice (reminders, handoffs, activity feed). Answer
  gates on the owner page and read progress with `dibs moved`. Before upgrading,
  remove `telegram` and `matrix` from `channels.json`, `telegram` and `matrix`
  fields from `people.json`, and `channel` targets from `handoff-wake.json` and
  `activity-feed.json`: a leftover one stops that job with an error naming it. A
  deploy stops and removes the old units. Then delete `telegram.env` and
  `matrix.env`, and revoke their tokens (hub-42bo5).

- ops-sync no longer checks merged branches for late pushes (`late pushes`
  beads, `github:<repo>:late:` references) or reads Xcode Cloud (`xcode_cloud`
  in `ops.json` is ignored; delete it). The weekly row drops `no_human_review`:
  `reverted`, `linked_bug` and `either` now count all merged PRs. Existing late
  and Xcode Cloud beads can be closed by hand.

- The legacy `/household/mcp` and `/household/tools/*` endpoints. Reconnect
  through [Dibs spaces](docs/chat.md#connect-a-workspace) and approve the
  existing space. Old credentials cannot be reused on the shared endpoint. Named
  project URLs and existing shared connections stay the same.

- `ops/coach_otlp_archive.py` and its launchd template. It archived one app's
  trace store and now lives with that owner's machine config. Installs that ran
  it should point their launchd job at the new copy.

## 0.1.0 - 2026-12-19

The first tagged release of the hub as it runs today.

### Added

- A self-hosted hub on Beads core and Dolt, kept on loopback behind scoped
  gateways, with every claim and comment recorded under the agent that made it.
- `bdh`, a client for agents with a terminal: ready, claim, close, gates, spaces
  with `--space`, and self-update from the hub.
- An MCP endpoint for chat assistants, including raising human gates.
- Joining by approval code: each machine or app shows a code the owner confirms,
  and each machine makes its own key.
- Passkey sign-in for the owner, and a private CA option for the installer,
  `bdh` and `bd`.
- Spaces: separate databases, such as work and household, each with its own
  grants.
- A decision inbox for human gates through GitHub issues, Telegram or Matrix,
  chosen in `channels.json`, with more than one approver.
- Deployment with or without Tailscale, including a Caddy front door, with a
  preflight check and automatic deploys of signed commits on `main`.
- Leases that expire when the claiming session goes idle.
- Nightly backups with per-day pruning.
- Optional ops automation (`ops/`): incidents and CI failures become beads, a
  headless dispatcher works labelled beads in a sandbox, and owner PRs merge
  once required checks and Codex review pass.
