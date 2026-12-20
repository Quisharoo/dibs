# Dibs agent guide

- Use `dibs` for shared task tracking. Never run plain `bd setup` in a
  hub-connected repository. Run `dibs setup` to install hub-aware agent hooks.
- If `dibs` is missing, ask the owner for a join link (`https://<hub>/join`) and
  follow it. A cloud session also needs the hub's host on its allowlist and a
  route to it: a public address or `BEADS_HUB_PROXY`. If you cannot connect,
  tell the owner why before you track work anywhere else.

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
- Run `npm run setup` and `npm run all` before handoff. The aggregate check
  includes the secret scan and hub tests.

<!-- prettier-ignore-start -->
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

<!-- prettier-ignore-start -->
<!-- OPENWIKI:START -->

## OpenWiki

This repository has a generated `openwiki/` evidence index. It is optional just-in-time context, not required startup reading.

- Do not enumerate, preload, or search wikis at task start. Use retrieval when the user asks for it, when unfamiliar architecture or dependency behavior materially affects the task, or when source inspection leaves an important uncertainty. Stop once the question is grounded.
- When those conditions apply and OpenWiki retrieval tools are available, use `openwiki_search` for just-in-time context and `openwiki_read` for the relevant complete sections. If search returns `workspace_required`, ask which listed workspace to use and retry with its ID.
- Use `openwiki_list_workspaces` or `openwiki_list_wikis` when workspace membership itself needs to be discovered.
- If the retrieval tools are unavailable, read `openwiki/quickstart.md` and follow its links to the relevant pages.
- Treat source code and tests as authoritative. A brief's unknowns and review items are verification gaps, not automatic requirements.
- Prefer the narrowest quiet validation that proves the changed behavior. Preserve complete failure output.

Use the repository's documented maintenance process to refresh generated pages after source changes. Check its configuration and completed runs before relying on automatic updates. Do not hand-edit generated OpenWiki pages unless explicitly asked; prefer updating source code/docs and letting OpenWiki regenerate.

<!-- OPENWIKI:END -->
<!-- prettier-ignore-end -->
