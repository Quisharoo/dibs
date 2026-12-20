#!/usr/bin/env bash
# The Compose quickstart survives container replacement: the hub starts
# healthy, listens on loopback only, rejects anonymous reads, and keeps an
# issue across `down` and `up`. CI runs it once per architecture.
#   scripts/contract/compose-quickstart.sh <expected `uname -m`, e.g. x86_64>
set -euo pipefail
machine=${1:?usage: compose-quickstart.sh <expected uname -m>}

docker compose up -d
docker compose up --wait --wait-timeout 120
test "$(docker compose exec -T hub uname -m)" = "$machine"
test "$(docker compose exec -T hub printenv BD_DISABLE_METRICS)" = 1
test "$(docker compose port hub 28132)" = 127.0.0.1:28132
docker inspect "$(docker compose ps -q hub)" |
  jq -e '.[0].HostConfig.PortBindings | keys == ["28132/tcp"]'
test "$(curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:28132/v0/beads/issues)" = 401
id=$(docker compose exec -T hub dibs create "Try Dibs" -d "Check persistence" --json | jq -er .id)
docker compose down
docker compose up --wait --wait-timeout 120
docker compose exec -T hub dibs show "$id" --json |
  jq -e --arg id "$id" '.[0] | .id == $id and .title == "Try Dibs"'
docker compose down
