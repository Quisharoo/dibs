# 0009 Facts live where agents meet them; docs keep bootstrap

Dibs docs exist to make agents better at using Dibs. An agent using Dibs reads
what the tool shows it: MCP tool descriptions and server instructions,
`dibs --help`, `dibs prime`, `dibs conventions` and error messages. Those ship
in the same commit as the behaviour. A docs page reaches only an agent that goes
looking, and nothing keeps it current.

## Decision

- Put each fact where an agent meets it: a tool or field description, `--help`,
  the served conventions, or the error that a wrong step produces. An error says
  what is wrong and how to fix it, so the page is not needed.
- Docs keep only bootstrap, the steps before the tool is reachable (connecting a
  machine or a chat connector), as doc-tested commands, and reference generated
  from code (`scripts/docs-gen.js`). Explanations of why live here, in decision
  records.
- Migrate a section when a change touches it, not as a cleanup project. Move the
  fact into the tool surface in that PR.
- Deleting a docs section or a feature needs the owner's say-so, unless it is
  genuinely pointless: a verbatim duplicate or a leftover nothing uses.

First instance: `hub/handoff-wake.js` reports a bad `handoff-wake.json` with
each problem and every field's description, from the same schema that generates
its docs table.

## Rejected

- Generating or checking all prose: about 80% of the docs is explanation with no
  source in code to check against.
- A "docs updated?" check on every PR: judged every time, mostly noise.

## Revisit if

A human operator, not an agent, starts relying on the pages, or agents
repeatedly fail on something only a page explains.

## History

- 2026-12-20: accepted (hub-2elmv).
- 2026-12-20: deletions need the owner's say-so unless genuinely pointless
  (owner, hub-2elmv).
