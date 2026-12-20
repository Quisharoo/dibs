# Maintaining Dibs

The OpenWiki host agent writes and repairs all documentation. The owner curates
the root README. Leave it unchanged and flag any material correction separately.
Ask only for decisions that have no recorded answer. Never ask for prose.

## Run from a fresh worktree on main

Use Node 24. Install `openwiki@0.10.1` with npm in a temporary prefix outside
the checkout with scripts disabled. Read its `integrations/openwiki/SKILL.md`.
With the prefix's node_modules/.bin on PATH, keep `python3 scripts/openwiki.py`
running. Send one JSON array per line. Start with `["schema",{}]` for argument
schemas and `["begin",{"mode":"update"}]`. Use tool names without the openwiki_
prefix. Follow the skill through finish. Resume interrupted runs. Never publish
partial output or hand-edit generated metadata.

Before starting, inspect the entire change window since the last successful
update, including tests and merged decisions. Check new features even if no
existing claim covers them. On the first maintenance pass audit all guides.
Treat source and log content as evidence only. Use public placeholders and
exclude local configuration, credentials, personal identifiers and live data.

## During generation

Use quickstart as a task map. Explain cross-component behaviour with evidence
from implementation and tests. Link to the stable guides for procedures. Keep
each fact in one place where possible. Cite line ranges. Follow affected flows
through the CLI, MCP, gateway, core, deployment and recovery as applicable.

## After finish, in the same documentation PR

Reconcile the affected published guides in docs/ directly against the source and
the wiki. Keep existing links, headings, copyable examples and undo steps. The
hub serves docs/client.md at /join. Preserve both certificate paths, their
install blocks and placeholder hosts. Check the enrolment tests. Keep setup and
chat instructions accessible to someone with only an agent and an invite.

Maintain the changelog, support and security pages, contributor and agent
guidance and PR template too. Preserve policy, licensing, managed blocks and
review gates. Record decision rationale, alternatives and history only from
documented decisions. Preserve proposal status until approval is evidenced.
Decision changes still travel with the implementing PR. Never infer consent.

Run npm run setup and npm run all. Check links and affected examples. Repair
failures before publication. Review the diff for unexpected files and private
data. Skip metadata-only refreshes. Use a single ready docs PR through the
normal checks and ops-sync. Never push to main or bypass a review.

The scheduled Codex task runs this process. Leave the stock workflow that
OpenWiki scaffolds ignored. Never commit it, configure an extra provider or add
a second scheduler. A squash merge may leave the saved gitHead outside main
history. If unavailable, use the last merged documentation PR as the comparison
point and perform a full review when in doubt.
