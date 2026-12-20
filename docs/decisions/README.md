# Decision Records

Why the hand-off loop works the way it does: hand work to agents, hear only
decisions. The code and tests say what it does; these say why, what was
rejected, and when to change course.

- Add a record only when a decision has been re-argued, not for every choice.
- A PR that changes a recorded decision updates its record in the same PR:
  rewrite Decision, add a History line, keep the old reasoning there.
- Changing a Decision needs the owner's say-so, recorded on the bead.

| Record                                                                                     | Status                       |
| ------------------------------------------------------------------------------------------ | ---------------------------- |
| [0001 Owner PRs merge and deploy themselves](0001-unattended-landing.md)                   | Accepted 2026-12-14          |
| [0002 Decisions reach the owner only through the inbox](0002-decision-inbox.md)            | Accepted 2026-12-14          |
| [0003 No budgets, no dashboards](0003-capacity-and-visibility.md)                          | Accepted 2026-12-14, amended |
| [0004 Claims follow activity, for any agent](0004-claims-follow-activity.md)               | Accepted 2026-12-14          |
| [0005 One repo owns the loop](0005-one-repo-owns-the-loop.md)                              | Accepted, done 2026-12-16    |
| [0007 A front door without Tailscale](0007-front-door-without-tailscale.md)                | Accepted 2026-12-18          |
| [0008 Dibs naming and compatibility](0008-dibs.md)                                         | Accepted, shipped 2026-12-19 |
| [0009 Facts live where agents meet them; docs keep bootstrap](0009-docs-bootstrap-only.md) | Accepted 2026-12-20          |
