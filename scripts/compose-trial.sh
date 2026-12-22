#!/usr/bin/env bash
# Start the disposable Compose trial from this checkout.
set -euo pipefail
cd "$(dirname "$0")/.."
echo "Dibs local trial (separate from your shared tasks)" >&2
command -v docker >/dev/null || { echo "Install Docker with Compose v2 first." >&2; exit 1; }
endpoint=${DOCKER_HOST:-}
if [[ -n ${DOCKER_CONTEXT:-} || -z $endpoint ]]; then
  endpoint=$(docker context inspect --format '{{.Endpoints.docker.Host}}')
fi
case "$endpoint" in
  unix://*) ;;
  *) echo "Select a local Unix socket Docker context for the trial." >&2; exit 1 ;;
esac
if ! error=$(docker info 2>&1 >/dev/null); then
  echo "$error" >&2
  case "$error" in
    *"permission denied"*) echo "Docker socket access denied. Use an account with Docker access or the trial without Docker." >&2 ;;
    *) echo "Check that Docker is running and the local context is correct." >&2 ;;
  esac
  exit 1
fi
docker compose version >/dev/null || { echo "Install Docker Compose v2." >&2; exit 1; }
docker compose up --build --wait
docker compose exec -T hub dibs ready --limit 1
