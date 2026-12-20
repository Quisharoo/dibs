---
type: workflow
title: How an invite becomes an install
description: Trace the join guide and private CA path.
tags: [enrollment, tls, installer]
verified:
  - by: openwiki/0.10.1
    at: 2026-12-20T10:15:26.875Z
sources:
  - id: openwiki-source-c8392889b59424dd55f297a9
    resource: repo://hub/enroll.js
  - id: openwiki-source-d022a4283cd1bdb506528f29
    resource: repo://hub/enroll.spec.js
generated: { by: "codex", at: "2026-12-20T10:15:26.875Z" }
---

# How an invite becomes an install

Have an invite? Start with the [prompts and undo steps](../../docs/quickstart.md). If the invite opens the wrong install instructions, check how the hub renders the guide.

## Where the commands come from

The hub serves Markdown at `/join`. It reads the [client guide](../../docs/client.md) and substitutes the configured host for the example host. The installer itself comes from a separate request to `/install`.

## Why both install blocks matter

On a hub configured with `private_ca`, the renderer puts the private certificate instructions in the public install block's place and replaces both example hostnames. If it cannot find either required block, rendering fails. A change to a code fence can therefore break joining.

After editing the guide, run `node --test hub/enroll.spec.js` from the repository root with dependencies installed. Check both certificate paths before publishing.

[Other Dibs workflows](../quickstart.md)
