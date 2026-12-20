#!/usr/bin/env bash
# npm run dev: a local hub on loopback (Dolt, core and the CLI gateway), with
# its data under .dev/ so it survives restarts and never touches the contract
# tests' throwaway stacks. Ctrl-C stops every server, including the database
# proxy the core leaves behind (hub/local.sh stop_local), and frees the ports.
#
# Binaries: BEADS_DEV_CLIENT (default bd-hub, as the installer puts it in
# ~/.local/bin), BEADS_DEV_CORE (default the client) and BEADS_DEV_DOLT
# (default dolt), all Beads 1.4.0 and Dolt 2.7.5 or compatible.
# BEADS_DEV_DIR moves the data; BEADS_DEV_PORT (default 28140) picks the Dolt
# port, with core and gateway on the next two.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
work=${BEADS_DEV_DIR:-$repo/.dev}
source "$repo/hub/local.sh"
base=${BEADS_DEV_PORT:-28140}
dolt_port=$base core_port=$((base + 1)) gateway_port=$((base + 2))

find_bin() {
  local name=$1
  command -v "$name" 2>/dev/null || { [[ -x $HOME/.local/bin/$name ]] && echo "$HOME/.local/bin/$name"; } || true
}
client_bin=${BEADS_DEV_CLIENT:-$(find_bin bd-hub)}
core_bin=${BEADS_DEV_CORE:-$client_bin}
dolt_bin=${BEADS_DEV_DOLT:-$(find_bin dolt)}
for need in node git jq openssl python3; do
  command -v "$need" >/dev/null || { echo "npm run dev needs $need on PATH" >&2; exit 1; }
done
[[ -n $client_bin && -x $client_bin ]] || {
  echo 'No Beads client: install it with scripts/install.sh, or set BEADS_DEV_CLIENT to a bd 1.4.0 binary.' >&2
  exit 1
}
[[ -n $dolt_bin && -x $dolt_bin ]] || {
  echo 'No Dolt: install Dolt 2.7.5 (https://github.com/dolthub/dolt/releases), or set BEADS_DEV_DOLT.' >&2
  exit 1
}

prepare_local "$work" "$core_bin" "$client_bin" "$dolt_bin"
name=ct
mkdir -p "$work/config"
if [[ ! -f $work/config/policy.json ]]; then
  printf '{"require_acceptance": true, "projects": ["repo:*", "personal"]}\n' > "$work/config/policy.json"
fi
stopping=
shutdown() {
  [[ -n $stopping ]] && return
  stopping=1
  echo 'dev: stopping' >&2
  stop_local
}
trap shutdown EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
echo "dev: starting in $work. Use the client once dev reports the hub ready below."
start_local

# Keep one default session across invocations of the dev client.
cat > "$work/bdh" <<'WRAPPER'
#!/usr/bin/env bash
export BEADS_CALLER_SESSION=${BEADS_CALLER_SESSION:-dev}
exec "$(dirname "$0")/client/bdh" "$@"
WRAPPER
chmod 700 "$work/bdh"

cat <<EOF
dev: hub ready on loopback (data in $work)
  dolt    127.0.0.1:$dolt_port
  core    127.0.0.1:$core_port
  gateway http://127.0.0.1:$gateway_port
  client  $work/bdh ready
Ctrl-C stops every server. Logs: $work/*.log
EOF
# Exit when any server dies, so a crash never leaves a half-running hub.
while true; do
  for pid in "${pids[@]}"; do
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "dev: a server (pid $pid) exited; see $work/*.log" >&2
      exit 1
    fi
  done
  sleep 1
done
