#!/usr/bin/env bash
# Usage: bash hub/local.sh STATE CORE_BD CLIENT_BD DOLT
# The contract harness and scripts/dev.sh source the same startup functions.
#
# Startup prints each step and keeps the current one in STATE/startup. Tool
# output from setup steps (Git, Dolt and Beads first-run notes) goes to
# STATE/startup.log and is shown only when a step fails. DIBS_START_TIMEOUT
# (seconds, default 240) bounds each service port wait separately,
# naming the step and its log.
set -euo pipefail
umask 077
# Physical path: Node resolves symlinks (macOS /tmp is one) before local-client.js
# compares its own path with the one it was started as.
hub=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
dolt_port=28130 core_port=28131 gateway_port=28132
pids=()
stage='not started'

# Shown by the placeholder client and the Compose health check.
set_status() {
  printf '%s\n' "$1" > "$work/startup" 2>/dev/null || true
}

step() {
  stage=$1
  printf 'Local hub: %s\n' "$1"
  set_status "$1"
}

# fail_step LOG [DETAIL]: name the failing step, show the log's tail, return 1.
fail_step() {
  local log=$1
  printf 'Local hub: failed while %s.%s\n' "$stage" "${2:+ $2}" >&2
  if [[ -s $log ]]; then
    # A tool that fails often prints its usage after the reason, so lead with
    # the reason when the log has one.
    if grep -q '^Error' "$log"; then
      printf 'Errors in %s:\n' "$log" >&2
      grep '^Error' "$log" | head -n 10 | sed 's/^/  /' >&2
    else
      printf 'Last lines of %s:\n' "$log" >&2
      tail -n 20 "$log" | sed 's/^/  /' >&2
    fi
  fi
  printf 'Logs: %s (services: %s/*.log)\n' "$log" "$work" >&2
  set_status "failed while $stage; see $log"
  return 1
}

# Run a setup command with its output in startup.log, shown only on failure.
quiet() {
  "$@" >> "$work/startup.log" 2>&1 || fail_step "$work/startup.log"
}

# bd serve starts a detached (setsid), never-idle db-proxy-child per workspace
# and deliberately leaves it running when serve exits. Stop the ones whose
# proxy.pid is inside this state directory and whose command line names that
# root, so another instance's proxy is never touched. TERM, then KILL after 5s.
stop_proxies() {
  local file root pid
  [[ -n ${work:-} && -d $work ]] || return 0
  while IFS= read -r -d '' file; do
    root=${file%/*}
    pid=$(jq -er '.pid | numbers' "$file" 2>/dev/null) || continue
    ps -o args= -p "$pid" 2>/dev/null | grep -qF -- "db-proxy-child --root $root " || continue
    kill "$pid" 2>/dev/null || continue
    for _ in {1..20}; do kill -0 "$pid" 2>/dev/null || continue 2; sleep 0.25; done
    kill -KILL "$pid" 2>/dev/null || true
  done < <(find "$work" -maxdepth 4 -name proxy.pid -print0 2>/dev/null)
}

stop_local() {
  local pid
  # The + form: Bash before 4.4 (macOS ships 3.2) treats an empty array as unset.
  for pid in ${pids[@]+"${pids[@]}"}; do kill "$pid" 2>/dev/null || true; done
  for pid in ${pids[@]+"${pids[@]}"}; do wait "$pid" 2>/dev/null || true; done
  pids=()
  stop_proxies
  [[ -z ${work:-} || ! -f $work/startup ]] || set_status stopped
}

# wait_port NAME PORT LOG, right after starting NAME in the background.
wait_port() {
  local pid=$! name=$1 port=$2 log=$3
  pids+=("$pid")
  local deadline=$((SECONDS + ${DIBS_START_TIMEOUT:-240}))
  while ((SECONDS < deadline)); do
    kill -0 "$pid" 2>/dev/null || { fail_step "$log" "$name exited."; return 1; }
    if (echo > "/dev/tcp/127.0.0.1/$port") 2>/dev/null; then return 0; fi
    sleep 0.5
  done
  fail_step "$log" "$name did not open port $port within DIBS_START_TIMEOUT=${DIBS_START_TIMEOUT:-240}s."
}

# The configured client exists before the core and gateway are listening.
# Keep the same startup response through the authenticated probe.
client_header() {
  printf '#!/usr/bin/env bash\nset -eu\nstatus=$(cat %q 2>/dev/null || echo "not started")\n' "$work/startup"
  cat <<'STUB'
if [[ $status != ready && ${DIBS_LOCAL_PROBE:-} != 1 ]]; then
  echo "The local hub is not ready yet ($status). Wait for the launcher to print the client command, then retry." >&2
  exit 75
fi
STUB
}

# Until the real client exists, bdh says the hub is still starting instead of
# "No such file or directory".
placeholder_client() {
  # Keep the original client path for existing callers and Compose.
  local alias_path=$work/client/dibs
  if [[ ! -e $alias_path && ! -L $alias_path ]]; then
    ln -s bdh "$alias_path" || return 1
  elif [[ ! -L $alias_path || $(readlink "$alias_path") != bdh ]]; then
    echo "Unexpected client path: $alias_path" >&2
    return 1
  fi
  [[ ! -e $work/client/bdh ]] || return 0
  local tmp
  tmp=$(mktemp "$work/client/.bdh.XXXXXXXX")
  { client_header; echo 'exit 75'; } > "$tmp"
  chmod 700 "$tmp"
  mv "$tmp" "$work/client/bdh"
}

configure_client() {
  project=$(jq -er '.project_id | strings | select(length > 0)' "$work/workspace/.beads/metadata.json")
  node --disable-warning=ExperimentalWarning "$hub/local-client.js" "$work" "$name" "$project" "http://127.0.0.1:$gateway_port"
  (
    cd "$work/client"
    stage=$(mktemp .bdh.XXXXXXXX)
    {
      client_header
      printf 'export DIBS_LOCAL_LAUNCHER=%s\n' "$$"
      printf 'export BEADS_DIR=%q BEADS_HUB_MACHINE=%q BEADS_HUB_PROJECT=%q\n' "$work/client/.beads" "$name" "$project"
      printf 'export BEADS_HUB_URL=http://127.0.0.1:%s BEADS_HUB_TOKEN_FILE=%q\n' "$gateway_port" "$work/client/token"
      cat <<'WRAPPER'
unset BEADS_HTTP_TOKEN
export BD_BACKUP_ENABLED=0 BD_NO_HOOKS=1 BEADS_HUB_SESSION_TOKEN=1
# Upstream bd usage metrics stay off for this local hub unless set explicitly.
export BD_DISABLE_METRICS=${BD_DISABLE_METRICS:-1}
export BEADS_HTTP_TOKEN_COMMAND="${BEADS_HUB_URL#http://}"'=cat "$BEADS_HUB_TOKEN_FILE" && printf %s "$BEADS_HUB_LEASE"'
WRAPPER
      printf 'exec python3 %q %q "$@"\n' "$hub/../scripts/beads-attribution.py" "$client_bin"
    } > "$stage"
    chmod 700 "$stage"
    mv "$stage" bdh
  )
}

# A subshell, and && throughout: quiet runs it where errexit does not apply.
# bd supports explicit noninteractive defaults. Never forward a tty to a step
# whose output goes to startup.log, even if a future version adds a prompt.
init_workspace() (
  cd "$work/workspace" &&
    git init -q --template= &&
    "${root[@]}" with-password "$client_bin" init --server --external --server-port "$dolt_port" \
      --non-interactive --skip-hooks --skip-agents --prefix "$name" --database "beads_$name"
) </dev/null

start_local() {
  printf 'Local hub: starting in %s. The first start can take a few minutes on a slow or\n' "$work"
  printf "emulated machine. Wait for the client command before continuing.\n"
  local port
  for port in "$dolt_port" "$core_port" "$gateway_port"; do
    if (echo > "/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
      echo "Loopback port $port already occupied" >&2
      return 1
    fi
  done
  unset BEADS_DIR BEADS_DB BEADS_DOLT_PASSWORD BEADS_HTTP_TOKEN BEADS_HTTP_TOKEN_COMMAND XDG_CONFIG_HOME
  # Upstream bd sends anonymous usage metrics by default; keep them off here.
  export BD_DISABLE_METRICS=${BD_DISABLE_METRICS:-1}
  export HOME=$work/home DOLT_ROOT_PATH=$work/home/.local/state/beads-hub/dolt-config
  mkdir -p "$work/dolt" "$work/workspace" "$work/config" "$DOLT_ROOT_PATH" "$work/client/.beads"
  : > "$work/startup.log"
  placeholder_client

  step 'starting Dolt'
  quiet "$dolt_bin" config --global --add user.name 'Beads Hub Operator'
  quiet "$dolt_bin" config --global --add user.email 'beads-hub@localhost'
  quiet "$dolt_bin" config --global --add versioncheck.disabled true
  quiet "$dolt_bin" config --global --add metrics.disabled true
  (cd "$work/dolt" && exec "$dolt_bin" sql-server -H 127.0.0.1 -P "$dolt_port") > "$work/dolt.log" 2>&1 &
  wait_port Dolt "$dolt_port" "$work/dolt.log"

  step 'setting the Dolt root credential'
  local root=(bash "$hub/dolt-root.sh" --local "$dolt_bin" "$dolt_port")
  quiet "${root[@]}" ensure
  if [[ ! -f $work/workspace/.beads/metadata.json ]]; then
    [[ ! -e $work/client/.beads/http_target.json ]] || { echo 'Restore missing project metadata' >&2; return 1; }
    step 'creating the workspace (first start only)'
    quiet init_workspace
  fi
  step 'writing the client'
  configure_client

  step 'starting the core'
  (cd "$work/workspace" && exec "$core_bin" serve --addr "127.0.0.1:$core_port" \
    --auth-token-file "$work/config/core-tokens") > "$work/core.log" 2>&1 &
  wait_port core "$core_port" "$work/core.log"

  step 'starting the gateway'
  node --disable-warning=ExperimentalWarning "$hub/local-gateway.js" "$work/config" "$project" "$gateway_port" \
    "http://127.0.0.1:$core_port" > "$work/gateway.log" 2>&1 &
  wait_port gateway "$gateway_port" "$work/gateway.log"

  step 'checking an authenticated ready query'
  DIBS_LOCAL_PROBE=1 quiet "$work/client/bdh" ready --limit 1
  set_status ready
}

prepare_local() {
  # Beads refuses a workspace under root ("BEADS_DIR points to unsafe
  # location") and the core then dies with only its usage text.
  if [[ $(id -u) == 0 ]]; then
    echo 'Run the local hub as a regular user, not root. Beads refuses a root-owned workspace.' >&2
    echo 'For example: useradd -m dibs && su - dibs, then clone and run the launcher there.' >&2
    exit 1
  fi
  work=$(python3 -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "$1")
  # Beads also refuses a workspace under a temporary directory, but only once
  # Dolt and the workspace are up, so check before starting anything.
  # DIBS_LOCAL_TMP_OK=1 is for the launcher's own tests, which use fake tools.
  case $work/ in
    /tmp/* | /var/tmp/* | /private/tmp/* | /private/var/tmp/*)
      if [[ ${DIBS_LOCAL_TMP_OK:-} != 1 ]]; then
        echo "State directory $work is under a temporary directory, and Beads refuses a workspace there." >&2
        echo 'Choose a private state directory outside temporary directories and set DIBS_STATE to its absolute path.' >&2
        exit 1
      fi
      ;;
  esac
  mkdir -p "$work"
  work=$(cd "$work" && pwd -P)
  [[ -O $work && $(stat -c %a "$work" 2>/dev/null || stat -f %Lp "$work") == 700 ]] ||
    { echo 'Use a dedicated private (0700) state directory' >&2; exit 1; }
  core_bin=$(realpath "$2")
  client_bin=$(realpath "$3")
  dolt_bin=$(realpath "$4")
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  [[ $# == 4 ]] || { echo 'Usage: bash hub/local.sh STATE CORE_BD CLIENT_BD DOLT' >&2; exit 2; }
  prepare_local "$@"
  name=hub
  trap stop_local EXIT
  trap 'exit 1' INT TERM
  start_local
  printf 'Local hub ready. In another terminal run: %q ready\n' "$work/client/dibs"
  # Poll rather than wait -n, which macOS's Bash 3.2 lacks.
  while true; do
    for pid in "${pids[@]}"; do kill -0 "$pid" 2>/dev/null || break 2; done
    sleep 0.5
  done
  echo "Local hub: a service exited. Logs: $work/*.log" >&2
  exit 1
fi
