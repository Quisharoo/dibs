#!/usr/bin/env bash
# Deploy beads-hub main whenever it moves, so a merge is the only decision.
# deploy.sh checks, health-checks and restores the previous release on its own;
# this decides when to run it and where an outcome that needs someone goes:
# a failure becomes a bead for agents, a schema migration a gate for the owner.
set -euo pipefail

repo=${BEADS_HUB_REPO:-$HOME/code/beads-hub}
root=${BEADS_HUB_ROOT:-$HOME/services/beads-hub}
bdh=${BEADS_HUB_BDH:-$HOME/.local/bin/bdh}
held="$root/autodeploy.held"
# "<sha> <first deferral epoch> [filed]": a deferral that never clears is a failure.
deferred="$root/autodeploy.deferred"
defer_limit=${BEADS_DEPLOY_DEFER_ALERT_SECONDS:-3600}
# Labels route a failed deploy to whoever watches them; set in deploy.env.
labels=${BEADS_DEPLOY_FAILURE_LABELS:-ops}

sync_script=$(cd "$(dirname "$0")" && pwd)/../ops/sync.py
cd "$repo"
git fetch -q --no-tags origin +refs/heads/main:refs/remotes/origin/main
sha=$(git rev-parse refs/remotes/origin/main)
# One receipt per active condition. Retry reconciliation on the next timer
# tick if the gateway was still restarting when deploy.sh returned.
recover() {
  local file id record revision reason="Verified hub deployment $sha"
  for file in "$root"/autodeploy.incident.*; do
    [[ -f $file ]] || continue
    read -r id < "$file"
    record=$("$bdh" show "$id" --json)
    revision=$(jq -er '.[0].revision' <<<"$record")
    if ! jq -e '.[0].status == "closed"' <<<"$record" >/dev/null; then
      if jq -e '.[0].assignee | length > 0' <<<"$record" >/dev/null; then
        "$bdh" update "$id" --if-revision "$revision" --append-notes "$reason"
      else
        "$bdh" close "$id" --if-revision "$revision" --reason "$reason"
      fi
    fi
    rm -f -- "$file"
  done
}
if [[ $sha == "$(cat "$root/deployed" 2>/dev/null)" ]]; then recover; exit 0; fi
[[ $sha != "$(cat "$held" 2>/dev/null)" ]] || exit 0

gh=${BEADS_HUB_GH:-gh}
hook_path=.claude/hooks/beads-cloud.py

# Open one PR per hook change that brings a consumer's cloud hook up to date, with
# auto-merge, so a client change never waits on a hand-made companion PR.
land_hook() {
  local consumer=$1 branch="beads-hub/cloud-hook-${sha:0:12}" base old url number
  local expected open head blob
  expected=$(git hash-object --no-filters "$verify/expected-hook") || return 1
  base=$("$gh" api "repos/$consumer/git/ref/heads/main" -q .object.sha) || return 1
  old=$("$gh" api "repos/$consumer/contents/$hook_path?ref=$base" -q .sha) || return 1
  [[ $old != "$expected" ]] || return 0
  # Only supersede our own generated PRs in this repo, never forks or newer work.
  open=$("$gh" pr list -R "$consumer" --base main --state open --author @me \
    --limit 1000 \
    --json number,headRefName,headRefOid,isCrossRepository,title,body | jq -r '
      .[] | select(.isCrossRepository == false)
      | (.headRefName | capture("^beads-hub/cloud-hook-(?<sha>[a-f0-9]{12})$").sha) as $sha
      | select(.title == ("chore(beads): refresh cloud hook for beads-hub " + $sha)
          and (.body | startswith("Opened by beads-hub auto-deploy: release " + $sha)))
      | [.number, .headRefOid] | @tsv') || return 1
  while read -r number head; do
    [[ -n $number ]] || continue
    blob=$("$gh" api "repos/$consumer/contents/$hook_path?ref=$head" -q .sha) || return 1
    [[ $blob == "$expected" ]] || continue
    # Run ops-sync recovery on this tick, even between its scheduled runs.
    echo "Waiting for cloud hook PR $consumer#$number."
    python3 "$sync_script" --apply --finish-hook "$consumer" "$number" "$head" || return 1
    return 0
  done <<< "$open"
  [[ $("$gh" pr list -R "$consumer" --head "$branch" --state all --json number -q length) == 0 ]] || return 0
  "$gh" api -X POST "repos/$consumer/git/refs" -f "ref=refs/heads/$branch" -f "sha=$base" >/dev/null || return 1
  "$gh" api -X PUT "repos/$consumer/contents/$hook_path" -f "branch=$branch" ${old:+-f "sha=$old"} \
    -f "message=chore(beads): refresh cloud hook for beads-hub ${sha:0:12}" \
    -f "content=$(base64 < "$verify/expected-hook" | tr -d '\n')" >/dev/null || return 1
  url=$("$gh" pr create -R "$consumer" --head "$branch" --base main \
    --title "chore(beads): refresh cloud hook for beads-hub ${sha:0:12}" \
    --body "Opened by beads-hub auto-deploy: release $sha changes the cloud hook, and the hub deploys once this matches.") || return 1
  echo "$url"
  number=${url##*/}
  [[ $number =~ ^[0-9]+$ ]] || return 1
  while read -r old _; do
    [[ -n $old ]] || continue
    (( old < number )) || continue
    "$gh" pr close -R "$consumer" "$old" || echo "Could not close $consumer#$old." >&2
  done <<< "$open"
  "$gh" pr merge -R "$consumer" "$branch" --auto --squash
}

incident() {
  local file="$root/autodeploy.incident.$1" id record
  if [[ -s $file ]]; then
    read -r id < "$file"
    record=$("$bdh" show "$id" --json)
    if [[ $(jq -er '.[0].status' <<<"$record") != closed ]]; then
      "$bdh" update "$id" --append-notes "Still blocked on $sha. $3"
      return
    fi
  fi
  # Every bead names its project (policy.json projects); the hub's own is this repo.
  id=$("$bdh" create "$2" -p 2 -l "$labels,repo:beads-hub" --external-ref "beads-hub:deploy:$sha:$1" --silent -d "$3" \
    --acceptance "$4")
  [[ -n $id ]] || return 1
  printf '%s\n' "$id" > "$file"
}

hold() {
  incident "$@"
  printf '%s\n' "$sha" > "$held"
}

# Only a commit signed by a key the operator trusts runs unattended. The
# operator names those keys in deploy.env (see docs/beads-hub.md): a GnuPG home
# (GitHub signs its merges with GPG) and/or an SSH allowed-signers file.
fix="Set BEADS_DEPLOY_GNUPGHOME (a mode 0700 GnuPG home holding the trusted public keys) or BEADS_DEPLOY_ALLOWED_SIGNERS (an SSH allowed-signers file) in deploy.env, operator-owned and not writable by others, then rm $held."
gnupg=${BEADS_DEPLOY_GNUPGHOME:-} signers=${BEADS_DEPLOY_ALLOWED_SIGNERS:-}
# An absolute, operator-owned path that only the operator can change.
trusted() {
  local path=$1 type=$2 mode
  [[ $path == /* && ! -L $path && -O $path ]] || return 1
  [[ $type == dir && -d $path || $type == file && -f $path ]] || return 1
  mode=$(stat -c %a "$path" 2>/dev/null || stat -f %Lp "$path") || return 1
  (( (8#$mode & 8#022) == 0 ))
}
if [[ -z $gnupg && -z $signers ]]; then
  echo "Auto-deploy refused $sha: no commit signers are configured. $fix" >&2
  hold signers "Hub auto-deploy is off: no commit signers configured" \
    "autodeploy.sh deploys only signed commits and found no trusted signers. $fix" \
    "The hub runs a release of main deployed from a verified commit."
  exit 1
fi
if { [[ -n $gnupg ]] && ! trusted "$gnupg" dir; } || { [[ -n $signers ]] && ! trusted "$signers" file; }; then
  echo "Auto-deploy refused $sha: a configured signer path is missing, a link, someone else's or writable by others. $fix" >&2
  hold signers "Hub auto-deploy is off: commit signers are not trustworthy" \
    "A signer path in deploy.env is missing, a link, someone else's or writable by others, so it cannot vouch for main. $fix" \
    "The hub runs a release of main deployed from a verified commit."
  exit 1
fi
verify=$(mktemp -d)
trap 'rm -rf -- "$verify"' EXIT
# Never fall back to the operator's own keyring or SSH configuration.
if ! GNUPGHOME=${gnupg:-$verify} git -c gpg.ssh.allowedSignersFile="${signers:-/dev/null}" \
     verify-commit "$sha" >"$verify/log" 2>&1; then
  cat -- "$verify/log" >&2
  echo "Auto-deploy refused $sha: its signature is missing or not from a trusted key." >&2
  hold signature "Hub auto-deploy refused unverified commit ${sha:0:12}" \
    "origin/main is at $sha, which is not signed by a key in the configured signers. Nothing was deployed. Check who pushed it; if it is trusted, deploy it by hand (docs/beads-hub.md). $(tail -n 5 "$verify/log")" \
    "main is at a verified commit and the hub runs it."
  exit 1
fi

# A verified merge that changes nothing the running hub reads (prose, CI) is
# recorded as deployed without a restart: every restart drops the client calls
# in flight (hub-ioq4p). docs/client.md is served by /join, so it deploys.
deployed=$(cat "$root/deployed" 2>/dev/null || :)
if [[ $deployed =~ ^[0-9a-f]{40}$ ]] && git merge-base --is-ancestor "$deployed" "$sha" 2>/dev/null; then
  changed=$(git diff --name-only "$deployed" "$sha")
  runtime=$(grep -v -E '^(docs/.+\.md|[A-Za-z_]+\.md|LICENSE|\.github/.+)$' <<<"$changed" | grep . || :)
  if [[ -z $runtime ]] && ! grep -qx 'docs/client.md' <<<"$changed"; then
    printf '%s\n' "$sha" > "$root/deployed.tmp"
    mv -f -- "$root/deployed.tmp" "$root/deployed"
    rm -f -- "$held" "$deferred"
    echo "Recorded $sha as deployed without a restart: it changes no runtime file."
    recover
    exit 0
  fi
fi

log=$verify/deploy.log
echo "Deploying $sha"
set +e
# Exit 75 also covers locks taken before any comparison. Only consume this run's report.
# deploy.sh turns the standalone public listener off unless told to keep it, so
# an operator who enabled it keeps it across unattended deploys. A hub that
# never enabled it stays private.
deploy_args=(deploy "$sha")
if "${BEADS_HUB_SYSTEMCTL:-systemctl}" --user is-enabled --quiet beads-hub-public.service 2>/dev/null; then
  deploy_args+=(--enable-public)
fi
git show "$sha:hub/deploy.sh" | BEADS_HOOK_REPORT="$verify" bash -s -- "${deploy_args[@]}" >"$log" 2>&1
status=$?
set -e
cat -- "$log"

short=${sha:0:12}
case $status in
  0) rm -f -- "$held" "$deferred"; recover; exit 0 ;;
  75)
    if [[ -s $verify/stale-hooks && -s $verify/expected-hook ]]; then
      while IFS= read -r consumer; do
        land_hook "$consumer" || echo "Could not reconcile the hook PR in $consumer; the next run retries."
      done < "$verify/stale-hooks"
    fi
    # Braces, so 2>/dev/null also covers the redirect when no marker exists yet.
    { read -r dsha since filed < "$deferred"; } 2>/dev/null || :
    if [[ ${dsha:-} != "$sha" ]]; then since=$(date +%s) filed=; fi
    if [[ -z ${filed:-} ]] && (( $(date +%s) - since >= defer_limit )); then
      incident deferred "Hub auto-deploy of $short deferred for over $((defer_limit / 60)) minutes" \
        "deploy.sh keeps exiting 75 (deferred) for $sha, so merges are not reaching the hub. Last lines:
$(tail -n 40 "$log")" \
        "The hub runs $sha or a later main, and the cause of the deferral is fixed or made self-clearing."
      filed=filed
    fi
    printf '%s %s %s\n' "$sha" "$since" "${filed:-}" > "$deferred"
    # journalctl -u can drop lines from short-lived children, so this line,
    # written by the unit's own process, carries deploy.sh's reason.
    reason=$(grep -v '^deploy.sh failed at line' -- "$log" | grep . | tail -n 1 || :)
    echo "Deferred: ${reason:-deploy.sh gave no reason}. The next run retries."
    exit 0
    ;;
  3)
    printf '%s\n' "$sha" > "$held"
    id=$("$bdh" create "Hub deploy $short waits on a schema migration" -p 2 -l ops,repo:beads-hub \
      --external-ref "beads-hub:deploy:$sha" --silent \
      -d "Auto-deploy found Beads schema migrations pending for $sha. Migrating is one-way until hub-segw.2 lands. Deploy by hand with --migrate (see docs/beads-hub.md)." \
      --acceptance "Release $sha is active on the hub, or main has moved past it.")
    "$bdh" gate create --type=human --blocks "$id" \
      --reason "$(jq -cn --arg sha "$sha" '{
        kind:"decision", authority:"irreversible_risk",
        question:"Allow the hub update to change the database format?",
        why:"The update is paused. Going back after the change may require restoring a backup.",
        you_do:"nothing, just decide",
        options:[
          {label:"Approve",outcome:"An agent backs up the database and runs the update.",recommended:true},
          {label:"Wait",outcome:"The current version stays live and an agent records the hold."}
        ], details:[$sha]
      }')"
    exit 0
    ;;
  *)
    hold failure "Hub auto-deploy of $short failed; previous release kept" \
      "deploy.sh exited $status for $sha and restored the previous release if it had switched. Last lines:
$(tail -n 40 "$log")" \
      "The cause is fixed on main and the hub runs a release containing the fix."
    exit 1
    ;;
esac
