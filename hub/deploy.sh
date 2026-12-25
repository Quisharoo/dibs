#!/usr/bin/env bash
set -Eeuo pipefail
# A failed check must say which one, or the incident autodeploy files is empty.
trap 'echo "deploy.sh failed at line $LINENO: $BASH_COMMAND (exit $?)" >&2' ERR

usage() {
  echo 'Usage: deploy.sh (deploy|rollback) <full-main-sha> [--enable-public] [--migrate]' >&2
  exit 2
}
[[ $# -ge 2 && $1 =~ ^(deploy|rollback)$ && $2 =~ ^[0-9a-f]{40}$ ]] || usage
mode=$1 sha=$2 option= migrate=0
shift 2
for flag in "$@"; do
  case $flag in
    --enable-public) [[ -z $option ]] || usage; option=$flag ;;
    # Consent to apply pending Beads schema migrations. Migrating is one-way.
    --migrate) (( ! migrate )) || usage; migrate=1 ;;
    *) usage ;;
  esac
done
config="$HOME/.config/beads-hub"
deploy_config="$config/deploy.env"
if [[ $(uname -s) != Linux || ! -f $deploy_config || -L $deploy_config ||
      ! -O $deploy_config || $(stat -c %a "$deploy_config") != 600 ]]; then
  echo 'Requires Linux and an operator-owned, mode 0600 deploy.env.' >&2
  exit 2
fi

# Read literal assignments. This file also serves as a systemd EnvironmentFile.
unset BEADS_EXPECTED_HOST BEADS_FRONT_DOOR BEADS_PUBLIC_URL BEADS_GITHUB_OWNER_ID
unset BEADS_RELEASE_ORIGIN BEADS_SYNC_WINDOWS_UTC BEADS_SYNC_LOCK BEADS_SYNC_UNIT BEADS_DEPLOY_FAILURE_LABELS
unset BEADS_DEPLOY_GNUPGHOME BEADS_DEPLOY_ALLOWED_SIGNERS BEADS_DEPLOY_DEFER_ALERT_SECONDS
while IFS= read -r line || [[ -n $line ]]; do
  case $line in
    ''|\#*) ;;
    BEADS_EXPECTED_HOST=*|BEADS_FRONT_DOOR=*|BEADS_PUBLIC_URL=*|BEADS_GITHUB_OWNER_ID=*|BEADS_RELEASE_ORIGIN=*|\
    BEADS_SYNC_WINDOWS_UTC=*|BEADS_SYNC_LOCK=*|BEADS_SYNC_UNIT=*|BEADS_DEPLOY_FAILURE_LABELS=*|\
    BEADS_DEPLOY_GNUPGHOME=*|BEADS_DEPLOY_ALLOWED_SIGNERS=*|BEADS_DEPLOY_DEFER_ALERT_SECONDS=*)
      key=${line%%=*}
      [[ -z ${!key+x} ]] || { echo 'Duplicate deploy.env setting.' >&2; exit 2; }
      printf -v "$key" '%s' "${line#*=}"
      ;;
    *) echo 'Unknown deploy.env setting.' >&2; exit 2 ;;
  esac
done < "$deploy_config"
dns='[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+'
if [[ ! ${BEADS_EXPECTED_HOST:-} =~ ^$dns$ ]]; then
  echo 'Set BEADS_EXPECTED_HOST to the hub DNS hostname in deploy.env.' >&2
  exit 2
fi
# What terminates TLS in front of the hub (decision 0007). Tailscale Serve is
# the default; proxy is an operator-run reverse proxy such as Caddy.
front_door=${BEADS_FRONT_DOOR:-tailscale}
if [[ ! $front_door =~ ^(tailscale|proxy)$ ]]; then
  echo 'Set BEADS_FRONT_DOOR to tailscale or proxy in deploy.env.' >&2
  exit 2
fi
if [[ $option == --enable-public ]] &&
   [[ ! ${BEADS_PUBLIC_URL:-} =~ ^https://$dns$ ||
      ! ${BEADS_GITHUB_OWNER_ID:-} =~ ^[1-9][0-9]*$ ]]; then
  echo '--enable-public requires a valid BEADS_PUBLIC_URL and BEADS_GITHUB_OWNER_ID in deploy.env.' >&2
  exit 2
fi
if [[ $front_door == tailscale ]]; then
  actual_host=$(tailscale status --json | jq -er .Self.DNSName)
  if [[ ${actual_host%.} != "$BEADS_EXPECTED_HOST" ]]; then
    echo 'Tailscale DNS name does not match deploy.env.' >&2
    exit 2
  fi
elif [[ -e $config/enroll.json ]] &&
     ! jq -e '.approval == "owner-key"' "$config/enroll.json" >/dev/null; then
  # A proxy forwards whatever headers a client sends, so it must never front
  # approvals that trust the Tailscale identity header.
  echo 'BEADS_FRONT_DOOR=proxy requires "approval": "owner-key" in enroll.json.' >&2
  exit 2
fi

# Exit codes say what an unattended caller should do: 75 try again later,
# 3 needs the owner's decision, anything else failed.
check_release_conflicts() {
  local utc lock_status window start end
  for window in ${BEADS_SYNC_WINDOWS_UTC:-}; do
    if [[ ! $window =~ ^([0-2][0-9][0-5][0-9])-([0-2][0-9][0-5][0-9])$ ]]; then
      echo 'Expected BEADS_SYNC_WINDOWS_UTC as space-separated HHMM-HHMM ranges.' >&2
      return 1
    fi
    start=${BASH_REMATCH[1]}
    end=${BASH_REMATCH[2]}
    if (( 10#$start >= 2400 || 10#$end > 2400 || 10#$start >= 10#$end )); then
      echo 'Expected ordered UTC times within one day.' >&2
      return 1
    fi
    utc=$(date -u +%H%M)
    if (( 10#$utc >= 10#$start && 10#$utc < 10#$end )); then
      echo 'Dibs release refused during the configured sync window (UTC).' >&2
      return 75
    fi
  done

  # Use the descriptor form of flock so a file removed after -e stays absent.
  if [[ -e ${BEADS_SYNC_LOCK:-} ]]; then
    if (flock -n -E 75 8) 8<"${BEADS_SYNC_LOCK:-}"; then
      : # The subshell closes the descriptor and releases the lock immediately.
    else
      lock_status=$?
      if (( lock_status == 75 )); then
        echo 'Dibs release refused: conflicting deploy is running.' >&2
      else
        echo 'Dibs release refused: lock probe failed.' >&2
      fi
      return "$lock_status"
    fi
  fi

  if [[ -n ${BEADS_SYNC_UNIT:-} ]] && systemctl --user is-active --quiet "$BEADS_SYNC_UNIT"; then
    echo 'Dibs release refused: conflicting sync is active.' >&2
    return 75
  fi
}

check_release_conflicts
repo=$(git rev-parse --show-toplevel)
origin=$(git -C "$repo" remote get-url origin)
if [[ -z ${BEADS_RELEASE_ORIGIN:-} || $origin != "$BEADS_RELEASE_ORIGIN" ]]; then
  echo 'Set BEADS_RELEASE_ORIGIN to the trusted origin URL and use the matching checkout.' >&2
  exit 2
fi
if [[ $(git -C "$repo" symbolic-ref --quiet --short HEAD) != main ]]; then
  echo 'Run releases from a main checkout.' >&2
  exit 2
fi
git -C "$repo" fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main
if [[ $mode == deploy && $sha != "$(git -C "$repo" rev-parse refs/remotes/origin/main)" ]]; then
  echo 'Deploy requires the current full origin/main SHA.' >&2
  exit 2
fi
git -C "$repo" merge-base --is-ancestor "$sha" refs/remotes/origin/main

root="$HOME/services/beads-hub"
state="$HOME/.local/state/beads-hub"
units="$HOME/.config/systemd/user"
dolt_root="$state/dolt-config"
config_files=(core-tokens gateway-token automation.json)
# The loopback ports this release binds.
ports=(18130 18131 18133 18135)
if [[ -f $config/household.json ]]; then
  config_files+=(household.json household-token)
  ports+=(18136)
fi
if [[ $option == --enable-public ]]; then
  config_files+=(hub.env github-client-secret oauth-signing-key)
  ports+=(18132)
fi

# Check the host before changing anything and name every problem at once, each
# with its fix, so a fresh host fails here and not halfway through activation.
preflight() {
  local problems=() user uid linger tool dir version line local_addr process port pid held foreign
  uid=$(id -u)
  user=$(id -un)
  if [[ $uid == 0 ]]; then
    problems+=('Running as root, and bd serve refuses to run from /root. Fix: create a dedicated non-root user (adduser beads) and set up and deploy the hub as that user.')
  fi
  if ! systemctl --user show-environment >/dev/null 2>&1; then
    problems+=('The systemd user bus is unreachable. Fix: log in as the hub user directly (ssh, or machinectl shell <user>@), not through su or sudo, so XDG_RUNTIME_DIR is set.')
  fi
  linger=$(loginctl show-user "$user" --property=Linger --value 2>/dev/null || :)
  if [[ $linger != yes && ! -e /var/lib/systemd/linger/$user ]]; then
    problems+=("Lingering is off for $user, so hub services stop at logout. Fix: sudo loginctl enable-linger $user")
  fi
  local tools=(curl flock git jq sha256sum tar)
  if [[ $mode == deploy && ! -f $root/releases/$sha/.prepared ]]; then
    tools+=(node npm)
  fi
  if [[ $mode == deploy && -f $config/enroll.json && -s $config/cloud-hook-repos ]]; then
    tools+=(gh)
  fi
  for tool in "${tools[@]}"; do
    command -v "$tool" >/dev/null ||
      problems+=("$tool is not installed or not on PATH. Fix: install it (docs/core-setup.md, What you need).")
  done
  if [[ " ${tools[*]} " == *' node '* ]] && command -v node >/dev/null &&
     ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); if (major < 22 || (major === 22 && minor < 16)) process.exit(1)'; then
    problems+=("Node.js $(node --version) is too old. Fix: install Node.js 22.16 or newer.")
  fi
  if [[ ! -x $root/bin/bd ]]; then
    problems+=("$root/bin/bd is missing or not executable. Fix: install Beads v1.4.0 there (docs/core-setup.md, step 1).")
  else
    version=$("$root/bin/bd" --version 2>/dev/null || :)
    [[ $version =~ ^bd\ version\ 1\.4\.0([[:space:]]|$) ]] ||
      problems+=("$root/bin/bd reports '${version:-nothing}', not bd version 1.4.0. Fix: install Beads v1.4.0 there.")
  fi
  [[ -x $root/bin/dolt ]] ||
    problems+=("$root/bin/dolt is missing or not executable. Fix: install Dolt v2.7.5 there (docs/core-setup.md, step 1).")
  for dir in "$root" "$state" "$units"; do
    while [[ ! -e $dir ]]; do dir=$(dirname "$dir"); done
    [[ -d $dir && -w $dir ]] ||
      problems+=("$dir is not a directory $user can write. Fix: chown it to $user.")
  done
  for file in "${config_files[@]}"; do
    [[ -s $config/$file && $(stat -c %a "$config/$file") == 600 ]] ||
      problems+=("$config/$file is missing, empty or not mode 0600. Fix: write it (docs/core-setup.md, Credentials and config files) and chmod 600 it.")
  done
  # Each port must be free, or held by this hub's own units during a redeploy.
  # A process of another user shows no pid, so it counts as foreign.
  if command -v ss >/dev/null; then
    while read -r _ _ _ local_addr _ process; do
      port=${local_addr##*:}
      [[ " ${ports[*]} " == *" $port "* ]] || continue
      held=0 foreign=0
      for pid in $(grep -oE 'pid=[0-9]+' <<<"$process" | cut -d= -f2 || :); do
        held=1
        grep -qs beads-hub "${BEADS_PREFLIGHT_PROC:-/proc}/$pid/cgroup" || foreign=1
      done
      if (( ! held || foreign )); then
        problems+=("Port $port is held by another program${process:+ ($process)}. Fix: stop or move it; the hub binds 127.0.0.1:$port.")
      fi
    done < <(ss -Hltnp 2>/dev/null || :)
  else
    echo 'Preflight: ss is not installed, so the hub ports were not checked. Install iproute2 to check them.' >&2
  fi
  if (( ${#problems[@]} )); then
    for line in "${problems[@]}"; do echo "Preflight: $line" >&2; done
    echo "Preflight found ${#problems[@]} problem(s). Nothing was changed." >&2
    return 1
  fi
}
preflight || exit 2
install -d -m 700 "$root/releases" "$state/dolt" "$state/workspace" "$state/oauth" "$dolt_root" "$units"
exec 9>"$root/deploy.lock"
flock -n 9 || {
  echo "Dibs release refused: another deploy holds $root/deploy.lock; the next run retries." >&2
  exit 75
}
umask 077

[[ $("$root/bin/bd" --version) =~ ^bd\ version\ 1\.4\.0([[:space:]]|$) ]]
# Beads sends anonymous usage metrics unless told not to, as clients are told
# at install. The hub host runs the stock bd in deploy, reclaim and spaces.
(cd "$HOME" && "$root/bin/bd" metrics off >/dev/null)
# Dolt can append update notices to stdout, which breaks the exact version check.
DOLT_ROOT_PATH="$dolt_root" "$root/bin/dolt" config --global --add versioncheck.disabled true >/dev/null
DOLT_ROOT_PATH="$dolt_root" "$root/bin/dolt" config --global --add metrics.disabled true >/dev/null
[[ $(DOLT_ROOT_PATH="$dolt_root" "$root/bin/dolt" version 2>/dev/null) == 'dolt version 2.7.5' ]]

release="$root/releases/$sha"
stage=$(mktemp -d "$root/releases/.stage.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
signing=()
if [[ $mode == deploy && -f $config/enroll.json ]]; then
  key="$config/installer-signing.pem"
  if [[ -e $key || -L $key || -f $root/current/installer-proof.json ]]; then
    if [[ ! -f $key || -L $key || ! -O $key || $(stat -c %a "$key") != 600 ]]; then
      echo 'Missing or unsafe installer-signing.pem. Restore the operator-owned mode 0600 key.' >&2
      exit 2
    fi
    signing=("$key")
    # Serve proofs from the existing hub before migrating any consumers.
    if [[ -d $root/current && ! -f $root/current/installer-proof.json ]]; then
      signing+=(--stage)
    fi
  fi
fi
if [[ $mode == deploy ]]; then
  if [[ ! -f $release/.prepared ]]; then
    node_path=$(realpath "$(command -v node)")
    "$node_path" -e 'const [major, minor] = process.versions.node.split(".").map(Number); if (major < 22 || (major === 22 && minor < 16)) process.exit(1)'
    mkdir "$stage/release"
    git -C "$repo" archive "$sha" hub ops scripts docs/client.md | tar -xf - -C "$stage/release"
    (
      cd "$stage/release"
      npm ci --prefix hub --omit=dev --ignore-scripts --no-audit --no-fund
      "$node_path" --test hub/*.spec.js
      enroll=()
      [[ ! -f $config/enroll.json ]] || enroll=("$config/enroll.json")
      # The served installer names the hub's approval mode, so pin that copy.
      "$node_path" scripts/refresh-installer.js "${enroll[@]}" "${signing[@]}" > installer.sha256
      bash hub/prepare-core.sh "$stage/release" "$stage"
      ln -s "$node_path" node
      touch .prepared
    )
    if [[ -d $release ]]; then
      # Replace a directory left by an earlier failed preparation.
      [[ ! -f $release/.prepared ]]
      mv -T "$release" "$stage/incomplete"
    fi
    mv -T "$stage/release" "$release"
  fi
fi
[[ -f $release/.prepared ]]
# A policy refuses settings its release does not know, and a hub that cannot
# read its policy refuses every write. So the target reads the live files first.
if [[ -f $release/hub/policy.js ]] && ! "$release/node" --input-type=module -e '
  import { readdirSync } from "node:fs";
  import { join } from "node:path";
  import { pathToFileURL } from "node:url";
  const [release, config] = process.argv.slice(1);
  const { loadPolicy, policyPath } = await import(pathToFileURL(join(release, "hub/policy.js")));
  // A release without policyPath reads only the work policy.
  const files = loadPolicy ? readdirSync(config).filter((name) =>
    name === "policy.json" || (policyPath && /^space-.+-policy[.]json$/.test(name))) : [];
  let refused = 0;
  for (const name of files) {
    try {
      await loadPolicy(join(config, name));
    } catch (error) {
      refused = 1;
      const why = error.issues?.map((issue) =>
        [...issue.path, ...(issue.keys ?? [])].join(".") + " (" + issue.code + ")").join(", ");
      console.error(join(config, name) + ": " + (why || error.message));
    }
  }
  process.exit(refused);
' "$release" "$config"; then
  echo "Release $sha cannot read the policy above and would refuse every write. Nothing was switched." >&2
  echo 'Fix: back up the file, remove the settings that release does not know, then rerun.' >&2
  exit 2
fi
if [[ $mode == deploy && -f $config/enroll.json ]]; then
  if (( ${#signing[@]} )) || [[ -e $release/installer-proof.json ]]; then
    # A deferred release must still match the active signing configuration.
    if [[ ! -s $release/installer-proof.json || ! -f $key ]] ||
       ! "$release/node" --input-type=module -e '
         import { createPrivateKey } from "node:crypto";
         import { readFileSync } from "node:fs";
         import { pathToFileURL } from "node:url";
         const [release, key] = process.argv.slice(1);
         const { publicPin, installerProof } = await import(pathToFileURL(release + "/hub/installer-proof.js"));
         const proof = installerProof(pathToFileURL(release + "/installer-proof.json"));
         if (proof.signer !== publicPin(createPrivateKey(readFileSync(key))) ||
             proof.digest !== readFileSync(release + "/installer.sha256", "utf8").trim()) process.exit(1);
       ' "$release" "$key"; then
      echo 'Installer signing configuration differs from the prepared release. Prepare a newer commit.' >&2
      exit 2
    fi
  fi
  installer_sha=$(< "$release/installer.sha256")
  [[ $installer_sha =~ ^[a-f0-9]{64}$ ]]
  # Older releases render one installer for every mode and record none.
  if [[ -f $release/installer.approval ]] &&
     [[ $(< "$release/installer.approval") != "$(jq -r '.approval // "tailscale"' "$config/enroll.json")" ]]; then
    echo 'enroll.json approval changed since this release was prepared, so its pinned installer is stale. Deploy a newer commit.' >&2
    exit 2
  fi
  consumers="$config/cloud-hook-repos"
  [[ -f $consumers ]] || {
    echo 'List cloud hook consumers (owner/repo per line) in cloud-hook-repos. Use an empty file for none.' >&2
    exit 1
  }
  "$release/node" "$release/scripts/beads-agent-setup.js" print-cloud-hook > "$stage/expected-hook"
  # Give ops-sync the trusted output for this exact release, outside the PR.
  install -m 600 "$stage/expected-hook" "$release/expected-hook"
  # The previous auto-deployer still reads the shared paths during rollout.
  report=${BEADS_HOOK_REPORT:-$root}
  rm -f -- "$report/stale-hooks" "$report/expected-hook"
  stale=()
  while IFS= read -r consumer || [[ -n $consumer ]]; do
    [[ $consumer =~ ^[a-zA-Z0-9_-]+/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$ ]] || {
      echo 'Invalid owner/repo in cloud-hook-repos.' >&2
      exit 1
    }
    gh api -H 'Accept: application/vnd.github.raw+json' \
      "repos/$consumer/contents/.claude/hooks/beads-cloud.py?ref=main" </dev/null > "$stage/current-hook"
    cmp -s "$stage/expected-hook" "$stage/current-hook" || {
      echo "Stale cloud hook in $consumer. Land the generated .claude/hooks/beads-cloud.py before deploying." >&2
      stale+=("$consumer")
    }
  done < "$consumers"
  if (( ${#stale[@]} )); then
    install -m 600 "$stage/expected-hook" "$report/expected-hook"
    printf '%s\n' "${stale[@]}" > "$report/stale-hooks"
    exit 75
  fi
fi
prior=
if [[ -L $root/current ]]; then
  prior=$(readlink "$root/current")
  [[ $prior =~ ^releases/[0-9a-f]{40}$ && -f $root/$prior/.prepared ]]
else
  [[ ! -e $root/current ]]
fi

# The release that sets the Dolt root password. A rollback to a release older
# than the helper uses the one in the release it replaces.
dolt_root_helper=
for candidate in "$release" ${prior:+"$root/$prior"}; do
  if [[ -f $candidate/hub/dolt-root.sh ]]; then dolt_root_helper=$candidate/hub/dolt-root.sh; break; fi
done
ensure_dolt_root() {
  if [[ -n $dolt_root_helper ]]; then
    bash "$dolt_root_helper" ensure
  else
    echo 'Neither release ships hub/dolt-root.sh; the Dolt root password was not checked.' >&2
  fi
}
# A credential saved by an interrupted earlier deploy must reach root before the
# pinned Beads, which presents it, reads the database below. A first deploy has
# none yet and sets it only after restarting Dolt, so running services keep
# their connections until activation restarts them.
if [[ -n $prior && ( -e $config/dolt-credentials || -L $config/dolt-credentials ) ]]; then
  ensure_dolt_root
fi

# Each Beads database the hub serves. The stock binary reads it to learn
# whether the pinned Beads version has schema migrations pending.
workspaces=()
for space in workspace household; do
  if [[ -f $state/$space/.beads/metadata.json ]]; then workspaces+=("$state/$space"); fi
done
pending=()
if [[ $mode == deploy && -n $prior ]]; then
  for space in "${workspaces[@]}"; do
    if ! "$root/bin/bd" -C "$space" list --limit 1 --json >/dev/null 2>"$stage/schema.err"; then
      if grep -q 'schema migration(s) pending' "$stage/schema.err"; then
        pending+=("$space")
      else
        cat "$stage/schema.err" >&2
        echo "Could not read $space with the pinned Beads before deploying. Nothing was switched." >&2
        exit 1
      fi
    fi
  done
fi
if (( ${#pending[@]} && ! migrate )); then
  printf 'Beads schema migrations are pending in: %s\n' "${pending[*]}" >&2
  echo 'Migrating is one-way: after it, the previous release cannot serve these databases.' >&2
  echo 'Nothing was switched. Rerun with --migrate; the deploy takes a backup, then migrates.' >&2
  exit 3
fi

services=(beads-hub-dolt.service beads-hub-core.service beads-hub-automation.service)
public_unit=beads-hub-public.service
backup_unit=beads-hub-backup.service
timer=beads-hub-backup.timer
all_units=(beads-hub.slice "${services[@]}" "$public_unit" "$backup_unit" "$timer")
# Each is a .timer and the .service it starts. Older releases may lack some.
jobs=(beads-hub-reclaim beads-hub-handoff-wake beads-hub-ops-sync beads-hub-weekly)
# Auto-deploy runs this script, so a deploy never stops it, only (re)enables it.
autodeploy=beads-hub-autodeploy
# No release ships these any more. A deploy stops them and removes their files.
retired_units=(beads-hub-telegram.service beads-hub-digest.timer beads-hub-digest.service
  beads-hub-activity-feed.timer beads-hub-activity-feed.service
  beads-hub-gate-alerts.timer beads-hub-gate-alerts.service)
release_units=("${retired_units[@]}" "${jobs[@]/%/.timer}" "${jobs[@]/%/.service}" beads-hub-household.service beads-hub-space@.service
  "$autodeploy.timer" "$autodeploy.service")
prior_public_active=0
prior_public_enabled=0
if [[ -n $prior ]]; then
  if systemctl --user is-active --quiet "$public_unit"; then prior_public_active=1; fi
  if systemctl --user is-enabled --quiet "$public_unit"; then prior_public_enabled=1; fi
fi

# Start Dolt and wait until it accepts connections. Core and household refuse
# to start against an unreachable Dolt, so nothing else starts before this.
start_dolt() {
  systemctl --user restart beads-hub-dolt.service || return
  for _ in {1..30}; do
    if (echo > /dev/tcp/127.0.0.1/18130) 2>/dev/null; then return 0; fi
    sleep 1
  done
  echo 'Dolt did not accept connections on 127.0.0.1:18130 within 30 seconds.' >&2
  return 1
}

restore_prior() {
  switch_release "$prior" || return
  systemctl --user reset-failed "${services[@]}" beads-hub-household.service 2>/dev/null || true
  start_dolt || return
  systemctl --user start "${services[@]}" "$timer" || return
  if [[ -f $units/beads-hub-household.service ]]; then
    systemctl --user start beads-hub-household.service || return
  fi
  start_jobs || return
  start_autodeploy || return
  if (( prior_public_enabled )); then
    systemctl --user enable "$public_unit" || return
  else
    systemctl --user disable "$public_unit" || return
  fi
  if (( prior_public_active )); then
    systemctl --user start "$public_unit" || return
  fi
}

switch_release() {
  local target=$1 unit
  for unit in "${all_units[@]}"; do
    install -m 644 "$root/$target/hub/units/$unit" "$units/$unit" || return
  done
  for unit in "${release_units[@]}"; do
    if [[ -f $root/$target/hub/units/$unit ]]; then
      install -m 644 "$root/$target/hub/units/$unit" "$units/$unit" || return
    else
      if [[ $unit == *.timer && -f $units/$unit ]]; then
        systemctl --user disable "$unit" || return
      fi
      rm -f -- "$units/$unit" || return
    fi
  done
  ln -sf "$target" "$stage/current" || return
  mv -Tf "$stage/current" "$root/current" || return
  systemctl --user daemon-reload
}

stop_jobs() {
  local job unit
  for job in "${jobs[@]}"; do
    [[ -f $units/$job.timer ]] || continue
    systemctl --user disable --now "$job.timer" || return
    # Let running oneshots finish unless they could hold the old schema open.
    if (( ${#pending[@]} )); then
      systemctl --user stop "$job.service" || return
    fi
  done
  for unit in "${retired_units[@]}"; do
    [[ -f $units/$unit ]] || continue
    systemctl --user disable --now "$unit" || return
    systemctl --user reset-failed "$unit" 2>/dev/null || true
  done
}

# A timer names the configuration its job needs as ConditionPathExists lines.
# Until every such file exists the timer stays off, so a default install
# schedules only what works unconfigured, and removing the file turns the job
# off again at the next deploy.
job_configured() {
  local path
  while IFS= read -r path; do
    [[ -e ${path//%h/$HOME} ]] || return 1
  done < <(sed -n 's/^ConditionPathExists=//p' "$units/$1.timer")
}

start_jobs() {
  local job
  for job in "${jobs[@]}"; do
    [[ -f $units/$job.timer ]] || continue
    job_configured "$job" || continue
    systemctl --user enable --now "$job.timer" || return
    systemctl --user is-active --quiet "$job.timer" || return
  done
}

# Auto-deploy only ever deploys signed commits, so without trusted signers it
# stays off. A deploy never stops a running one: it runs this script.
start_autodeploy() {
  [[ -f $units/$autodeploy.timer ]] || return 0
  [[ -n ${BEADS_DEPLOY_GNUPGHOME:-}${BEADS_DEPLOY_ALLOWED_SIGNERS:-} ]] || return 0
  systemctl --user enable --now "$autodeploy.timer"
}

rollback_activation() {
  local status=$?
  trap - EXIT
  if (( status != 0 )); then
    echo 'Activation failed. Restoring the previous release.' >&2
    stop_jobs || true
    systemctl --user stop "$timer" "$backup_unit" "$public_unit" "${services[@]}" || true
    if (( migrated )); then
      echo 'Schema migrations were applied, so the previous release cannot serve the databases.' >&2
      echo 'Fix forward, or restore the backup the deploy took just before migrating.' >&2
    elif [[ -n $prior ]]; then
      if ! restore_prior; then
        echo 'Previous release could not be restarted. Inspect systemd.' >&2
      fi
    else
      systemctl --user disable "$timer" "$public_unit" "${services[@]}" || true
      for unit in "${all_units[@]}" "${release_units[@]}"; do rm -f -- "$units/$unit"; done
      rm -f -- "$root/current"
      systemctl --user daemon-reload
    fi
  fi
  rm -rf -- "$stage"
  exit "$status"
}
# Recheck after preparing a release so activation cannot knowingly start in a
# sync window or during a conflicting deploy that began while preparing.
check_release_conflicts
for unit in "${all_units[@]}"; do [[ -f $release/hub/units/$unit ]]; done
migrated=0
trap rollback_activation EXIT

# Stop the timer while its installed unit files still exist; the target release
# may not ship them.
stop_jobs
switch_release "releases/$sha"
systemctl --user stop "$timer" "$backup_unit"
if [[ $option != --enable-public ]]; then
  systemctl --user disable --now "$public_unit"
fi
if (( ${#pending[@]} )); then
  # Nothing may hold the old schema open while it migrates.
  systemctl --user stop "${services[@]:1}"
  if [[ -f $units/beads-hub-household.service ]]; then
    systemctl --user stop beads-hub-household.service
  fi
fi
start_dolt
ensure_dolt_root
if (( ${#pending[@]} )); then
  systemctl --user start "$backup_unit"
  migrated=1
  for space in "${pending[@]}"; do
    BD_ALLOW_REMOTE_MIGRATE=1 "$root/bin/bd" -C "$space" migrate schema --force
  done
  if [[ -f $units/beads-hub-household.service ]]; then
    systemctl --user start beads-hub-household.service
  fi
fi
if [[ ! -f $state/workspace/.beads/metadata.json ]]; then
  (
    cd "$state/workspace"
    git init -q
    # ensure_dolt_root has just set root's password, and bd init reads no
    # credentials file, so hand it the saved one.
    init=("$root/bin/bd")
    if [[ -n $dolt_root_helper ]]; then init=(bash "$dolt_root_helper" with-password "$root/bin/bd"); fi
    read -r work_prefix < "$release/hub/work-prefix"
    "${init[@]}" init --server --external --server-port 18130 --skip-hooks --skip-agents \
      --prefix "$work_prefix" --database beads_hub
  )
fi
(
  export DOLT_ROOT_PATH="$dolt_root"
  "$root/bin/dolt" config --global --add user.name "Beads Hub Operator"
  "$root/bin/dolt" config --global --add user.email "beads-hub@localhost"
)
systemctl --user restart "${services[@]:1}" "$timer"
for unit in "${services[@]}" "$timer"; do systemctl --user is-active --quiet "$unit"; done
# Keep the bearer out of argv and require a real database read.
{
  printf 'header = "Authorization: Bearer %s"\n' "$(< "$config/gateway-token")"
} | curl --config - --retry 5 --retry-connrefused --retry-delay 1 -fsS \
  'http://127.0.0.1:18131/v0/beads/ready?limit=1' >/dev/null
if [[ $option == --enable-public ]]; then
  systemctl --user restart "$public_unit"
  curl --retry 5 --retry-connrefused --retry-delay 1 -fsS \
    'http://127.0.0.1:18132/.well-known/oauth-authorization-server' >/dev/null
  systemctl --user enable "$public_unit"
fi
# Node can still be binding its socket when the core becomes ready.
automation_status=$(curl --retry 5 --retry-connrefused --retry-delay 1 -sS -o /dev/null -w '%{http_code}' -X POST \
  'http://127.0.0.1:18133/tools/ready')
[[ $automation_status == 401 ]]
# Only older rollback targets lack the enrollment listener. Every new
# deployment with enrollment configured must pass both probes.
if [[ -f $config/enroll.json && ( $mode == deploy || -f $release/hub/enroll.js ) ]]; then
  curl -fsS http://127.0.0.1:18135/install | bash -n
  if [[ $mode == deploy ]]; then
    curl -fsS http://127.0.0.1:18135/install/v2 -o "$stage/installer"
    printf '%s  %s\n' "$installer_sha" "$stage/installer" | sha256sum --check
    if [[ -s $release/installer-proof.json ]]; then
      curl -fsS "http://127.0.0.1:18135/install/v2?nonce=$(printf %064d 0)" -o "$stage/proof"
      jq -erj '.installer' "$stage/proof" | cmp - "$stage/installer"
    fi
  fi
  [[ $(curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:18135/v0/beads/context) == 401 ]]
fi
if [[ -f $config/household.json && ( -f $release/hub/item-tools.js || -f $release/hub/items.js || -f $release/hub/household.js ) ]]; then
  systemctl --user is-active --quiet beads-hub-household.service
  {
    printf 'header = "Authorization: Bearer %s"\n' "$(< "$config/household-token")"
  } | curl --config - --retry 5 --retry-connrefused --retry-delay 1 -fsS \
    'http://127.0.0.1:18136/v0/beads/ready?limit=1' >/dev/null
  # Older rollback targets still serve the dedicated routes.
  expected=401
  if [[ -f $release/hub/item-tools.js ]]; then expected=404; fi
  [[ $(curl -sS -X POST -o /dev/null -w '%{http_code}' http://127.0.0.1:18133/household/tools/list_items) == "$expected" ]]
  [[ $(curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:18133/household/mcp) == "$expected" ]]
fi
if [[ -f $units/beads-hub-reclaim.timer ]]; then
  {
    printf 'header = "Authorization: Bearer %s"\n' "$(< "$config/gateway-token")"
  } | curl --config - -fsS 'http://127.0.0.1:18131/v0/beads/context' |
    jq -e '.capabilities | index("issues.heartbeat") != null' >/dev/null
fi
systemctl --user start "$backup_unit"
systemctl --user enable "${services[@]}" "$timer"
start_jobs
start_autodeploy
printf '%s\n' "$sha" > "$stage/deployed"
mv -Tf "$stage/deployed" "$root/deployed"
# Autodeploy pipes this script to bash. Use the activated release's helper.
# Older rollback targets may predate pruning.
if [[ $mode == deploy || -f $release/hub/prune-releases.sh ]]; then
  bash "$release/hub/prune-releases.sh" "$root" 10 "$sha" ${prior:+"$prior"} ||
    echo 'Could not prune old releases; disk use will grow.' >&2
fi
printf 'Dibs release %s active\n' "$sha"
