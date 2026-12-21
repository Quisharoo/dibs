# 0003 No budgets, no dashboards

Status: Accepted 2026-12-14 (owner, hub-segw.4, .18, .19). Amended 2026-12-19:
parallel workers and the `/admin` work page, see History.

## Decision

- ops-dispatch runs on one provider with no cost budgets and no provider
  fallback. `max_workers` (default 1) may run workers in parallel, never two in
  the same repository ([dispatch](../dispatch.md)).
- No board UI or session manager. Progress is `dibs list --status in_progress`,
  `dibs status`, or asking the hub's MCP from the Claude app. The one page is
  `/admin` (0004): what needs the owner's answer and which claims are held.
  Interactive sessions are closed by whoever opened them.

## Why

- Measured 2026-12-14: queue usually empty, 0 usage-limit hits in 74 runs; the
  subscriptions are flat-rate. Budgets teach agents to skip verification
  (manifesto principle 8).
- Every visibility tool proposed (a Rex session reaper, an admin in-progress
  page, a third-party beads UI) served curiosity, not a need, and each was
  either already native (`bdh`, Rex's Activity view) or a second owner of state
  the hub or Rex owns.
- The real cost of idle sessions was claims they held, fixed at the hub (0004).

## Revisit if

- Queue wait matters: a P1/P2 bead waits over an hour while someone needs its
  result. Then add a second worker before anything else.
- A provider's limit stops a run more than once a week: add fallback.
- The owner checks progress daily: something should reach the inbox instead.

## History

- 2026-12-14: queue wait passed an hour when ~20 README beads were queued
  overnight; nobody was waiting, so no change. Dispatch order changed from
  oldest-first to priority-then-oldest (onemore#3236) so P2 fixes don't sit
  behind P3 work.
- 2026-12-19 (hub-bsxrn, beads-hub#245) Dispatch gained `max_workers`, acting on
  the "add a second worker" revisit trigger; default stays one. The `/admin`
  claimed-work page came from 0004. Recorded here 2026-12-20 (hub-4nchz).
- 2026-12-20 (hub-78iqx, hub-2delv) The owner repeatedly checked progress and
  missed roughly 40 dispatch merges in two days. The owner chose one evening
  Telegram digest covering merged, still open, stuck and reworked PRs.
- 2026-12-21 (hub-42bo5) Removed that digest. It was never delivered, and the
  owner wants to pull progress rather than receive it: `dibs moved` replaces it.
