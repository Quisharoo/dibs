#!/usr/bin/env bash
# Fetch the hub's binaries on Linux amd64 or arm64, from the same pins the
# hub ships: the core that hub/prepare-core.sh builds, the client digest in
# scripts/install-binary.sh and the Dolt version hub/deploy.sh requires.
# Usage: fetch.sh <out dir> [--prebuilt|--auto]  -> <out>/core/bd, <out>/bd, <out>/dolt
#   --prebuilt  this arch's reviewed core pin; needs curl, sha256sum and tar, no Go
#   --auto      use the pin when there is one, else build the core from source
#   (no flag)   CI: build the core from source, then compare it with the pinned asset
# Each file is downloaded and verified in a private staging directory inside
# <out>, then renamed into place. A rerun keeps files it already verified, and
# concurrent runs never expose a partial file or touch anything else in <out>.
set -euo pipefail
usage='Usage: fetch.sh <out dir> [--prebuilt|--auto]'
[[ $# -ge 1 && $# -le 2 && -n $1 ]] || { echo "$usage" >&2; exit 2; }
if [[ $(uname -s) != Linux ]]; then
  echo "Local trial: Linux or Docker only. On macOS, install Docker Desktop and follow docs/core-setup.md#try-docker-compose." >&2
  exit 1
fi
# Let setup-local.sh check compatibility before starting npm.
if [[ $# == 1 && $1 == --check-platform ]]; then exit 0; fi
mode=${2:-}
case $mode in '' | --prebuilt | --auto) ;; *) echo "$usage" >&2; exit 2 ;; esac
repo=$(cd "$(dirname "$0")/../.." && pwd)
case $(uname -m) in
  x86_64 | amd64) arch=amd64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) echo "Hub binaries exist for Linux amd64 and arm64, not $(uname -m)" >&2; exit 1 ;;
esac
pin="$repo/hub/core-linux-$arch.pin"
mkdir -p "$1/core" "$1/.verified"
out=$(cd "$1" && pwd)
# Same filesystem as <out>, so each final mv is an atomic rename.
stage=$(mktemp -d "$out/.fetch.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT

check() { printf '%s  %s\n' "$1" "$2" | sha256sum -c - >/dev/null 2>&1; }
digest() { local d; d=$(sha256sum "$1"); echo "${d%% *}"; }

# Prints why this arch's core pin can't be used, or nothing when it can.
pin_problem() {
  [[ -f $pin ]] || { echo "missing"; return; }
  local sha url inputs
  read -r sha url < "$pin" || true
  inputs=$(bash "$repo/hub/prepare-core.sh" --inputs)
  [[ $sha =~ ^[0-9a-f]{64}$ && $url == */releases/download/core-$inputs/bd-linux-$arch ]] ||
    echo "invalid or stale for this checkout's hub/prepare-core.sh"
}

# Builds or downloads the core in the stage, then renames it into place.
prepare_core() {
  echo "Preparing core ($arch)" >&2
  mkdir "$stage/release"
  "$@" bash "$repo/hub/prepare-core.sh" "$stage/release" "$stage"
  mv -f -- "$stage/release/core/bd" "$out/core/bd"
}

# True when <out>/core/bd is the exact asset the pin names.
pinned_core_present() {
  local sha url
  read -r sha url < "$pin" && [[ -x $out/core/bd ]] && check "$sha" "$out/core/bd"
}

if [[ $mode == --prebuilt || $mode == --auto ]]; then
  problem=$(pin_problem)
  if [[ $mode == --prebuilt && -n $problem ]]; then
    cat >&2 << EOF
No usable prebuilt core for linux-$arch: hub/core-linux-$arch.pin is $problem.
Fix: update this checkout (git pull) to get the current reviewed pin and rerun.
Or build the core from source: install Go 1.26.5+ with toolchain downloads
enabled and Git, then rerun with --auto instead of --prebuilt.
Never edit the pin to match a download; checksum verification always runs.
EOF
    exit 1
  fi
  if [[ -n $problem || ($mode == --auto && ${DIBS_CORE_MODE:-auto} == source) ]] ||
    ! pinned_core_present; then
    # --prebuilt ignores DIBS_CORE_MODE so it never falls back to a source build.
    if [[ $mode == --prebuilt ]]; then prepare_core env DIBS_CORE_MODE=auto; else prepare_core env; fi
  fi
else
  [[ -x $out/core/bd ]] || prepare_core env DIBS_CORE_MODE=source

  # Exercise the shipped asset on every contract run, even on a source cache hit.
  if [[ -f $pin && ${DIBS_CORE_MODE:-auto} != source ]]; then
    # Only the install prerequisites are visible, even on a runner with Go.
    mkdir "$stage/installed" "$stage/tools"
    for tool in bash dirname uname sha256sum curl chmod mkdir install; do
      ln -s "$(command -v "$tool")" "$stage/tools/$tool"
    done
    PATH="$stage/tools" bash "$repo/hub/prepare-core.sh" "$stage/installed" "$stage"
    cmp "$out/core/bd" "$stage/installed/core/bd"
  fi
fi

# Installs <name> from a pinned archive unless <out> already holds the binary
# verified from that same archive digest.
# Usage: install_from <name> <archive sha256> <url> <path of the binary inside>
install_from() {
  local name=$1 sha=$2 url=$3 member=$4 rec_sha rec_bin
  if [[ -x $out/$name && -f $out/.verified/$name ]] &&
    read -r rec_sha rec_bin < "$out/.verified/$name" &&
    [[ $rec_sha == "$sha" ]] && check "$rec_bin" "$out/$name"; then
    echo "Reusing verified $name" >&2
    return
  fi
  echo "Downloading $name ($arch)" >&2
  mkdir "$stage/$name"
  curl -fsSL --retry 3 --max-time 180 -o "$stage/$name/archive.tar.gz" "$url"
  echo "Verifying $name" >&2
  check "$sha" "$stage/$name/archive.tar.gz" || {
    echo "Checksum mismatch for $url. Retry; never replace the pinned digest." >&2
    exit 1
  }
  echo "Extracting $name" >&2
  tar -xzf "$stage/$name/archive.tar.gz" -C "$stage/$name" "$member"
  chmod 755 "$stage/$name/$member"
  printf '%s %s\n' "$sha" "$(digest "$stage/$name/$member")" > "$stage/$name/verified"
  mv -f -- "$stage/$name/$member" "$out/$name"
  mv -f -- "$stage/$name/verified" "$out/.verified/$name"
}

line=$(grep -F "platform=linux_$arch;" "$repo/scripts/install-binary.sh")
sha=$(sed -E 's/.*sha=([0-9a-f]{64}).*/\1/' <<< "$line")
version=$(grep -oE 'releases/download/v[0-9.]+' "$repo/scripts/install-binary.sh" | head -1 | sed 's|.*/v||')
install_from bd "$sha" \
  "https://github.com/gastownhall/beads/releases/download/v$version/beads_${version}_linux_${arch}.tar.gz" bd

dolt_version=$(grep -oE "dolt version [0-9.]+" "$repo/hub/deploy.sh" | head -1 | cut -d' ' -f3)
# SHA-256 of dolt-linux-<arch>.tar.gz, equal to the per-asset digests on the
# dolthub/dolt v$dolt_version release.
case $arch in
  amd64) dolt_sha=ab4f57f6031da5123d4edb9fa43676d5fe50cd08d099cdf3e0ae632bf378dbba ;;
  arm64) dolt_sha=56d1fbf89f173ba386421f13d401efce1dc1bd50f7f981ce37479b6aaa548d69 ;;
esac
[[ $dolt_version == 2.7.5 ]] || { echo "deploy.sh requires Dolt $dolt_version; update the digest in $0" >&2; exit 1; }
install_from dolt "$dolt_sha" \
  "https://github.com/dolthub/dolt/releases/download/v$dolt_version/dolt-linux-$arch.tar.gz" \
  "dolt-linux-$arch/bin/dolt"
"$out/core/bd" --version; "$out/bd" --version; v=$("$out/dolt" version); echo "${v%%$'\n'*}"
