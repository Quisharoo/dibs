#!/usr/bin/env bash
# Install the dibs wrapper in scripts/contract/docs.js's throwaway home, against
# its loopback HTTPS listener, using the contract's pinned client binary.
# Usage (HOME is the throwaway home): docs.sh <scripts dir> <project id> <host:port>
set -euo pipefail
scripts=$1 project_id=$2 endpoint=$3
bin=$HOME/bin client=$HOME/docs-client stage=$HOME/stage
# install-wrapper.sh reads these.
# shellcheck disable=SC2034
name=ct token_file=$HOME/client/token hub_ca=$HOME/docs.pem setup_path=no
install -d -m 700 "$bin" "$client" "$stage"
ln -s "$(realpath "$BEADS_DEV_CLIENT")" "$bin/bd-hub"
export PATH="$bin:$PATH"
(cd "$client" && bd-hub metrics off)
use_hub_proxy() { :; }
hub_curl() { curl -q --noproxy '*' --cacert "$hub_ca" "$@"; }
# The installer exits after its self-check.
( source "$HOME/install-wrapper.sh" )
