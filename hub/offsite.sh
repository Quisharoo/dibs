#!/usr/bin/env bash
# See docs/recovery.md. Never decrypt into the live hub.
set -euo pipefail
umask 077
unset CDPATH
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
settings="$HOME/.config/dibs-backup"
base=$(<"$settings/url")
[[ $base == https://* && $base != *'?'* && $base != *'#'* ]] || {
  echo 'Expected an HTTPS directory URL' >&2
  exit 1
}
key="$settings/key"
[[ -s $key && ! -L $key && -O $key && $(stat -c %a "$key" 2>/dev/null || stat -f %Lp "$key") == 600 ]] ||
  { echo "Expected a private 0600 key at $key" >&2; exit 1; }
[[ $(<"$key") =~ ^[0-9a-f]{64}$ ]] || { echo 'Expected a 32-byte hex key' >&2; exit 1; }
work=$(mktemp -d "${TMPDIR:-/tmp}/dibs.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/gpg"
crypt=(gpg --no-options --homedir "$work/gpg" --no-autostart --batch
  --pinentry-mode loopback --no-symkey-cache --passphrase-file "$key")
transfer() {
  local status
  status=$(curl -q --silent --show-error --fail --globoff --proto '=https' \
    --netrc-file "$settings/netrc" --write-out '%{http_code}' "$@" "${base%/}/$name")
  [[ $status == 2[0-9][0-9] ]] || { echo "Unexpected HTTP status $status" >&2; exit 1; }
}
state=.local/state/beads-hub
config=.config/beads-hub
case "${1:-}" in
  push)
    [[ $# == 1 ]] || exit 2
    cd "$HOME"
    required=("$config/dolt-credentials" "$state/workspace/.beads/metadata.json")
    if [[ -f $config/enroll.json ]]; then required+=("$config/cli.json"); fi
    for file in "${required[@]}"; do
      [[ -s $file && ! -L $file ]] || { echo "Missing regular file $file" >&2; exit 1; }
    done
    mkdir "$work/databases"
    (cd "$state/dolt/beads_hub" && bash "$here/snapshot.sh" "$work/databases") >&2
    paths=("$config" "$state/workspace")
    for dir in household spaces; do
      if [[ -d $state/$dir ]]; then paths+=("$state/$dir"); fi
    done
    # tar would silently store just the link instead of the directory.
    for dir in "${paths[@]}" "$state/workspace/.beads"; do
      [[ ! -L $dir ]] || { echo "Cannot archive symlinked $dir" >&2; exit 1; }
    done
    name="dibs-$(date -u +%Y%m%dT%H%M%SZ)-${work##*.}.tar.gpg"
    tar -cf - "${paths[@]}" -C "$work" databases |
      "${crypt[@]}" --s2k-count 65011712 --cipher-algo AES256 --symmetric --output "$work/archive"
    transfer --upload-file "$work/archive" --output /dev/null
    printf '%s\n' "$name"
    ;;
  restore)
    name=${2:-}
    [[ $# == 3 && $name =~ ^dibs-[0-9]{8}T[0-9]{6}Z-[a-zA-Z0-9]{8}\.tar\.gpg$ ]] || exit 2
    transfer --output "$work/archive"
    # Authenticate the whole stream before tar sees a single byte.
    "${crypt[@]}" --status-fd 3 --output "$work/plain.tar" --decrypt "$work/archive" 3>"$work/status"
    grep -Fxq '[GNUPG:] DECRYPTION_OKAY' "$work/status"
    mkdir -- "$3"
    cd -- "$3"
    tar -xf "$work/plain.tar"
    snapshots=$PWD/databases
    export DOLT_ROOT_PATH="$PWD/$state/dolt-config"
    mkdir -p "$DOLT_ROOT_PATH" "$state/dolt"
    cd "$state/dolt"
    dolt="$HOME/services/beads-hub/bin/dolt"
    "$dolt" config --global --add user.name Recovery
    "$dolt" config --global --add user.email recovery@example.invalid
    restore() {
      "$dolt" backup restore "file://$snapshots/$1" "$2"
    }
    restore snapshot beads_hub
    if [[ -d $snapshots/household ]]; then restore household beads_household; fi
    for space in "$snapshots"/beads_space_*; do
      [[ -d $space ]] || continue
      restore "${space##*/}" "${space##*/}"
    done
    ;;
  *) echo 'Usage: offsite.sh push | restore ARCHIVE NEW_DIRECTORY' >&2; exit 2 ;;
esac
