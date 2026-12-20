#!/usr/bin/env bash
# Install in the dev contract's throwaway home, using its pinned binary.
set -euo pipefail
scripts=$1 project_id=$2 endpoint=$3
bin=$HOME/bin client=$HOME/docs-client stage=$HOME/stage
name=ct token_file=$HOME/client/token hub_ca=$HOME/docs.pem setup_path=no
install -d -m 700 "$bin" "$client" "$stage"
ln -s "$(realpath "$BEADS_DEV_CLIENT")" "$bin/bd-hub"
export PATH="$bin:$PATH"
(cd "$client" && bd-hub metrics off)
use_hub_proxy() { :; }
hub_curl() { curl -q --noproxy '*' --cacert "$hub_ca" "$@"; }
# The installer exits after its self-check.
( source "$HOME/install-wrapper.sh" )

for command in conventions health; do
  echo "Checking dibs $command in docs/client.md"
  grep -Fq "\`dibs $command\`" "$scripts/../docs/client.md"
  output=$(dibs "$command")
  case $command in
    conventions) [[ $output == *'## Needing the owner'* ]] ;;
    health) [[ $output == connected=true*' read=ok '*' wrapper=current'* ]] ;;
  esac || { echo "Unexpected dibs $command output: $output" >&2; exit 1; }
  echo "ok   dibs $command"
done
