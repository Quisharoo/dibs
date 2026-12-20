#!/usr/bin/env bash
# Debian trial only. Keep the system Node and shell profile untouched.
set -euo pipefail
case "$(dpkg --print-architecture)" in
  amd64) arch=x64 ;;
  arm64) arch=arm64 ;;
  *) echo "Use an amd64 or arm64 machine" >&2; exit 1 ;;
esac
dest=$HOME/.local/node24
if [[ -e $dest || -L $dest ]]; then
  echo "Check the existing $dest installation before retrying." >&2
  exit 1
fi
mkdir -p "$HOME/.local"
tmp=$(mktemp -d "$HOME/.local/.node24.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
base=https://nodejs.org/dist/latest-v24.x
curl -qfsSLO --proto =https "$base/SHASUMS256.txt"
file=$(awk -v suffix="-linux-$arch.tar.xz" '$2 ~ /^node-v24[.][0-9]+[.][0-9]+-linux-(x64|arm64)[.]tar[.]xz$/ && index($2, suffix) {print $2}' SHASUMS256.txt)
curl -qfsSLO --proto =https "$base/${file:?No matching Node archive}"
grep -F "  $file" SHASUMS256.txt | sha256sum -c -
mkdir node24
tar -xJf "$file" --strip-components=1 -C node24
mv -Tn node24 "$dest"
[[ ! -d node24 ]] || { echo "Installation already exists at $dest" >&2; exit 1; }
