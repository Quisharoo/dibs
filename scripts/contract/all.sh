#!/usr/bin/env bash
# Usage: bash scripts/contract/all.sh <directory populated by fetch.sh>
# Each suite has its own workspace, Dolt and ports. Only the binaries are shared.
set -euo pipefail
here=$(dirname "$0")
bin=${1:?pass the directory populated by fetch.sh}
suite() {
  local name=$1 start=$SECONDS status=0
  shift
  "$@" "$bin/core/bd" "$bin/bd" "$bin/dolt" || status=$?
  echo "$name finished in $((SECONDS - start))s (exit $status)"
  return "$status"
}

suite gateway "$here/run.sh" & gateway=$!
suite restart "$here/dev-restart.sh" & restart=$!
suite docs node "$here/docs.js" & docs=$!

# A bare wait loses failures. Collect every verdict, even after the first red.
failed=0
for pid in "$gateway" "$restart" "$docs"; do
  wait "$pid" || failed=1
done
exit "$failed"
