#!/usr/bin/env bash
# End-to-end check of the proxy front door (decision 0007, hub-a9xbb) on a
# disposable Ubuntu host with sudo, systemd and no Tailscale, such as a GitHub
# runner. It runs the commands in docs/core-setup.md, the Caddy profile in
# docs/beads-hub.md (Without Tailscale) with Caddy's internal CA, and the
# Private CA install block in docs/client.md, read from the docs themselves, so
# a doc step that stops working fails here. Then it signs in with the owner
# key, approves this host from its own install, and answers a human gate.
#
# Harness-only differences from a real host: the DNS name is an /etc/hosts
# entry, the release origin is a local bare repository whose main is the commit
# under test, and the owner's browser is curl with a cookie jar.
#
# Never run it on a real hub: it writes ~/.config/beads-hub, /etc/caddy and
# /etc/hosts. Usage: scripts/e2e/proxy-front-door.sh, from a full checkout.
set -Eeuo pipefail
trap 'echo "proxy-front-door: failed at line $LINENO: $BASH_COMMAND" >&2' ERR

repo=$(cd "$(dirname "$0")/../.." && pwd)
host=hub.example.test
config=$HOME/.config/beads-hub
if [[ -e $config || -e $HOME/services/beads-hub ]] || command -v tailscale >/dev/null; then
  echo 'Refusing: this host already has a hub, a client or Tailscale. Use a disposable host.' >&2
  exit 2
fi
work=$(mktemp -d)
step() { printf '\n== %s\n' "$*"; }
pass() { printf 'ok   %s\n' "$*"; }
fail() {
  printf 'FAIL %s\n' "$*" >&2
  exit 1
}

# Writes the first fenced <lang> block after the line <heading> in <file> that
# contains <marker>, without its list indent, to $work/<name>.
block() {
  local name=$1 file=$2 heading=$3 lang=$4 marker=$5
  awk -v heading="$heading" -v lang="$lang" -v marker="$marker" '
    $0 == heading { found = 1; next }
    found && !inside && /^#+ / { exit }
    found && !inside && $0 ~ "^ *```" lang "$" {
      inside = 1; match($0, /^ */); indent = RLENGTH; body = ""; next
    }
    inside && /^ *```$/ {
      inside = 0
      if (index(body, marker)) { printf "%s", body; exit }
      next
    }
    inside { body = body substr($0, indent + 1) "\n" }
  ' "$repo/$file" > "$work/$name"
  [[ -s $work/$name ]] || fail "no $lang block with '$marker' under '$heading' in $file"
}
# Runs a block in its own shell, reading the script from a file so commands in
# it cannot consume the rest of the script from stdin.
run() { bash -e "$work/$1"; }
# A doc placeholder replaced with a value, in place.
fill() {
  local text
  text=$(< "$work/$1")
  [[ $text == *"$2"* ]] || fail "$1 no longer contains '$2': update the fill in this script to match the doc"
  printf '%s\n' "${text//"$2"/$3}" > "$work/$1"
}

step 'Step 1: prepare the host (docs/core-setup.md)'
sudo loginctl enable-linger "$USER"
XDG_RUNTIME_DIR=/run/user/$(id -u)
export XDG_RUNTIME_DIR DBUS_SESSION_BUS_ADDRESS=unix:path=$XDG_RUNTIME_DIR/bus
for _ in {1..30}; do
  [[ -S $XDG_RUNTIME_DIR/bus ]] && break
  sleep 1
done
systemctl --user show-environment >/dev/null
pass 'systemd user manager with lingering'
for tool in node npm jq curl flock patch go git openssl; do
  command -v "$tool" >/dev/null || fail "missing $tool"
done
# "Point a public DNS name at the host": here the host's own LAN address, so
# Caddy sees a client address other than loopback.
address=$(hostname -I | awk '{for (i = 1; i <= NF; i++) if ($i ~ /^[0-9.]+$/) {print $i; exit}}')
[[ -n $address ]] || fail 'the runner needs a LAN IPv4 address'
printf '%s %s\n' "$address" "$host" | sudo tee -a /etc/hosts >/dev/null
# Caddy's own instructions for Debian and Ubuntu (caddyserver.com/docs/install).
curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key |
  sudo gpg --batch --yes --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt |
  sudo tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
sudo apt-get update -qq
sudo apt-get install -y -qq caddy >/dev/null
caddy version
bin=$HOME/services/beads-hub/bin
mkdir -p "$bin"
digest() { grep -F "\`$1\`" "$repo/docs/core-setup.md" | grep -oE '\b[0-9a-f]{64}\b' | head -1; }
curl -fsSL --retry 3 -o "$work/beads.tar.gz" \
  https://github.com/gastownhall/beads/releases/download/v1.4.0/beads_1.4.0_linux_amd64.tar.gz
printf '%s  %s\n' "$(digest beads_1.4.0_linux_amd64.tar.gz)" "$work/beads.tar.gz" | sha256sum -c -
tar -xzf "$work/beads.tar.gz" -C "$work" bd
install -m 755 "$work/bd" "$bin/bd"
curl -fsSL --retry 3 -o "$work/dolt.tar.gz" \
  https://github.com/dolthub/dolt/releases/download/v2.7.5/dolt-linux-amd64.tar.gz
printf '%s  %s\n' "$(digest dolt-linux-amd64.tar.gz)" "$work/dolt.tar.gz" | sha256sum -c -
tar -xzf "$work/dolt.tar.gz" -C "$work"
install -m 755 "$work/dolt-linux-amd64/bin/dolt" "$bin/dolt"
origin=$work/origin.git
git init -q --bare -b main "$origin"
# A push can start detached auto-maintenance in the origin, whose lock file
# vanishes mid-copy and fails the clone below (maintenance.lock: No such file).
git -C "$origin" config maintenance.auto false
git -C "$origin" config receive.autogc false
git -C "$repo" push -q "$origin" HEAD:refs/heads/main
checkout=$work/beads-hub
git clone -q "$origin" "$checkout"

step 'Step 2: deploy.env'
install -d -m 700 "$config"
block deploy.env docs/core-setup.md '## Steps' sh BEADS_FRONT_DOOR=proxy
fill deploy.env "<the hub's DNS name>" "$host"
fill deploy.env '<the exact origin URL of your checkout>' "$origin"
install -m 600 "$work/deploy.env" "$config/deploy.env"
cat "$config/deploy.env"

step 'Step 3: tokens'
block tokens docs/core-setup.md '## Steps' sh gateway-token
run tokens

step 'Step 4: owner-key enrollment'
block owner-key docs/core-setup.md '## Steps' sh owner_key_sha256
# The block writes the key to a private file and must print nothing, so an
# agent running setup never sees it; keep the key off the log too.
printed=$(cd "$config" && run owner-key)
[[ -z $printed ]] || fail 'the owner-key block printed output; it must only write the owner-key file'
key=$(cat "$config/owner-key")
[[ $key =~ ^[0-9a-f]{64}$ ]] || fail 'the owner-key block did not write a key to owner-key'
[[ $(stat -c %a "$config/owner-key" 2>/dev/null || stat -f %Lp "$config/owner-key") == 600 ]] ||
  fail 'owner-key is not private (0600)'
[[ -z ${GITHUB_ACTIONS:-} ]] || echo "::add-mask::$key"
block enroll-files docs/core-setup.md '## Steps' sh cloud-hook-repos
(cd "$config" && run enroll-files)
jq -e --arg h "$host" '.host == $h and .approval == "owner-key"' "$config/enroll.json" >/dev/null
pass 'enroll.json uses owner-key approval'

step 'Step 5: deploy'
block deploy docs/core-setup.md '## Steps' sh deploy.sh
fill deploy '~/code/beads-hub' "$checkout"
run deploy
for unit in beads-hub-dolt beads-hub-core beads-hub-automation; do
  systemctl --user is-active --quiet "$unit.service" || fail "$unit is not active"
done
pass 'deploy with BEADS_FRONT_DOOR=proxy and no Tailscale'

step 'Step 6: Caddy routes (docs/beads-hub.md, Without Tailscale)'
block caddy-ca docs/beads-hub.md '## Without Tailscale' caddyfile local_certs
block caddy-profile docs/beads-hub.md '## Without Tailscale' caddyfile reverse_proxy
fill caddy-profile '<owner-cidr>' "$address/32"
# Some GitHub runners have their own proxy listening on 443 on a second loopback address, which
# Caddy's wildcard bind on 443 collides with (hub-1eixv). Apply the doc's check
# and its default_bind remedy, as a host owner with another listener would.
block ports docs/beads-hub.md '## Without Tailscale' sh 'sport = :443'
held=$(run ports | tail -n +2)
if [[ -n $held ]]; then
  printf 'Another program listens on 443 or 10000, so Caddy binds only %s:\n%s\n' "$address" "$held"
  block caddy-bind docs/beads-hub.md '## Without Tailscale' caddyfile default_bind
  fill caddy-bind "<the host's address>" "$address"
  bind=$(grep -F default_bind "$work/caddy-bind")
  [[ $(head -1 "$work/caddy-ca") == '{' ]] || fail 'the local_certs block is not a global options block'
  { echo '{'; echo "$bind"; tail -n +2 "$work/caddy-ca"; } > "$work/caddy-ca.bound"
  mv "$work/caddy-ca.bound" "$work/caddy-ca"
fi
cat "$work/caddy-ca" "$work/caddy-profile" > "$work/Caddyfile"
cat "$work/Caddyfile"
sudo install -m 644 "$work/Caddyfile" /etc/caddy/Caddyfile
sudo caddy validate --adapter caddyfile --config /etc/caddy/Caddyfile
# Caddy's journal and unit state, so a failed reload shows its cause.
caddy_diagnostics() {
  sudo systemctl status caddy --no-pager || true
  sudo journalctl -u caddy -n 80 --no-pager || true
  sudo ss -ltnup '( sport = :443 or sport = :10000 )' || true
}
sudo systemctl reload caddy || {
  caddy_diagnostics >&2
  fail 'systemctl reload caddy failed'
}
root=$(grep -oE '/var/lib/caddy/[^`]*/root\.crt' "$repo/docs/beads-hub.md" | head -1)
for _ in {1..30}; do
  sudo test -s "$root" && break
  sleep 1
done
sudo test -s "$root" || fail "no Caddy root at $root"
echo "Caddy root: $(sudo stat -c '%U:%G %a' "$root")"
# The owner hands each client the root and its pin out of band.
pin=$(sudo sha256sum "$root" | cut -d' ' -f1)
sudo cat "$root" > "$HOME/hub-root.crt"
c=(curl -sS --cacert "$HOME/hub-root.crt" --retry 5 --retry-connrefused --retry-delay 1)
status() { "${c[@]}" -o /dev/null -w '%{http_code}' "$@"; }
for _ in {1..30}; do
  [[ $(status "https://$host/install") == 200 ]] && break
  sleep 1
done
[[ $(status "https://$host/install") == 200 ]] || fail '443 does not serve the installer'
if curl -sS -o /dev/null "https://$host/install" 2>/dev/null; then
  fail 'the system store trusts the private CA, so the pin proves nothing'
fi
pass 'only the pinned root verifies the hub'
owner=https://$host:10000
for path in /tools/ready /identity /join /install /v0/beads/ready /admin/x; do
  [[ $(status "$owner$path") == 404 ]] || fail "10000 answers $path"
done
[[ $(status -X POST "$owner/tools/ready") == 404 ]] || fail '10000 answers automation'
pass '10000 routes only the approval paths'

step 'Step 7: owner sign-in'
jar=$work/owner.cookies
[[ $(status "$owner/admin") == 303 ]] || fail '/admin does not redirect to sign-in'
# The hub accepts only X-Forwarded-Host equal to host:10000, so these show what
# Caddy sends: the client's own authority with the port, replacing any
# X-Forwarded-Host the client sent.
[[ $(status "$owner/admin/login") == 200 ]] || fail 'X-Forwarded-Host is not host:10000'
# Keep the LAN destination even with default_bind, changing only the client source.
[[ $(status --interface 127.0.0.1 "$owner/admin/login") == 404 ]] ||
  fail '10000 did not hide owner sign-in from outside the owner CIDR'
pass 'only the owner address can reach sign-in'
[[ $(status -H 'X-Forwarded-Host: evil.example.test:10000' "$owner/admin/login") == 200 ]] ||
  fail 'Caddy passed a client X-Forwarded-Host through'
pass 'Caddy sends X-Forwarded-Host with :10000 and replaces a forged one'
[[ $(status -H "Origin: $owner" --data-urlencode "key=$(openssl rand -hex 32)" "$owner/admin/login") == 403 ]] ||
  fail 'a wrong key was not refused'
[[ $(status -H 'Origin: https://evil.example.test' --data-urlencode "key=$key" "$owner/admin/login") == 403 ]] ||
  fail 'a cross-origin sign-in was not refused'
[[ $(status -c "$jar" -H "Origin: $owner" --data-urlencode "key=$key" --data-urlencode next=/admin "$owner/admin/login") == 303 ]] ||
  fail 'the owner key did not sign in'
grep -q '__Host-' "$jar" || fail 'no __Host- session cookie'
admin() { "${c[@]}" -f -b "$jar" "$owner/admin"; }
admin >/dev/null
pass 'the owner key signs in to /admin'

# Caddy must replace a client's X-Forwarded-For, or one client could pose as
# many networks against the per-network enrollment limits.
probe=$(openssl rand -hex 32)
link=$("${c[@]}" -f -H 'X-Forwarded-For: 2001:db8::9' -H 'X-Beads-Client: xff-probe' \
  --data-binary "$probe" "https://$host/enroll")
page=$("${c[@]}" -f -b "$jar" "$link")
# The page reads "from <address> · <time>"; match the address as a whole word
# and refuse the forged X-Forwarded-For value anywhere on the page.
grep -qE "from ${address//./\\.}( |<)" <<< "$page" ||
  fail "the approval page does not show the real client $address: $(grep -oE 'from [^<]*' <<< "$page")"
! grep -qF '2001:db8::9' <<< "$page" ||
  fail 'the approval page shows the forged X-Forwarded-For address'
pass "Caddy replaces client X-Forwarded-For (the hub saw $address)"
[[ $(status -b "$jar" -H "Origin: $owner" --data-urlencode action=deny \
  --data-urlencode "id=${link##*/}" "$owner/admin") == 303 ]] || fail 'deny failed'
[[ $(status -b "$jar" "$link") == 410 ]] || fail 'a denied request is still pending'
pass 'the owner denies a request from /admin'

step 'Step 7: enroll this host from the owner page invite (docs/client.md, Private CA)'
# What "Copy invite for an agent" copies: the page holds it as text, so read it
# here as the agent would receive it, and follow only what it says.
invite=$(admin | perl -0777 -ne 'if (/<p class="ask" id="invite">([^<]*)<\/p>/) { $_ = $1; s/&lt;/</g; s/&gt;/>/g; s/&quot;/"/g; s/&amp;/&/g; print }')
printf '%s\n' "$invite"
[[ -n $invite ]] || fail '/admin shows no agent invite'
grep -qF 'Copy invite for an agent' <<< "$(admin)" || fail '/admin has no copy action'
link=$(grep -oE 'https://[^ ]+/join' <<< "$invite")
[[ $link == "https://$host/join" ]] || fail "the invite names $link, not https://$host/join"
grep -qF 'dibs ready --limit 1' <<< "$invite" || fail 'the invite does not list one ready task'
grep -qE '[0-9a-f]{12,}' <<< "$invite" && fail 'the invite carries hex that may be a key or digest'
grep -qF "$key" <<< "$invite" && fail 'the invite carries the owner key'
pass 'the owner page invite names this hub and carries no secret'
join=$("${c[@]}" -f "$link")
grep -qF "BEADS_HUB_HOST=$host" <<< "$join" || fail '/join does not name the hub'
installer=$("${c[@]}" -f "https://$host/install")
wrong=0
BEADS_HUB_CA=$HOME/hub-root.crt BEADS_HUB_CA_SHA256=$(printf '0%.0s' {1..64}) \
  bash -c "$installer" install --no-wait > "$work/wrong-pin" 2>&1 || wrong=$?
((wrong != 0)) && grep -q 'Nothing was sent' "$work/wrong-pin" || fail "the installer took a wrong CA pin ($wrong)"
pass 'the installer refuses a wrong CA pin'
block install docs/client.md '## Private CA' sh BEADS_HUB_CA_SHA256
fill install '<64 hex characters from the owner>' "$pin"
# The block's example name is a .lan host; use this hub's.
fill install hub.example.lan "$host"
first=0
run install > "$work/install.out" 2>&1 || first=$?
cat "$work/install.out"
((first == 75)) || fail "the first install exited $first, not 75"
line=$(grep '^status=pending' "$work/install.out")
url=$(sed -E 's/.*approval_url=([^ ]+).*/\1/' <<< "$line")
code=$(sed -E 's/.*match_code=([0-9a-f]{12}).*/\1/' <<< "$line")
page=$("${c[@]}" -f -b "$jar" "$url")
grep -qF "<strong>$code</strong>" <<< "$page" || fail 'the approval page does not show the match code'
form=(-H "Origin: $owner")
while read -r tool; do
  form+=(--data-urlencode "work=$tool")
done < <(grep -oE 'name="work" value="[^"]+"' <<< "$page" | sed -E 's/.*value="([^"]+)"/\1/')
((${#form[@]} > 2)) || fail 'the approval page offers no scopes'
approved=$("${c[@]}" -f -b "$jar" "${form[@]}" "$url")
grep -qF '<title>Approved ' <<< "$approved" || fail "approval failed: $approved"
pass 'the owner approves the machine after matching its code'
run install
export PATH=$HOME/.local/bin:$PATH
[[ $(stat -c %a "$config/ca.pem") == 600 ]] || fail 'ca.pem is not 0600'
health=$(dibs health)
echo "$health"
grep -q 'connected=true' <<< "$health" && grep -q 'read=ok' <<< "$health" || fail 'dibs health'
pass 'dibs health over the private CA'

step 'Step 8: work and a human gate'
project=$work/project
git init -q "$project"
cd "$project"
dibs setup >/dev/null
id=$(dibs create --silent 'Proxy front door check' --acceptance 'The owner answered its gate')
ready=$(dibs ready --limit 1)
echo "$ready"
grep -qF "$id" <<< "$ready" || fail 'dibs ready --limit 1 does not list the new task'
pass 'the invited machine lists one ready task'
gate=$(dibs gate create --type=human --blocks "$id" --json --reason \
  '{"kind":"task","what":"Confirm the proxy front door works","when_where":"Any browser, one minute","steps":["Open the admin page"],"done_when":"The gate is closed"}' |
  jq -r '.id // .gate.id // empty')
[[ -n $gate ]] || fail 'no gate id'
page=$(admin)
grep -qF "<li id=\"$gate\">" <<< "$page" || fail 'the owner page does not list the gate'
pass 'the owner sees the human gate on /admin'
dibs gate resolve "$gate" --reason 'Answered by the front door check'
page=$(admin)
if grep -qF "<li id=\"$gate\">" <<< "$page"; then fail 'the answered gate is still listed'; fi
dibs close "$id" --reason 'Front door check passed'
pass 'gate answered and task closed'
printf '\nProxy front door: all checks passed.\n'
