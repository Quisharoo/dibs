#!/usr/bin/env bash
set -euo pipefail
base="$HOME/.local/share/beads-hub/backups"
install -d -m 700 "$base"
stage=$(mktemp -d "$base/.pending.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
bash "$(dirname -- "${BASH_SOURCE[0]}")/snapshot.sh" "$stage"
mv -T "$stage" "$base/$(date -u +%Y%m%dT%H%M%SZ)"
bash "$(dirname -- "${BASH_SOURCE[0]}")/prune-backups.sh" "$base"
