#!/bin/bash
# Non-container fallback only. Skip this script when dispatch.json sets container.
# One-time setup on the dispatch Mac (hub-vhugs). Run as the operator:
#   sudo ops/install-dispatch-user.sh "$USER" "$(command -v node)"
# Creates a hidden user that runs dispatch workers and holds none of the
# operator's credentials, a group both users share, a work folder for the
# checkouts and a sudo rule that lets the operator start workers as that user.
# Safe to run again.
set -euo pipefail
name=_dibsworker
group=dibs-dispatch
home=/Users/$name
work=/Users/Shared/dibs-dispatch
rule=/etc/sudoers.d/dibs-dispatch

[[ $(uname) == Darwin && $EUID == 0 ]] || { echo "Run with sudo on the dispatch Mac." >&2; exit 2; }
operator=${1:?Usage: sudo $0 <operator user> [node binary]}
id "$operator" >/dev/null
[[ $operator != root && $operator != "$name" ]] || { echo "Name the operator, not root." >&2; exit 2; }

if ! dscl . -read "/Groups/$group" >/dev/null 2>&1; then
  dseditgroup -o create -r "Dibs dispatch" "$group"
fi
gid=$(dscl . -read "/Groups/$group" PrimaryGroupID | awk '{print $2}')

if ! dscl . -read "/Users/$name" >/dev/null 2>&1; then
  used=$(dscl . -list /Users UniqueID | awk '{print $2}')
  uid=
  for candidate in $(seq 450 499); do
    if ! grep -qx "$candidate" <<<"$used"; then uid=$candidate; break; fi
  done
  [[ -n $uid ]] || { echo "No free UniqueID in 450-499." >&2; exit 1; }
  dscl . -create "/Users/$name"
  dscl . -create "/Users/$name" UniqueID "$uid"
  dscl . -create "/Users/$name" PrimaryGroupID "$gid"
  dscl . -create "/Users/$name" UserShell /usr/bin/false
  dscl . -create "/Users/$name" RealName "Dibs dispatch worker"
  dscl . -create "/Users/$name" NFSHomeDirectory "$home"
  dscl . -create "/Users/$name" Password '*'
  dscl . -create "/Users/$name" IsHidden 1
fi
install -d -m 700 -o "$name" -g "$gid" "$home"
dseditgroup -o edit -a "$operator" -t user "$group"
dseditgroup -o edit -a "$name" -t user "$group"

# Both users must read and write every checkout, whoever created the file.
# The inherited ACL entry does that regardless of each process's umask.
install -d -m 770 -o "$operator" -g "$gid" "$work"
chmod -N "$work"
chmod +a "group:$group allow read,write,execute,append,delete,delete_child,readattr,writeattr,readextattr,writeextattr,readsecurity,file_inherit,directory_inherit" "$work"

# The operator's home is world-readable by default on macOS. Deny the worker
# it outright (an ACL deny is checked before the mode bits).
deny="user:$name deny list,search,readattr,readextattr,readsecurity"
acl=$(ls -led "/Users/$operator")
if [[ $acl != *"user:$name deny"* ]]; then
  chmod +a "$deny" "/Users/$operator"
fi

# The worker cannot reach a Node installed in the operator's home, so give it a
# copy of the operator's current one (ops/dispatch.py WORKER_NODE).
node=${2:-$(sudo -u "$operator" -H /bin/zsh -lc 'command -v node' || true)}
[[ -x $node ]] || { echo "Pass the operator's node binary as the second argument." >&2; exit 1; }
prefix=$(cd "$(dirname "$(realpath "$node")")/.." && pwd)
rm -rf /usr/local/lib/dibs-node
mkdir -p /usr/local/lib
ditto "$prefix" /usr/local/lib/dibs-node
chown -R root:wheel /usr/local/lib/dibs-node
/usr/local/lib/dibs-node/bin/node --version

tmp=$(mktemp)
printf '%s ALL=(%s) NOPASSWD: /usr/bin/env\n' "$operator" "$name" > "$tmp"
visudo -cqf "$tmp"
install -m 440 -o root -g wheel "$tmp" "$rule"
rm -f "$tmp"
grep -Eq '^[#@]includedir /(private/)?etc/sudoers.d' /etc/sudoers || { echo "/etc/sudoers does not include sudoers.d." >&2; exit 1; }

# The worker must not reach the operator's home (credentials live there).
if sudo -n -u "$name" /usr/bin/env /bin/ls "/Users/$operator" >/dev/null 2>&1; then
  echo "Check failed: $name can list /Users/$operator." >&2
  exit 1
fi
sudo -n -u "$operator" sudo -n -u "$name" /usr/bin/env /usr/bin/true

cat <<EOF
Done. Next, sign the worker in to Codex (opens a device code; uses only model access):
  sudo -u $name -H /usr/bin/env HOME=$home $(command -v codex || echo /opt/homebrew/bin/codex) login --device-auth
For the non-container fallback only, omit "container" and add to ~$operator/.config/beads-hub/dispatch.json:
  "worker_user": {"name": "$name", "home": "$home", "work_root": "$work"}
EOF
