#!/usr/bin/env bash
# The local trial as docs/core-setup.md gives it, on this machine: setup from
# the reviewed pins, start the launcher, then create a task, claim it, see a
# second session refused and close it. CI runs it on macOS, where no other job
# covers the launcher on the system Bash and tools.
#
# Usage: local-trial.sh   (from the checkout root; needs free ports 28130-28132)
set -euo pipefail
cd "$(dirname "$0")/../.."
# Beads refuses a workspace under the system temp directory.
root=$(mktemp -d "$HOME/dibs-trial.XXXXXXXX")
bin=$root/bin state=$root/state log=$root/launcher.log
launcher=
cleanup() {
  local status=$?
  if [[ -n $launcher ]]; then
    kill "$launcher" 2>/dev/null || true
    wait "$launcher" 2>/dev/null || true
  fi
  # Each claim starts a detached heartbeat worker for this client binary.
  pkill -f "heartbeat-worker $bin/bd " 2>/dev/null || true
  for _ in 1 2 3 4 5; do rm -rf -- "$root" 2>/dev/null && break; sleep 1; done
  exit "$status"
}
trap cleanup EXIT

bash scripts/setup-local.sh "$bin"
bash hub/local.sh "$state" "$bin/core/bd" "$bin/bd" "$bin/dolt" > "$log" 2>&1 &
launcher=$!
for _ in $(seq 600); do
  if grep -q '^Local hub ready' "$log"; then break; fi
  kill -0 "$launcher" 2>/dev/null || { cat "$log" >&2; echo 'The launcher exited before the hub was ready' >&2; exit 1; }
  sleep 0.5
done
grep -q '^Local hub ready' "$log" || { cat "$log" >&2; echo 'The hub was not ready within 300s' >&2; exit 1; }

dibs() { "$state/client/dibs" "$@"; }
one=$(BEADS_CALLER_SESSION=a dibs create 'Task one' -d demo --acceptance closed --silent)
BEADS_CALLER_SESSION=a dibs update "$one" --claim
status=0
refusal=$(BEADS_CALLER_SESSION=b dibs update "$one" --claim 2>&1) || status=$?
if ((status == 0)) || [[ $refusal != "$one is held by "*"run dibs ready"* ]] || (($(wc -l <<< "$refusal") != 1)); then
  printf '%s\n' "$refusal" >&2
  echo "A second session was not refused with one line naming the holder (exit $status)" >&2
  exit 1
fi
BEADS_CALLER_SESSION=a dibs close "$one" --reason 'Local trial works'
[[ $(dibs show "$one" --json | jq -r '.[0].status') == closed ]]
# A claim left open when the trial stops must not leave its heartbeat behind.
two=$(BEADS_CALLER_SESSION=a dibs create 'Task two' -d demo --acceptance closed --silent)
BEADS_CALLER_SESSION=a dibs update "$two" --claim
pgrep -f "heartbeat-worker $bin/bd " > /dev/null || { echo 'An open claim started no heartbeat worker' >&2; exit 1; }

kill "$launcher"
wait "$launcher" 2>/dev/null || true
launcher=
for port in 28130 28131 28132; do
  if (echo > "/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
    echo "Port $port is still open after the launcher stopped" >&2
    exit 1
  fi
done
for _ in $(seq 20); do
  pgrep -f "heartbeat-worker $bin/bd " > /dev/null || break
  sleep 0.5
done
if pgrep -fl "heartbeat-worker $bin/bd " >&2; then
  echo 'Heartbeat workers outlived the launcher by 10s' >&2
  exit 1
fi
echo 'local trial: create, claim, refused second claim, close and clean stop all passed'
