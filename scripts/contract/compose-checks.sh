#!/usr/bin/env bash
# CI only. Each project owns a disposable state volume and network.
set -euo pipefail
machine=${1:?expected uname -m}
scope=${2:?expected quickstart or full}
: "${COMPOSE_PROJECT_NAME:?use a disposable CI project}"
here=$(dirname "$0")

slow_start() {
  local project="$COMPOSE_PROJECT_NAME-slow" logs
  local slow=(-p "$project" -f compose.yaml -f "$here/compose-slow-start.yaml")
  # Give the second project the very same image without another build.
  docker tag "$COMPOSE_PROJECT_NAME-hub" "$project-hub"
  docker compose "${slow[@]}" up -d
  # hub-0fyi.21: the first wait must survive the real 120s delay, without retry.
  docker compose "${slow[@]}" up --wait --wait-timeout 330
  logs=$(docker compose "${slow[@]}" logs hub)
  grep -q 'Local hub ready. In another terminal' <<< "$logs"
  docker compose "${slow[@]}" exec -T hub dibs ready --limit 1
  docker compose "${slow[@]}" down --volumes
}

case "$scope" in
  full) slow_start & slow_pid=$! ;;
  quickstart) ;;
  *) echo "Unexpected Compose scope: $scope" >&2; exit 2 ;;
esac

failed=0
"$here/compose-quickstart.sh" "$machine" || failed=1
if [[ $scope == full ]]; then
  wait "$slow_pid" || failed=1
  docker compose down --volumes
fi
exit "$failed"
