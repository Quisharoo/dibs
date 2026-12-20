#!/usr/bin/env bash
# Run from the main Dolt database with a private absolute staging directory.
set -euo pipefail
export DOLT_ROOT_PATH="$HOME/.local/state/beads-hub/dolt-config"
stage=${1:?missing staging directory}
"$HOME/services/beads-hub/bin/dolt" backup sync-url "file://$stage/snapshot"
if [[ -d ../beads_household ]]; then
  (cd ../beads_household && "$HOME/services/beads-hub/bin/dolt" backup sync-url "file://$stage/household")
fi
for database in ../beads_space_*; do
  [[ -d $database ]] || continue
  (cd "$database" && "$HOME/services/beads-hub/bin/dolt" backup sync-url "file://$stage/${database##*/}")
done
