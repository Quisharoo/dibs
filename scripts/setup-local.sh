#!/usr/bin/env bash
# Install independent local trial dependencies together. Always reap both jobs.
set -eu
cd "$(dirname "$0")/.."
bash scripts/contract/fetch.sh --check-platform
echo 'Installing hub dependencies with npm' >&2
npm ci --prefix hub --ignore-scripts &
packages=$!
status=0
bash scripts/contract/fetch.sh "${1:-$HOME/dibs-bin}" --prebuilt || status=$?
wait "$packages" || status=$?
exit "$status"
