# 0005 One repo owns the loop

Status: Accepted 2026-12-14; done 2026-12-16 (hub-segw.21)

## Decision

- The hand-off loop (dispatch, ops-sync, auto-merge arming, deploy) moves from
  onemore into beads-hub and runs from beads-hub's `main`. onemore keeps only
  the app-specific config those read.
- A generated copy belongs next to its owner. Where one must live elsewhere, the
  stale-copy check repairs it rather than blocking.

## Why

- On 2026-12-14 every hand-fix to the machinery was at a seam between repos or
  hosts: hel's deploy stalled twice because onemore had to hold an exact copy of
  a hub hook and the copy could only be updated by a deploy; a stuck-PR bead
  used labels the dispatcher never read; two PRs stacked across a squash merge
  conflicted.

## Revisit if

- A second consumer repo needs app-specific dispatch behaviour the config can't
  express.
- Hand-fixes to the machinery don't trend to near zero within two weeks of the
  move: cut parts instead.
