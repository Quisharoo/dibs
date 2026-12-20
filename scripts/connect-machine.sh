#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077

scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
setup_path=no
name=${1:-}
if [[ $# == 2 && $2 == --setup-path ]]; then
  setup_path=yes
elif [[ $# != 1 ]]; then
  name=
fi
[[ $name =~ ^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$ ]] || { echo "Usage: $0 <client-name> [--setup-path]" >&2; exit 2; }
bin="$HOME/.local/bin"
config="$HOME/.config/beads-hub"
client="$HOME/.local/share/beads-hub/client"
install -d -m 700 "$config" "$client"
mkdir -p "$bin"

host=${BEADS_HUB_HOST:-}
if [[ -z $host && -s $config/host ]]; then
  host=$(cat "$config/host")
fi
if [[ -z $host ]]; then
  echo 'Set BEADS_HUB_HOST to the hub DNS hostname.' >&2
  exit 2
fi
[[ $host =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*$ ]] || { echo "Expected a hostname without a scheme or port" >&2; exit 2; }

stage=$(mktemp -d "$config/.connect.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
. "$scripts/install-binary.sh"

# Use the local registry or an explicit SSH destination.
hub=(env)
if [[ ! -f $config/core-tokens ]]; then
  target=${BEADS_HUB_SSH_TARGET:?Set BEADS_HUB_SSH_TARGET to the hub SSH destination}
  hub=(ssh -o BatchMode=yes -- "$target")
fi
# Only the digest crosses SSH. Reconnects retain any narrower operator scope.
pin_hub
token_file="$config/$name.gateway.token"
if [[ ! -e $token_file ]]; then
  openssl rand -hex 32 > "$stage/token"
  ln "$stage/token" "$token_file"
fi
chmod 600 "$token_file"
[[ $(cat "$token_file") =~ ^[0-9a-f]{64}$ ]]
digest=$(tr -d '\n' < "$token_file" | openssl dgst -sha256 -r | cut -d' ' -f1)
project_id=$("${hub[@]}" bash -s -- "$name" "$digest" <<'HUB'
set +x
set -euo pipefail
umask 077
config="$HOME/.config/beads-hub"
project_id=$(jq -er '.project_id | strings | select(length > 0)' "$HOME/.local/state/beads-hub/workspace/.beads/metadata.json")
exec 9>"$config/cli.json.lock"
flock -x 9
registry="$config/cli.json"
[[ -e $registry ]] || echo '{}' > "$registry"
stage=$(mktemp "$config/.cli.XXXXXXXX")
trap 'rm -f -- "$stage"' EXIT
scope="context ready.list ready.count blocked.list stats.get issues.list issues.query issues.count issues.get issues.related dependencies.list dependencies.count dependencies.blocking dependencies.tree dependencies.cycles config.list config.get memories.list memories.get events.list events.watch memories.remember issues.create issues.update issues.addComment issues.claim issues.heartbeat issues.release issues.close issues.reopen issues.casMetadata issues.claimNext issues.batchClose issues.batchCreate issues.batchApply dependencies.add dependencies.remove"
jq -e --arg name "$1" --arg digest "$2" --arg scope "$scope" '
  if type != "object" then error("Invalid CLI registry")
  elif has($name) and .[$name].sha256 != $digest then error("Name already registered. Revoke before replacing a client.")
  else .[$name] //= {sha256:$digest,tools:($scope | split(" "))} end
' "$registry" > "$stage"
mv -f -- "$stage" "$registry"
printf '%s\n' "$project_id"
HUB
)

endpoint=$host:10000
hub_ca=
use_hub_proxy
. "$scripts/install-wrapper.sh"
