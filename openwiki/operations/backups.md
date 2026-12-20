---
type: operations
title: What a local backup contains
description: Trace snapshot selection and publication.
tags: [backup, dolt, recovery]
verified:
  - by: openwiki/0.10.1
    at: 2026-12-20T10:15:26.875Z
sources:
  - id: openwiki-source-305a6cd0ab8fbb5c37c4bba3
    resource: repo://hub/backup.sh
  - id: openwiki-source-7dfa631e15bed1bdc21b3925
    resource: repo://hub/snapshot.sh
generated: { by: "codex", at: "2026-12-20T10:15:26.875Z" }
---

# What a local backup contains

For a lost machine or a compromised key, start with the [recovery guide](../../docs/recovery.md). For a missing task space, check what the backup job actually captured.

## Which databases are included?

The snapshot script starts in the main Dolt database. It writes that database under `snapshot/`, adds `household/` if the sibling household database exists and copies each sibling `beads_space_*` directory under its own name. Check the directory for the affected space before choosing a restore point.

## When does a backup become visible?

The local job builds the snapshot in a hidden staging directory. A failed snapshot exits through cleanup. Only after the snapshot succeeds does the job rename it to a UTC timestamp and run pruning. If pruning fails, check for the timestamped directory before assuming the snapshot failed too.

[Other Dibs workflows](../quickstart.md)
