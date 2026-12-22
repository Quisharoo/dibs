#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077
host=HUB_HOST_PLACEHOLDER
bin="$HOME/.local/bin"
config="$HOME/.config/beads-hub"
client="$HOME/.local/share/beads-hub/client"
[[ $host =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]+$ ]] || { echo 'Set BEADS_HUB_HOST to the hub DNS name without scheme or port.' >&2; exit 2; }
if [[ ${1:-} == install ]]; then shift; fi
setup_path=no
mode=wait
kind=machine
for arg in "$@"; do
  case "$arg" in
    --session) kind=session ;;
    --setup-path) setup_path=yes ;;
    --no-wait|--dry-run)
      [[ $mode == wait ]] || { echo 'Choose either --no-wait or --dry-run.' >&2; exit 2; }
      mode=$arg ;;
    *) echo 'Usage: install [--session] [--no-wait|--dry-run] [--setup-path]' >&2; exit 2 ;;
  esac
done
echo "HTTPS: $host:443, github.com:443 and release-assets.githubusercontent.com:443 (bd download). Owner approval and existing private clients: $host:10000OWNER_APPROVAL_PLACEHOLDER." >&2
case ":$PATH:" in
  *":$bin:"*) ;;
  *) echo 'Add dibs to PATH: export PATH="$HOME/.local/bin:$PATH"' >&2 ;;
esac
if [[ $mode == --dry-run ]]; then
  if [[ $setup_path == yes ]]; then echo 'Check bdh in a fresh interactive Bash or Zsh and update its rc file if needed.'; fi
  echo "Verify bd archive, disable bd usage metrics, reuse or request owner approval, connect and test one ready read."
  echo "$config/{enrolling.token,finish-pairing,<machine>.gateway.token} and temporary staging directory"
  echo "$client/{.beads,.git} and bd user metrics preference"
  echo "$bin/{dibs,bdh,bd-hub,beads-agent-setup.mjs,beads-attribution.py,beads-read.py,beads-ready.json,beads-task-hook}"
fi
missing=
for tool in curl python3 node tar; do
  command -v "$tool" >/dev/null || missing="$missing $tool"
done
if command -v sha256sum >/dev/null; then check=(sha256sum)
elif command -v shasum >/dev/null; then check=(shasum -a 256)
else missing="$missing sha256sum/shasum"; fi
if [[ -n $missing ]]; then
  echo "Missing:$missing. Debian/Ubuntu: sudo apt-get install curl python3 nodejs tar coreutils. macOS: brew install curl python node gnu-tar coreutils. Put them on PATH." >&2
  exit 2
fi
[[ $mode != --dry-run ]] || exit 0
network_error() {
  echo "Cannot reach $1. Allow $1 in the cloud environment's allowed domains, check HTTPS and rerun." >&2
  exit 1
}
cloud_key=${BEADS_CLOUD_TOKEN-}
if [[ ${BEADS_CLOUD_TOKEN+x} && ! $cloud_key =~ ^[a-f0-9]{64}$ ]]; then
  echo 'Invalid BEADS_CLOUD_TOKEN. Save the approved cloud key as a secret.' >&2
  exit 1
fi
unset BEADS_CLOUD_TOKEN
install -d -m 700 "$config" "$client"
mkdir -p "$bin"
stage=$(mktemp -d "$config/.connect.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
scripts=$stage
# INSTALL_BINARY
use_hub_proxy
# Private CA: the owner hands out the CA file and its SHA-256 out of band.
hub_ca="$config/ca.pem"
if [[ -n ${BEADS_HUB_CA:-} ]]; then
  [[ ${BEADS_HUB_CA_SHA256:-} =~ ^[a-f0-9]{64}$ ]] || { echo 'Set BEADS_HUB_CA_SHA256 to the CA checksum the owner gave you with BEADS_HUB_CA.' >&2; exit 2; }
  cat -- "$BEADS_HUB_CA" > "$stage/ca.pem" || { echo "Cannot read BEADS_HUB_CA. Give the path to the owner's CA file." >&2; exit 2; }
  if [[ $("${check[@]}" "$stage/ca.pem" | cut -d' ' -f1) != "$BEADS_HUB_CA_SHA256" ]]; then
    echo "Nothing was sent to $host: BEADS_HUB_CA does not match BEADS_HUB_CA_SHA256. Get both from the owner again." >&2
    exit 1
  fi
  mv -f "$stage/ca.pem" "$hub_ca"
fi
# Without a saved CA, hub traffic uses the system store exactly as before.
[[ -f $hub_ca ]] || hub_ca=

# Keep existing workers on their private endpoint when it is reachable.
endpoint=$host
files=("$config"/*.gateway.token)
if (( ${#files[@]} > 1 )); then
  echo 'Multiple gateway tokens. Keep only the intended machine credential in the hub config directory.' >&2
  exit 1
fi
if [[ $kind == session && ( -n $cloud_key || -f ${files[0]} ) ]]; then
  echo 'A temporary session requires a fresh home without existing credentials.' >&2
  exit 1
fi
pending="$config/enrolling.token"
pin_hub
if [[ -f ${files[0]} ]]; then
  token_file=${files[0]}
  if [[ -n $cloud_key && $(cat "$token_file") != "$cloud_key" ]]; then
    echo 'BEADS_CLOUD_TOKEN conflicts with the installed client. Use a fresh home directory.' >&2
    exit 1
  fi
  if grep -Fq "https://$host:10000" "$client/.beads/http_target.json" 2>/dev/null &&
    hub_curl -sS --max-time 4 "https://$host:10000/identity" >/dev/null 2>&1; then
    endpoint=$host:10000
  fi
elif [[ -n $cloud_key ]]; then
  token_file=$stage/cloud
  printf '%s\n' "$cloud_key" > "$token_file"
else
  token_file=$pending
  if [[ ! -f $pending ]]; then
    od -An -N32 -tx1 /dev/urandom | tr -d ' \n' > "$stage/key"
    printf '\n' >> "$stage/key"
    ln "$stage/key" "$pending"
  fi
fi
token=$(cat "$token_file")
[[ $token =~ ^[a-f0-9]{64}$ ]] || { echo 'Invalid local gateway credential. Restore the machine token from backup or contact the owner.' >&2; exit 1; }
authenticated() {
  printf 'Authorization: Bearer %s\n' "$token" | hub_curl -sS --max-time 15 -H @- "$@"
}
identify() {
  status=$(authenticated -o "$stage/identity" -w '%{http_code}' "https://$endpoint/identity") || network_error "$endpoint"
}
identify
if [[ $kind == session || ( $status == 401 && $token_file == "$pending" ) ]]; then
  digest=$(printf %s "$token" | "${check[@]}" | cut -d' ' -f1)
fi
if [[ $status == 401 && $token_file == "$pending" ]]; then
  if [[ $kind == session ]]; then
    machine=session-${digest:0:12}
  else
    machine=${BEADS_CLIENT_NAME:-$(hostname -s | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9_.\n-' '-' | cut -c1-80)}
  fi
  [[ $machine =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$ && $machine != constructor ]] || {
    echo 'Set BEADS_CLIENT_NAME to 1-80 letters, digits, dots, underscores or hyphens starting with a letter or digit.' >&2
    exit 2
  }
  code=$(hub_curl -sS --max-time 15 -H "X-Beads-Kind: $kind" -H "X-Beads-Client: $machine" --data-binary "$digest" -o "$stage/link" -w '%{http_code}' "https://$host/enroll") || network_error "$host"
  case $code in
    200) link=$(cat "$stage/link") ;;
    400|409|429) cat "$stage/link" >&2; echo >&2; exit 1 ;;
    *) echo "Enrollment failed (HTTP $code)." >&2; network_error "$host" ;;
  esac
  [[ $link == "https://$host:10000/approve/${link##*/}" && ${link##*/} =~ ^[0-9a-f]{32}$ ]] || { echo 'Unexpected approval link. Check the hub URL with the owner.' >&2; exit 1; }
  printf 'status=pending machine=%s approval_url=%s match_code=%.12s\n' "$machine" "$link" "$digest"
  if [[ $mode == --no-wait ]]; then
    # Keep this installer, so finishing after approval is one short command.
    finish="$config/finish-pairing"
    if [[ -n ${BASH_EXECUTION_STRING:-} ]]; then printf '%s\n' "$BASH_EXECUTION_STRING" > "$finish"; fi
    if [[ -f $finish ]]; then echo "After the owner approves, finish with: bash $finish install $*" >&2; fi
    exit 75
  fi
  until_time=$((SECONDS+600))
  while [[ $status == 401 && $SECONDS -lt $until_time ]]; do
    sleep 4
    identify
    if [[ $status == 401 ]]; then
      state=$(hub_curl -sS --max-time 15 --data-binary "$digest" -o "$stage/state" -w '%{http_code}' "https://$host/enroll/status") || network_error "$host"
      case $state in
        202) ;;
        409|410)
          # An approval can finish between the two requests.
          identify
          if [[ $status == 401 ]]; then cat "$stage/state" >&2; echo >&2; exit 1; fi ;;
        *) echo "Approval status failed (HTTP $state)." >&2; network_error "$host" ;;
      esac
    fi
  done
fi
if [[ $status != 200 ]]; then
  case $status in
    401) if [[ -n $cloud_key ]]; then
           echo 'BEADS_CLOUD_TOKEN refused. Check the environment secret and revocation with the owner.' >&2
         elif [[ $token_file == "$pending" ]]; then
           echo 'No approval received before expiry. Rerun for a new link and have the owner check the code.' >&2
         else echo 'Stored machine token refused. Ask the owner to check revocation or restore access.' >&2; fi ;;
    403) network_error "$endpoint" ;;
    429) echo 'Hub rate limit reached. Retry in one minute.' >&2 ;;
    *) echo "Hub identity failed (HTTP $status). Check gateway availability and retry." >&2 ;;
  esac
  exit 1
fi
rm -f "$config/finish-pairing"
read -r name project_id _ <<< "$(cat "$stage/identity")"
[[ $name =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$ && -n $project_id ]] || { echo "Invalid identity response. Check the hub URL and cloud allowlist for $host." >&2; exit 1; }
if [[ $kind == session && $name != "session-${digest:0:12}" ]]; then
  echo 'Expected a temporary session identity. Check the pending request.' >&2
  exit 1
fi
if [[ -n $cloud_key && $name != cloud-?* ]]; then
  echo 'BEADS_CLOUD_TOKEN must belong to a cloud- client.' >&2
  exit 1
fi
if [[ $token_file == "$stage/cloud" ]]; then
  token_file="$config/$name.gateway.token"
  ln "$stage/cloud" "$token_file"
elif [[ $token_file == "$pending" ]]; then
  token_file="$config/$name.gateway.token"
  mv "$pending" "$token_file"
fi
while read -r expected file; do
  authenticated -f "https://$host/client/$file" -o "$stage/$file" || network_error "$host"
  if [[ $("${check[@]}" "$stage/$file" | cut -d' ' -f1) != "$expected" ]]; then
    echo "Client checksum mismatch for $file. Download the current installer." >&2
    exit 1
  fi
done <<'CLIENT_DIGESTS'
# CLIENT_DIGESTS
CLIENT_DIGESTS
# INSTALL_WRAPPER
