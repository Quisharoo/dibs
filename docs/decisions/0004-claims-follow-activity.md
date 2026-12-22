# 0004 Claims follow activity, for any agent

Status: Accepted 2026-12-14 (hub-jsx3.14, hub-segw.13, hub-segw.25,
beads-hub#59, #79); CPU budget and worker upgrade 2026-12-15 (hub-eaas7);
per-bead activity and coordinator release 2026-12-19 (hub-ieeym, hub-w85gv);
owner release from /admin 2026-12-19 (hub-ieeym); claims only while in progress,
coordinator release removed 2026-12-22 (hub-5ocz8)

## Decision

- A claim exists only while its task is in progress. `hub/release-stale.js`
  clears the holder from any other unclosed task, whoever holds it and however
  it was written. Tasks are not assigned to a machine or person; use a label.
- The heartbeat worker stops when the holder exits or its process tree uses less
  than `BEADS_HUB_IDLE_CPU_SECONDS` of CPU (default 5) over
  `BEADS_HUB_IDLE_SECONDS` (default two hours). The lease then expires and
  `bdh reclaim` returns the bead to the queue.
- Every executable follows the same rule. At renewal and at the idle deadline
  the worker sums CPU used by PID and start time, excluding itself and its
  descendants. A child that started since the last sample counts its CPU; a
  child appearing or disappearing is not activity by itself (hub-k039v). Work
  between samples can go unseen, and other sessions sharing a server process can
  keep a claim alive.
- The worker also stops when no `bdh` command from the claiming session has
  named the bead for `BEADS_HUB_ISSUE_IDLE_SECONDS` (default 12 hours). Each
  such command stamps the claim's local lock file. This follows bd's own model,
  where a holder heartbeats the issue it is working on.
- A running worker re-executes when its installed script changes, so new rules
  reach existing claims. Both idle windows restart.
- An agent can release its own claim with `bdh unclaim`. The owner releases any
  claim from `/admin` → Claimed work, from a phone or any browser. The release
  names the holder it expects, so a claim that moved is left alone, and never
  uses core's `force`. This is an action the owner starts, not a question to the
  owner, so it is not a decision for the inbox (0002).
  [How it is fenced](../beads-hub.md#release-an-abandoned-claim).

## Why

- Idle planning sessions held claims for hours, so queued beads (hub-segw.11
  among them) looked queued but never moved, and a stuck PR conflicted a third
  time.
- Per-agent rules (Codex thread activity) left every other agent holding claims
  forever.
- Any CPU change was too sensitive (hub-eaas7). On 2026-12-15, idle Claude Code
  trees used about 0.01 CPU seconds a minute and kept 4 claims, 3 of them P1,
  for 17 hours. A working session used about 1.5 a minute. Workers started
  before hub-segw.25 also kept the old rule until their holder exited.
- Counting child churn as activity kept idle desktop Claude sessions alive
  (hub-k039v). On 2026-12-17 one used 0.01 CPU seconds a minute for 4.5 hours
  but started short-lived git children, and its 31-hour-old worker still renewed
  hub-b8rpq.

- A session that moves on to other work keeps using CPU, so the CPU rule kept
  its old claims. On 2026-12-19 hub-aki had been held for four days by a Codex
  thread running unrelated automation, after its PR merged. Every route to
  release it was refused (hub-dh5zn), so the owner's reassignment could not take
  effect.
- Holders outlived their work on open and blocked tasks. On 2026-12-22, 12 tasks
  were held with nobody working on them, and an answered owner decision could
  not return hub-lap0 to the queue: it was held by the bare name `pro`, which
  the cleanup kept as a deliberate assignment.
- Coordinator release (a grant for `bdh unclaim --force`) existed for those
  leftovers. No machine held the grant when it was removed.
- Warnings about PRs naming unclaimed work opened 33 tasks about process.

## Revisit if

- A live agent loses its claim mid-work more than once a week (idle threshold
  too short), or a dead session holds one over 2 hours.
- A working agent loses a claim because it went `BEADS_HUB_ISSUE_IDLE_SECONDS`
  without naming its bead (the per-bead window is too short), or the owner
  force-releases more than about one claim a week (claims still lapse too
  slowly).
