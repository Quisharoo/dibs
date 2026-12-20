---
type: guide
title: Find your way around Dibs
description: Choose a setup and locate the guide for each task.
tags: [setup, agents, hub]
verified:
  - by: openwiki/0.10.1
    at: 2026-12-20T10:15:26.875Z
sources:
  - id: openwiki-source-8a5af076812380f1c87cd938
    resource: repo://docs/core-setup.md
  - id: openwiki-source-23775c3de52f3ab95a13cb8b
    resource: repo://README.md
generated: { by: "codex", at: "2026-12-20T10:15:26.875Z" }
---

# Find your way around Dibs

## Start with what you have

- **One machine and no invite.** [Try Dibs locally](../docs/core-setup.md#try-it-on-one-machine). The trial supports a single client and has no owner page or invites.
- **An invite from a hub owner.** Give your agent the [quickstart prompts](../docs/quickstart.md). For certificate or installer problems, see [how the join page works](workflows/enrollment.md).
- **A chat app with custom connectors.** [Connect the app](../docs/chat.md) using the address from the hub owner.
- **A server for several agents.** [Set up a hub](../docs/core-setup.md) and use the owner page to invite each agent.

## Run a hub

Use the [runbook](../docs/beads-hub.md) for day-to-day operations. If a worker disappeared, check [how to release its claim](workflows/claims.md). Before restoring data, check [which spaces were backed up](operations/backups.md) and follow the [recovery procedure](../docs/recovery.md).

## Change Dibs

Read the [decision records](../docs/decisions/README.md) before changing behaviour. Follow work from [dispatch](../docs/dispatch.md) to [release](../docs/releasing.md).
