#!/usr/bin/env bash
# Contract test for npm run dev: start, create a task, stop, check the ports
# are free, start again and find the task still there.
#
# Usage: dev-restart.sh <core bd> <client bd> <dolt>
# Linux or macOS. Needs free loopback ports 28150-28152.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
export BEADS_DEV_CORE=$1 BEADS_DEV_CLIENT=$2 BEADS_DEV_DOLT=$3 BEADS_DEV_PORT=28150
# Core refuses workspaces under macOS /private/var/folders.
export BEADS_DEV_DIR
BEADS_DEV_DIR=$(mktemp -d "$HOME/beads-dev-contract.XXXXXXXX")
dev=
# Another instance's database proxy, which shutdown must leave alone.
other=$(mktemp -d "$HOME/beads-dev-other.XXXXXXXX")
node -e 'setInterval(() => {}, 1000)' db-proxy-child --root "$other/.beads/dolt" --port 0 &
decoy=$!
port_free() {
  ! (echo > "/dev/tcp/127.0.0.1/$1") 2>/dev/null
}
cleanup() {
  local status=$?
  [[ -n $dev ]] && kill "$dev" 2>/dev/null && wait "$dev" 2>/dev/null
  kill "$decoy" 2>/dev/null || true
  rm -rf -- "$other"
  pkill -f -- "$BEADS_DEV_DIR/" 2>/dev/null || true
  for _ in 1 2 3 4 5; do rm -rf -- "$BEADS_DEV_DIR" 2>/dev/null && break; sleep 1; done
  exit "$status"
}
trap cleanup EXIT
fail() {
  echo "FAIL $1" >&2
  tail -n 15 "$BEADS_DEV_DIR"/*.log >&2 || true
  exit 1
}
start() {
  bash "$here/../dev.sh" > "$BEADS_DEV_DIR/dev.out" 2>&1 &
  dev=$!
  for _ in {1..120}; do
    grep -q 'dev: hub ready' "$BEADS_DEV_DIR/dev.out" 2>/dev/null && return 0
    kill -0 "$dev" 2>/dev/null || { cat "$BEADS_DEV_DIR/dev.out" >&2; fail "$1: dev exited"; }
    sleep 0.5
  done
  fail "$1: dev never became ready"
}
stop() {
  kill -TERM "$dev"
  wait "$dev" || true
  dev=
  local port
  for port in 28150 28151 28152; do
    for _ in {1..20}; do port_free "$port" && continue 2; sleep 0.5; done
    fail "$1: port $port still open after shutdown"
  done
  # Nothing of this instance outlives shutdown, including the core's detached
  # db-proxy-child (hub-0fyi.23), within stop_local's 5s TERM-to-KILL bound.
  for _ in {1..20}; do pgrep -f -- "$BEADS_DEV_DIR/" > /dev/null || break; sleep 0.5; done
  if pgrep -fl -- "$BEADS_DEV_DIR/" >&2; then fail "$1: a process still references the state directory"; fi
  kill -0 "$decoy" 2>/dev/null || fail "$1: shutdown stopped another instance's proxy"
}
bdh() { "$BEADS_DEV_DIR/bdh" "$@"; }

start 'first start'
node "$here/docs.js"
id=$(bdh create 'survives a restart' -d probe --acceptance 'still listed after restart' \
  -l repo:contract --json | jq -r .id) || fail 'create'
[[ -n $id && $id != null ]] || fail 'create returned no id'
bdh update "$id" --claim > /dev/null || fail 'claim'
echo "ok   start, create and claim $id"
stop 'first stop'
echo 'ok   shutdown frees the ports and leaves no process behind'
start 'restart'
bdh show "$id" --json | jq -e '.[0] | .title == "survives a restart" and .status == "in_progress"' \
  > /dev/null || fail 'task missing after restart'
echo 'ok   task still there after restart'
bdh close "$id" --reason 'contract test' > /dev/null || fail 'close after restart'
echo 'ok   close after restart'
stop 'second stop'
echo 'dev contract: all checks passed'
