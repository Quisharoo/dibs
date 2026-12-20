---
type: workflow
title: Releasing an abandoned claim
description: Explain the stale release guard.
tags: [claims, concurrency, owner]
verified:
  - by: openwiki/0.10.1
    at: 2026-12-20T10:15:26.875Z
sources:
  - id: openwiki-source-703d3675e3fdba509a3b8231
    resource: repo://hub/claims.js
  - id: openwiki-source-8aa9bf418bb32c4121d33f32
    resource: repo://hub/claims.spec.js
generated: { by: "codex", at: "2026-12-20T10:15:26.875Z" }
---

# Releasing an abandoned claim

If the owner page says a claim moved, refresh the page and check who holds the task now. Even the same agent may have picked it up again.

## Why a release can fail

Imagine opening the owner page, leaving it open while an agent updates the task, then trying to release it. Dibs reads the current task before writing. A different holder, changed update timestamp or task outside the open and in-progress states stops the release.

A second race is possible between that read and the write. Dibs sends the revision it just read and the expected holder with the patch. A conflict returns `moved`. A successful patch clears the assignee, reopens the task and records the reason in its notes.

See [the lease decision](../../docs/decisions/0004-claims-follow-activity.md) for the reasoning and [the task map](../quickstart.md) for setup.
