#!/usr/bin/env bash
set -euo pipefail

# Settings come from deploy.env through the service's EnvironmentFile. They are
# the same optional BEADS_SYNC_* safeguards that deploy.sh honors.
utc=$(date -u +%H%M)
for window in ${BEADS_SYNC_WINDOWS_UTC:-}; do
  if [[ ! $window =~ ^([0-2][0-9][0-5][0-9])-([0-2][0-9][0-5][0-9])$ ]]; then
    echo 'Expected BEADS_SYNC_WINDOWS_UTC as space-separated HHMM-HHMM ranges.' >&2
    exit 2
  fi
  # Keep routine maintenance out of the same quiet windows as release activation.
  if (( 10#$utc >= 10#${BASH_REMATCH[1]} && 10#$utc < 10#${BASH_REMATCH[2]} )); then
    exit 0
  fi
done
root="$HOME/services/beads-hub"
exec 9<"$root/deploy.lock"
flock -sn -E 75 9 || { status=$?; [[ $status == 75 ]] && exit 0; exit "$status"; }
if [[ -n ${BEADS_SYNC_LOCK:-} && -e $BEADS_SYNC_LOCK ]]; then
  exec 8<"$BEADS_SYNC_LOCK"
  flock -sn -E 75 8 || { status=$?; [[ $status == 75 ]] && exit 0; exit "$status"; }
fi
if [[ -n ${BEADS_SYNC_UNIT:-} ]] && systemctl --user is-active --quiet "$BEADS_SYNC_UNIT"; then
  exit 0
fi
# The hub's native claim TTL is five minutes.
"$root/bin/bd" reclaim --older-than 10m
# Then claims a session left on an open task with no lease (release-stale.js).
exec "$root/current/node" "$root/current/hub/release-stale.js"
