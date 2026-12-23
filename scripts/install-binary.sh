# A machine credential only goes to the hub that issued it.
pin_hub() {
  local pin="$config/issuer"
  if compgen -G "$config/*.gateway.token" >/dev/null || [[ -f $config/enrolling.token ]]; then
    if [[ -f $pin ]]; then
      [[ $(cat "$pin") == "$host" ]] && return
    elif grep -Eqs "https://${host//./\\.}([:/\"]|\$)" "$client/.beads/http_target.json"; then
      printf '%s\n' "$host" > "$pin"
      return
    fi
    echo "Nothing was sent to $host: the saved Beads credential is for a different or unknown hub. Ask the owner. For the same hub, write its DNS name to $pin. To change hubs, remove $config/*.token first." >&2
    exit 1
  fi
  printf '%s\n' "$host" > "$pin"
}
version=$(cd "$client" && "$bin/bd-hub" --version 2>/dev/null) || version=
if [[ ! $version =~ ^bd\ version\ 1\.4\.2([[:space:]]|$) ]]; then
  # SHA-256 digests from the official v1.4.2 release assets.
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) platform=darwin_arm64; sha=78456b1e8db1f77033b36237adcb77212c68882d57148eae7d530af0758e7673 ;;
    Linux-x86_64) platform=linux_amd64; sha=14b7d8edd3c45a1799f45bdfdfcf1a57dd85a83ec05432d9bcc8f4eb434d676b ;;
    Darwin-x86_64) platform=darwin_amd64; sha=cfbfdff8a78cba9b95177dc1090d0dc95f9b7dd658d123fc9423c4c83f95baeb ;;
    Linux-aarch64|Linux-arm64) platform=linux_arm64; sha=984bb87255cba294343b22cc2e783531edf2e08842a1eb4b5568313dd80f3318 ;;
    MINGW*|MSYS*|CYGWIN*)
      echo "Windows has no native Dibs CLI yet. Connect through the MCP connector instead (https://github.com/quisharoo/dibs/blob/main/docs/chat.md#connect-a-workspace), or run this installer inside a WSL Linux distribution." >&2
      exit 1 ;;
    *) echo "Supported platforms are macOS and Linux on arm64 or amd64. On Windows, use the MCP connector (https://github.com/quisharoo/dibs/blob/main/docs/chat.md#connect-a-workspace) or WSL." >&2; exit 1 ;;
  esac
  if command -v sha256sum >/dev/null; then check=(sha256sum); else check=(shasum -a 256); fi
  archive="beads_1.4.2_${platform}.tar.gz"
  curl -qfsSL --retry 2 --max-time 180 "https://github.com/gastownhall/beads/releases/download/v1.4.2/$archive" -o "$stage/$archive" || { echo "Allow github.com and release-assets.githubusercontent.com on HTTPS and retry." >&2; exit 1; }
  (cd "$stage" && printf '%s  %s\n' "$sha" "$archive" | "${check[@]}" -c - && tar --no-same-owner -xzf "$archive" bd)
  install -m 755 "$stage/bd" "$bin/bd-hub"
fi
(cd "$client" && "$bin/bd-hub" metrics off >/dev/null)
# curl and Go prefer different cases. Scope the override to hub traffic.
use_hub_proxy() {
  if [[ -n ${BEADS_HUB_PROXY:-} ]]; then
    export HTTPS_PROXY="$BEADS_HUB_PROXY" https_proxy="$BEADS_HUB_PROXY"
    unset NO_PROXY no_proxy
  fi
}
# A hub on a private CA: hub requests trust only the owner's CA. GitHub and
# every other host keep the system store.
hub_curl() {
  if [[ -n $hub_ca ]]; then curl -q --cacert "$hub_ca" "$@"; else curl -q "$@"; fi
}
