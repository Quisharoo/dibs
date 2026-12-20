#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
# v1.4.0, pinned to the same commit as the stock binary used for maintenance.
commit=98652e20e06d6e1f5d20c54533dd5640119f6bc2
# Bind the release to both the build recipe (including source pins) and patch.
inputs=$(cd "$here" && sha256sum prepare-core.sh core-memory-author.patch | sha256sum)
inputs=${inputs%% *}
if [[ $1 == --inputs ]]; then
  echo "$inputs"
  exit
fi

release=$1
stage=$(cd "$2" && pwd)
candidate="$stage/bd-core"
case $(uname -s)-$(uname -m) in
  Linux-x86_64) platform=linux-amd64 ;;
  Linux-aarch64 | Linux-arm64) platform=linux-arm64 ;;
  # macOS runs the local trial only. Hubs deploy on Linux.
  Darwin-arm64) platform=darwin-arm64 ;;
  Darwin-x86_64) platform=darwin-amd64 ;;
  *) platform= ;;
esac
pin="$here/core-$platform.pin"
case ${DIBS_CORE_MODE:-auto} in
  auto|source) ;;
  *) echo 'DIBS_CORE_MODE must be auto or source' >&2; exit 2 ;;
esac
if [[ ${DIBS_CORE_MODE:-auto} == auto && -n $platform && -f $pin ]]; then
  read -r digest url < "$pin"
  [[ $digest =~ ^[0-9a-f]{64}$ && $url =~ ^https://github[.]com/[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+/releases/download/core-$inputs/bd-$platform$ ]] || {
    echo 'Invalid or stale core pin. Rebuild the release or set DIBS_CORE_MODE=source.' >&2
    exit 1
  }
  curl -qfsSL --proto '=https' --retry 3 --max-time 180 "$url" -o "$candidate"
  printf '%s  %s\n' "$digest" "$candidate" | sha256sum -c -
  chmod 755 "$candidate"
else
  command -v go >/dev/null || {
    echo 'Source build requires Go with toolchain downloads. See docs/core-setup.md.' >&2
    exit 1
  }
  archive="$stage/beads-source.tar.gz"
  source="$stage/beads-$commit"
  curl -fsSL --retry 3 --max-time 180 \
    "https://codeload.github.com/gastownhall/beads/tar.gz/$commit" -o "$archive"
  printf '%s  %s\n' 071eb3e07796c5b84f47337a5bc8201f045bc5d136c3f6ea041e5ddc91deb319 "$archive" |
    sha256sum -c -
  tar -xzf "$archive" -C "$stage"
  (
    cd "$source"
    git apply --unidiff-zero "$here/core-memory-author.patch"
    # This binary only serves the external Dolt workspace. The installed stock
    # binary still handles workspace initialization and administrative commands.
    GOMAXPROCS=2 GOTOOLCHAIN=go1.27.3 CGO_ENABLED=0 go build -p 2 -mod=readonly -trimpath -tags=gms_pure_go \
      -ldflags '-s -w -X main.Version=1.4.0 -X main.Build=hub' \
      -o "$candidate" ./cmd/bd
  )
fi
version=$("$candidate" --version)
[[ $version == 'bd version 1.4.0 (hub)' ]] || {
  echo 'Unexpected hub core version' >&2
  exit 1
}
mkdir "$release/core"
install -m 755 "$candidate" "$release/core/bd"
