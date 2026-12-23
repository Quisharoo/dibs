# Dibs agent guide

## Shared work

Use the configured Dibs CLI (`dibs` or `bdh`) for the intended hub and Space.
Keep one client and identity through close. Never retry a failed write through
another client or run `bd setup` in a connected repo.

Without a CLI, check MCP `list_spaces` and use the granted tools. Start once
with `work__create` and `session_id: "new"` if offered, otherwise
`work__start_session` if available. Reuse the session for writes. Renew long
claims about once a minute when granted. Stop and recheck ownership on failure.

For assigned cloud work without either client, use
`python3 -I scripts/cloud-read.py` from a trusted checkout if
`DIBS_CLOUD_ORIGIN` and `DIBS_IDENTITY_FILE` are set. Only a task response
proves access. Keep tokens out of logs.

Continue unrelated work silently when disconnected. Only connect on request. For
missing workspace tools use
[Copy MCP address](docs/chat.md#connect-a-workspace). For explicit machine
pairing follow [the client guide](docs/client.md), return the trusted discovery
approval link and code, or request **Copy invite for an agent** if unmatched.
Start a separate trial only on request.

## Development

- Use `git worktree add <path> origin/main`. Shared checkouts can be stale. Once
  your PR is open, remove it with `dibs worktree --done`.
- Run `npm run setup && npm run all` with Node.js 22.16+ before handoff. See
  [local dev hub](docs/core-setup.md#dev-hub-for-contributors) and
  [service runbook](docs/beads-hub.md).
- Keep core Beads and Dolt on loopback, public ingress opt-in and gateway
  permissions and attribution per client. Keep credentials, addresses and owner
  identifiers in operator config. Use placeholders in examples.
- Use ECMAScript modules, JSDoc and Node's test runner. Enforce
  [delegation principles](https://github.com/Quisharoo/delegation-manifesto)
  through types, generated copies or behaviour tests. Never match source with
  regex. For a missed breach add a check naming the principle and fix.
- Put agent guidance in tools, fields, help, conventions or errors.
  [Docs](docs/decisions/0009-docs-bootstrap-only.md) cover bootstrap and
  generated reference. Preserve the README pitch and change its agent table only
  when routes change.

## Review guidelines

- Report only P0/P1 findings: bead data lost or corrupted, a credential or
  secret exposed, hub auth bypassed, a gate (required check, Codex review, draft
  hold) that can be skipped so unreviewed code merges or deploys, or a change
  that breaks connected clients (`dibs`, agents, ops timers) in use. Skip P2/P3,
  style, docs and test polish: any open Codex thread blocks the merge, so a
  minor finding costs a fix round (decision 0001).
- A new second owner of an existing decision is a blocking finding.
