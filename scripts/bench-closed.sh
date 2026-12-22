#!/usr/bin/env bash
# bash scripts/bench-closed.sh  — disposable loopback hub, no live hub reads.
source "$(dirname "$0")/../hub/local.sh"
client=${BEADS_DEV_CLIENT:-$(command -v bd-hub)}
prepare_local "$(mktemp -d "$HOME/dibs-bench.XXXXXXXX")" "${BEADS_DEV_CORE:-$client}" "$client" "${BEADS_DEV_DOLT:-$(command -v dolt)}"
name=hub
trap 'stop_local; rm -rf "$work"' EXIT
start_local

# Interleave old and recent history in creation order. Keep the fixture cost
# independent of the number of HTTP writes by seeding only the disposable DB.
python3 - <<'PY' | bash "$hub/dolt-root.sh" --local "$dolt_bin" "$dolt_port" sql
print("USE beads_hub;")
print("INSERT INTO issues (id,title,description,design,acceptance_criteria,notes,status,created_at,closed_at) VALUES")
print(",\n".join(
    f"('hub-{i}', 'Task {i}', REPEAT('x', 500), '', '', '', 'closed', "
    f"UTC_TIMESTAMP() - INTERVAL {20000+i} MINUTE, UTC_TIMESTAMP() - INTERVAL {i if i%6==0 else i+5000} MINUTE)"
    for i in range(1200))+";")
PY
node "$hub/../scripts/bench-closed.js" "$work" "$project" "$core_port" "$gateway_port"
