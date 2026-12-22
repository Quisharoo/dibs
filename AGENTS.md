# Dibs agent guide

- Prefer the local Dibs CLI (`dibs` or `bdh`) when configured for the intended
  hub and Space. Keep the same client and identity from claim through close.
  Never retry a failed write through another client.
- Without a configured CLI, use an authorized Dibs MCP connector. Check
  `list_spaces` and use the granted tools for the right space. For a first write
  with `work__create`, use `session_id: "new"` when offered to start and create
  together. Otherwise call `work__start_session` once per agent run when
  available. Reuse its `session_id` for every write, including `work__claim` and
  `work__close`. Keep one identity throughout a task. Renew long claims with
  `work__heartbeat` about once a minute while active if granted. Stop and
  recheck ownership if a claim or renewal fails.
- For an assigned cloud task without either client, if both `DIBS_CLOUD_ORIGIN`
  and `DIBS_IDENTITY_FILE` are configured, run
  `python3 -I scripts/cloud-read.py` from a trusted checkout. Keep tokens out of
  logs. Only a task response confirms access. Continue unrelated work if the
  read fails.
- Never run plain `bd setup` in a hub-connected repository.
- Continue unrelated work silently when disconnected. Never request an invite or
  run discovery just because the CLI is absent.
- When asked to connect to an existing hub, use the workspace connector or
  existing CLI/cloud identity if available. If workspace tools are missing,
  direct the owner to
  [Connect a workspace → Copy MCP address](docs/chat.md#connect-a-workspace).
  For explicit machine pairing, use trusted discovery and return the approval
  link and code. If there is no trusted match, ask for **Copy invite for an
  agent** from the owner page. Stop there; only start a local trial if the user
  asked to try a separate list.

- To connect a machine, follow [the client guide](docs/client.md). Use
  [the hub runbook](docs/beads-hub.md) for service ownership and operational
  constraints. Hub gateway code, tests, service units, and release scripts live
  under `hub/`.
- Keep the core Beads and Dolt listeners on loopback. Preserve per-client
  permissions and attribution at the gateways and keep public ingress opt-in.
- Keep credentials, addresses and the owner's identifiers in operator-owned
  configuration. Use placeholders in repository examples. The shared standard
  (`standard / check`) enforces this on files, history and every PR's title,
  body and commits; `scripts/scan-secrets.js` adds the hub-only rules. Machine
  nicknames such as hel are fine in prose.
- Use ECMAScript modules and JSDoc types for JavaScript. Test gateway and
  release behavior with Node's test runner.
- Work in a worktree from `origin/main` (`git worktree add <path> origin/main`),
  not in a shared checkout: nothing keeps one current, and agents have read code
  a hundred lines out of date. A SessionStart hook says when `main` here is
  behind.
- Put a fact where an agent using Dibs meets it (tool or field description,
  `--help`, served conventions, the error message), not in a docs page; docs
  keep bootstrap and generated reference only
  ([decision 0009](docs/decisions/0009-docs-bootstrap-only.md)).
- The README opens with a short pitch for people (summary, "Things to try", "Get
  started"), then routes agents. Keep the pitch. Change the agent table only
  when a route is added or removed, and put new facts in the page that owns
  them.
- Run `npm run setup` and `npm run all` before handoff. The aggregate check
  includes the secret scan and hub tests.

<!-- prettier-ignore-start -->
## Develop

Node.js 22.16 or newer: `npm run setup && npm run all`.

## Dev hub for contributors

For changing Dibs itself. To try Dibs instead, use the [local trial](docs/core-setup.md#try-it-on-one-machine), which runs pinned release binaries. `npm run dev` starts Dolt, the core and the gateway on loopback, with no systemd or Tailscale. It needs Dolt and the Beads 1.4.0 client (`bd-hub`, from the installer) on `PATH`, or `BEADS_DEV_DOLT`, `BEADS_DEV_CLIENT` and `BEADS_DEV_CORE` pointing at them. Data lives in `.dev/` (git-ignored, separate from the contract tests), so a restart keeps your tasks. Ctrl-C stops every server and frees ports 28140-28142 (`BEADS_DEV_PORT` moves them).

In a second shell, `.dev/bdh` is the hub client wired to it. `--acceptance` says what done looks like and `-l repo:demo` labels the task with its repository; the dev hub's policy asks for both:

```sh
.dev/bdh create 'Try the dev hub' -d demo --acceptance 'closed below' -l repo:demo --silent
.dev/bdh ready
.dev/bdh update <id> --claim
.dev/bdh close <id> --reason 'Dev hub works'
```

Delegation principles: [the delegation manifesto](https://github.com/Quisharoo/delegation-manifesto).
Enforce them with the strongest mechanism that fits (types, generated copies, behaviour tests), never a regex over source.
When a breach slips through, the fix adds the check that would have caught it, and that check's failure names the principle and the fix.
<!-- prettier-ignore-end -->

## Review guidelines

- Report only P0/P1 findings: bead data lost or corrupted, a credential or
  secret exposed, hub auth bypassed, a gate (required check, Codex review, draft
  hold) that can be skipped so unreviewed code merges or deploys, or a change
  that breaks connected clients (`dibs`, agents, ops timers) in use. Skip P2/P3,
  style, docs and test polish: any open Codex thread blocks the merge, so a
  minor finding costs a fix round (decision 0001).
- A new second owner of an existing decision is a blocking finding.
