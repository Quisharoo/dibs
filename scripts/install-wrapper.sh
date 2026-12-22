# Commands that act on the work queue only, so `dibs --space` refuses them.
# This line is their one definition: the generated wrapper below, the
# client guide (scripts/docs-gen.js) and hub/enroll.spec.js all read it.
work_queue_only=(setup agent-hook self-update self-check health doctor conventions unclaim open moved pickup)
# Never hide or overwrite another program. Old clients can still self-update.
dibs_path=$(command -v dibs || :)
if [[ -n $dibs_path && $dibs_path != "$bin/dibs" ]] ||
   { [[ -e $bin/dibs || -L $bin/dibs ]] && [[ $(readlink "$bin/dibs" || :) != bdh ]]; }; then
  echo 'Another dibs command exists. Keeping it unchanged. Use bdh or move the conflict and reinstall.' >&2
  install_dibs=no
else
  install_dibs=yes
fi
if command -v git >/dev/null; then git -C "$client" init -q --template=; fi
{
  printf '#!/usr/bin/env bash\nunset BEADS_HTTP_TOKEN\nexport BD_BACKUP_ENABLED=0\n'
  printf 'export BEADS_DIR=%q\nexport BEADS_HUB_MACHINE=%q\n' "$client/.beads" "$name"
  printf 'export BEADS_HUB_SESSION_TOKEN=1\nexport BEADS_HTTP_TOKEN_COMMAND=%q\n' \
    "$endpoint=tr -d '\\n' < \"$token_file\" && printf %s \"\${BEADS_HUB_LEASE:-}\""
  printf 'bin=%q\ntoken_file=%q\nendpoint=%q\nclient_dir=%q\n' "$bin" "$token_file" "$endpoint" "$client"
  printf 'expected_project=%q\n' "$project_id"
  # Save the hub proxy this install succeeded with, so later calls and
  # self-update reach the hub from shells that do not set it. A value set
  # in the environment still wins. Never save one carrying credentials.
  if [[ -n ${BEADS_HUB_PROXY:-} ]]; then
    if [[ $BEADS_HUB_PROXY == *@* ]]; then
      echo 'BEADS_HUB_PROXY carries credentials, so it was not saved. Keep it set for every dibs call.' >&2
    else
      # A plain assignment reads %q back exactly (an IPv6 [::1] included).
      # shellcheck disable=SC2016
      printf 'if [[ -z ${BEADS_HUB_PROXY:-} ]]; then BEADS_HUB_PROXY=%q; fi\nexport BEADS_HUB_PROXY\n' "$BEADS_HUB_PROXY"
    fi
  fi
  printf 'client_release=%s\n' CLIENT_RELEASE_PLACEHOLDER
  printf 'hub_ca=%q\n' "$hub_ca"
  ready_filters=$(python3 -I -c 'import json, sys, urllib.parse
print(urllib.parse.urlencode(json.load(open(sys.argv[1]))))' "$scripts/beads-ready.json")
  printf 'ready_filters=%q\n' "$ready_filters"
  declare -f use_hub_proxy hub_curl
  declare -p work_queue_only
  cat <<'CHECK'
# dibs --space NAME COMMAND... runs the native client against a custom hub
# space with this machine's credential, in a workspace of its own.
space_dir=
if [[ ${1:-} == --space ]]; then
  if [[ ! ${2:-} =~ ^[a-z][a-z0-9]{1,19}$ || -z ${3:-} ]]; then
    echo 'Usage: dibs --space NAME COMMAND... (dibs health lists the spaces you can use)' >&2
    exit 2
  fi
  for refused in "${work_queue_only[@]}"; do
    if [[ $3 == "$refused" ]]; then
      echo "dibs $3 is for the work queue. Run it without --space." >&2
      exit 2
    fi
  done
  space_dir="${BEADS_DIR%/.beads}/spaces/$2"
  if [[ ! -f $space_dir/.beads/http_target.json ]]; then
    use_hub_proxy
    mkdir -p -m 700 "$space_dir"
    if command -v git >/dev/null; then git -C "$space_dir" init -q --template=; fi
    ( cd -- "$space_dir" && BEADS_DIR="$space_dir/.beads" "$bin/bd-hub" connect "https://$endpoint/$2" ${hub_ca:+--ca-file "$hub_ca"} >/dev/null ) || {
      echo "Cannot reach space $2. Run dibs health: it lists the spaces this machine can use." >&2
      rm -rf -- "${space_dir:?}/.beads"
      exit 1
    }
    chmod 700 "$space_dir/.beads"
  fi
  export BEADS_DIR="$space_dir/.beads"
  shift 2
fi
case ${1:-} in setup|agent-hook) ;; *) use_hub_proxy ;; esac
# One tick per owner prompt, sent by the agent hook (scripts/beads-agent-setup.js).
# Arguments are fixed shapes; no prompt text ever reaches this command.
if [[ -z $space_dir && ${1:-} == attention ]]; then
  [[ ${2:-} =~ ^(claude|codex)$ && ${3:-} =~ ^(start|reply)$ && ${4:-} =~ ^[a-f0-9]{16}$ ]] || exit 2
  printf 'Authorization: Bearer %s\n' "$(<"$token_file")" |
    hub_curl -s -o /dev/null --connect-timeout 2 --max-time 3 -H @- -X POST \
      "https://$endpoint/attention?tool=$2&kind=$3&session=$4" 2>/dev/null
  exit 0
fi
# The native help cannot know the wrapper's own flags; name them first.
if [[ -z $space_dir && ( ${1:-} == help || ${1:-} == --help || ${1:-} == -h ) ]]; then
  printf '%s\n' 'dibs activity [--json]    Read claims, blockers, ready work and human gates together.' 'dibs doctor [--json]      Check installation and connectivity without updating.' 'dibs moved [--since 24h]  Show progress since your last report.' 'dibs open                 Print the owner page address and open it in a browser.' 'dibs pickup --help        Start an agent from cron when a task is waiting for it.' 'dibs --space NAME COMMAND  Run any command below in a hub space (dibs health lists them).' ''
fi
if [[ ${1:-} == activity ]]; then
  export BEADS_HUB_URL="https://$endpoint" BEADS_HUB_TOKEN_FILE="$token_file" BEADS_HUB_PROJECT="$expected_project" BEADS_HUB_CA_FILE="$hub_ca"
  if [[ -n $space_dir ]]; then
    export BEADS_HUB_URL="https://$endpoint/${space_dir##*/}" BEADS_HUB_PROJECT=
  fi
fi
# pickup releases what its own dead agent held, so it needs the same access.
if [[ -z $space_dir && ${1:-} =~ ^(unclaim|pickup)$ ]]; then
  export BEADS_HUB_URL="https://$endpoint" BEADS_HUB_TOKEN_FILE="$token_file" BEADS_HUB_PROJECT="$expected_project" BEADS_HUB_CA_FILE="$hub_ca"
fi
# Run before auto-update. Only static messages reach either output format,
# even when Python itself is missing or the gateway echoes a credential.
if [[ ${1:-} == doctor ]]; then
  set +x
  result=0
  checks=
  report() {
    local status=$2 remedy=${3:-}
    if [[ $status == fail ]]; then result=1; fi
    if [[ $format == --json ]]; then
      checks+="${checks:+,}\"$1\":{\"status\":\"$status\",\"remedy\":\"$remedy\"}"
    else
      printf '%s: %s%s\n' "$1" "$status" "${remedy:+ $remedy}"
    fi
  }
  format=${2:-}
  if (( $# > 2 )) || [[ -n $format && $format != --json ]]; then
    echo 'Usage: dibs doctor [--json]' >&2
    exit 2
  fi
  missing=
  for dep in curl python3 node tr; do
    command -v "$dep" >/dev/null || missing+=" $dep"
  done
  [[ -f $bin/bd-hub && -x $bin/bd-hub ]] || missing+=' bd-hub'
  if [[ -n $missing ]]; then
    report dependencies fail "Install or restore$missing and check PATH. Reinstall dibs for bd-hub."
    report permissions skipped
    report gateway skipped
    report credentials skipped
    report project skipped
  elif ! python3 -IB - "$token_file" "$BEADS_DIR" "$hub_ca" 2>/dev/null <<'PERMISSIONS'
import os, pathlib, sys
token, directory, ca = map(pathlib.Path, sys.argv[1:])
def private(path):
    info = path.lstat()
    return info.st_uid == os.getuid() and not info.st_mode & 0o077 and not path.is_symlink()
def readable(path):
    return path.is_file() and os.access(path, os.R_OK)
sys.exit(0 if (private(token) and readable(token) and private(directory)
               and readable(directory / 'http_target.json')
               and (not sys.argv[3] or readable(ca))) else 1)
PERMISSIONS
  then
    report dependencies ok
    report permissions fail 'Restore owned readable gateway token (chmod 600), client .beads (chmod 700), target and configured CA. Reinstall if missing.'
    report gateway skipped
    report credentials skipped
    report project skipped
  else
    report dependencies ok
    report permissions ok
    # No client= parameter: do not record a version or start an update.
    token=$(<"$token_file")
    if [[ ! $token =~ ^[a-f0-9]{64}$ ]]; then
      report gateway skipped
      report credentials fail 'Restore the machine token from backup or ask the owner to re-enroll.'
      report project skipped
    elif ! reply=$(printf 'Authorization: Bearer %s\n' "$token" |
      hub_curl -s --connect-timeout 2 --max-time 3 -H @- -w '\n%{http_code}' "https://$endpoint/identity" 2>/dev/null) ||
      [[ ${reply##*$'\n'} != 200 && ${reply##*$'\n'} != 401 && ${reply##*$'\n'} != 403 ]]; then
      report gateway fail 'Check hub HTTPS, proxy and CA settings, then ask the owner to check the gateway.'
      report credentials skipped
      report project skipped
    else
      report gateway ok
      read -r actor project _ <<< "${reply%$'\n'*}"
      if [[ ${reply##*$'\n'} != 200 || $actor != "$BEADS_HUB_MACHINE" ]]; then
        report credentials fail 'Ask the owner to verify machine access and restore the correct gateway token.'
        report project skipped
      else
        report credentials ok
        if [[ -n $project && $project == "$expected_project" ]] &&
          python3 -IB - "$BEADS_DIR/http_target.json" "$endpoint" "$project" 2>/dev/null <<'PROJECT'
import json, sys
with open(sys.argv[1]) as source:
    target = json.load(source)
sys.exit(0 if (target["url"].rstrip("/") == "https://" + sys.argv[2]
               and target["expect_project_id"] == sys.argv[3]) else 1)
PROJECT
        then
          report project ok
        else
          report project fail 'Confirm the hub and project with the owner, then reinstall to refresh http_target.json.'
        fi
      fi
    fi
  fi
  units="$HOME/.config/systemd/user"
  if [[ ! -e $units/beads-hub-core.service && ! -e $HOME/.config/beads-hub/core-tokens ]]; then
    report services skipped
  else
    inactive=
    for unit in beads-hub-dolt beads-hub-core beads-hub-automation; do
      systemctl --user is-active --quiet "$unit.service" >/dev/null 2>&1 || inactive+=" $unit"
    done
    if [[ -n $inactive ]]; then
      report services fail "Inspect local services with systemctl --user status$inactive."
    else
      report services ok
    fi
  fi
  if [[ $format == --json ]]; then
    printf '{"exit_code":%d,"checks":{%s}}\n' "$result" "$checks"
  fi
  exit "$result"
fi
if [[ ${1:-} == moved ]]; then
  cd -- "$client_dir" || exit 1
  export BEADS_HUB_NO_AUTO_UPDATE=1
  exec python3 "$bin/beads-read.py" "$bin/bd-hub" "$@"
fi
# Every command starts the hourly update check in the background, so agents
# without session hooks stay current too. It never delays or fails the command.
if [[ ${1:-} != self-update && -z ${BEADS_HUB_NO_AUTO_UPDATE:-} ]]; then
  ( "$bin/bdh" self-update --if-due </dev/null >>"$BEADS_DIR/../self-update.log" 2>&1 & ) 2>/dev/null || :
fi
# Keep filtered, machine-readable and mutating requests on the native CLI.
limit=
if [[ -z $space_dir && ${1:-} == ready ]]; then
  if (( $# == 1 )); then limit=100
  elif (( $# == 3 )) && [[ $2 == --limit || $2 == -n ]] && [[ $3 =~ ^[1-9][0-9]?$ ]]; then limit=$3
  fi
fi
if [[ -n $limit || ${1:-} == self-check || ${1:-} == health || ${1:-} == conventions || ${1:-} == self-update || ( -z $space_dir && ${1:-} == open ) ]]; then
  set -euo pipefail
  cd -- "$BEADS_DIR/.."
  probe() {
    printf 'Authorization: Bearer %s\n' "$(cat "$token_file")" |
      # Retry briefly so a hub restart (every deploy) reads as slow, not down.
      hub_curl -fsS --connect-timeout 2 --max-time 3 --retry 3 --retry-delay 1 --retry-connrefused -H @- -H "BD-Project-ID: $expected_project" "https://$endpoint/$1"
  }
  ready_read() {
    probe "v0/beads/ready?limit=${limit:-1}&sort=priority&$ready_filters&brief=true" |
      python3 -c '
import json, signal, sys
# dibs ready | head: stop quietly when the reader closes, like other CLI tools.
signal.signal(signal.SIGPIPE, signal.SIG_DFL)
page = json.load(sys.stdin)
rows = page.get("items")
if not isinstance(rows, list):
    sys.exit("Invalid ready response")
if sys.argv[1]:
    for row in rows:
        print("{id} [P{priority}] [{issue_type}] {title}".format(**row))
    if not rows:
        print("No ready work")
    if page.get("has_more"):
        # Flush first so the notice never lands inside a buffered item line.
        sys.stdout.flush()
        print("More available. Use dibs ready --limit 0 for all.", file=sys.stderr)
' "$limit"
  }
  if [[ -n $limit ]]; then
    ready_read
    exit
  fi
  if [[ $1 == self-update ]]; then
    # Match the hub's client in either direction, so a hub rollback rolls
    # clients back too. Agent hooks run this at session start; a failure
    # keeps the installed client and retries at a later session.
    [[ -z ${BEADS_HUB_NO_AUTO_UPDATE:-} ]] || exit 0
    stamp="$BEADS_DIR/../self-update.stamp"
    if [[ ${2:-} == --if-due && -n $(find "$stamp" -mmin -60 2>/dev/null) ]]; then exit 0; fi
    touch "$stamp"
    info=$(probe "identity?versions=4&client=$client_release") || exit 0
    [[ ${info##* client=} != "$client_release" ]] || exit 0
    # Run only the installer the authenticated hub vouches for: /install comes
    # from the public listener. A hub that names no digest is refused, never
    # trusted unchecked; the installed client keeps working.
    pin_pattern=' installer=([a-f0-9]{64}) '
    if [[ ! " $info " =~ $pin_pattern ]]; then
      echo "self-update: refused. The hub at $endpoint names no installer digest, so the download cannot be checked. Keeping client $client_release. Ask the owner to deploy a hub that pins its installer." >&2
      exit 1
    fi
    pin=${BASH_REMATCH[1]}
    echo "$(date -u +%FT%TZ) updating client $client_release -> ${info##* client=}"
    download=$(mktemp "$BEADS_DIR/../installer.XXXXXX")
    trap 'rm -f -- "$download"' EXIT
    hub_curl -fsS --connect-timeout 2 --max-time 20 --retry 5 --retry-delay 2 --retry-connrefused "https://${endpoint%%:*}/install" > "$download" || {
      if [[ -n ${BEADS_HUB_PROXY:-} ]]; then
        # Never print a proxy's credentials: background updates log stderr.
        proxy=$BEADS_HUB_PROXY
        if [[ $proxy == *://*@* ]]; then proxy="${proxy%%://*}://<credentials>@${proxy##*@}"
        elif [[ $proxy == *@* ]]; then proxy="<credentials>@${proxy##*@}"
        fi
        echo "self-update: could not download https://${endpoint%%:*}/install through BEADS_HUB_PROXY=$proxy. Check that proxy is up, then rerun dibs self-update." >&2
      else
        echo "self-update: could not download https://${endpoint%%:*}/install. If this machine reaches the hub through a proxy, run BEADS_HUB_PROXY=<proxy> dibs self-update once; the update saves it." >&2
      fi
      exit 0
    }
    # Hash the file, not a $(...) capture, which drops trailing newlines.
    got=$(python3 -c 'import hashlib, sys; print(hashlib.sha256(open(sys.argv[1], "rb").read()).hexdigest())' "$download")
    if [[ $got != "$pin" ]]; then
      echo "self-update: refused. https://${endpoint%%:*}/install has digest $got, but the hub pins $pin. Nothing was run; keeping client $client_release. A deploy in progress clears on the next check; if it persists, tell the owner." >&2
      exit 1
    fi
    installer=$(cat -- "$download")
    rm -f -- "$download"
    # Exec, so replacing this wrapper cannot disturb the running script.
    exec bash -c "$installer" install --no-wait
  fi
  if [[ $1 == conventions ]]; then
    # Read the status code: curl's exit code for HTTP errors varies by transport.
    reply=$(printf 'Authorization: Bearer %s\n' "$(cat "$token_file")" |
      hub_curl -sS --connect-timeout 2 --max-time 3 -H @- -w '\n%{http_code}' "https://$endpoint/conventions") || {
      echo "Cannot reach $endpoint. Run dibs health." >&2
      exit 1
    }
    code=${reply##*$'\n'}
    if [[ $code == 200 ]]; then printf '%s\n' "${reply%$'\n'*}"; exit 0; fi
    printf '%s\n' "${reply%$'\n'*}" >&2
    exit 1
  fi
  # The hub names its own owner page (hub/enroll.js ownerPage); nothing here
  # builds the address. Empty for a hub without one, or one too old to say.
  owner_page() {
    local field
    for field in $1; do
      if [[ $field == owner=https://* ]]; then printf '%s\n' "${field#owner=}"; return; fi
    done
  }
  if [[ $1 == open ]]; then
    info=$(probe "identity?versions=3&owner=1&client=$client_release") || {
      echo "Cannot reach $endpoint. Run dibs health." >&2
      exit 1
    }
    page=$(owner_page "$info")
    if [[ -z $page ]]; then
      echo 'This hub names no owner page. A hub without enrollment has none; otherwise ask the owner to deploy the current hub.' >&2
      exit 1
    fi
    # Always print it: over SSH or without a desktop there is no browser here.
    echo "$page"
    if [[ ${2:-} != --print-only && -z ${SSH_CONNECTION:-} ]]; then
      if [[ $(uname) == Darwin ]]; then
        open "$page" >/dev/null 2>&1 || :
      elif [[ -n ${DISPLAY:-}${WAYLAND_DISPLAY:-} ]] && command -v xdg-open >/dev/null; then
        xdg-open "$page" >/dev/null 2>&1 || :
      fi
    fi
    exit 0
  fi
  # Report each step's time so a slow health check names its slow step.
  now() { if [[ -n ${EPOCHREALTIME:-} ]]; then echo "${EPOCHREALTIME/,/.}"; else python3 -c 'import time; print(time.time())'; fi; }
  timings=
  mark=$(now)
  step() {
    local at
    at=$(now)
    timings+=" $1=$(awk -v a="$mark" -v b="$at" 'BEGIN { printf "%.2fs", b - a }')"
    mark=$at
  }
  trap '[[ -z $timings ]] || echo "timing$timings" >&2' EXIT
  echo "Checking hub identity and versions..." >&2
  info=$(probe "identity?versions=3&owner=1&client=$client_release") || {
    echo "connected=false Check HTTPS to $endpoint and ask the owner to verify the machine credential." >&2
    exit 1
  }
  read -r actor project scopes <<< "$info"
  step identity
  release=${scopes##* client=}
  scopes=${scopes% client=*}
  core=${scopes##* core=}
  scopes=${scopes% core=*}
  spaces=
  page=$(owner_page "$scopes")
  granted=
  for scope in $scopes; do
    if [[ $scope == space=* ]]; then spaces+="${spaces:+,}${scope#space=}"; fi
    if [[ $scope != owner=* ]]; then granted+="${granted:+ }$scope"; fi
  done
  scopes=$granted
  read -r _ _ version _ <<< "$("$bin/bd-hub" --version)"
  if [[ $core != 1.4.0 || $version != 1.4.0 ]]; then
    echo "version=mismatch core=$core client=$version expected=1.4.0/1.4.0 Deploy the pinned hub and reinstall." >&2
    exit 1
  fi
  metrics=$("$bin/bd-hub" metrics status)
  if [[ $metrics != 'Anonymous usage metrics: OFF'* ]]; then
    echo 'metrics=enabled Run bd-hub metrics off and retry.' >&2
    exit 1
  fi
  step local
  echo "Checking ready access..." >&2
  [[ $actor == "$BEADS_HUB_MACHINE" && $project == "$expected_project" &&
     " $scopes " == *" context "* && " $scopes " == *" ready.list "* ]] &&
    ready_read || {
    echo 'connected=false Check ready.list and context scopes.' >&2
    exit 1
  }
  step ready
  write=no
  if [[ " $scopes " == *" issues.update "* ]]; then write=ok; fi
  wrapper=current
  if [[ $release != "$client_release" ]]; then
    wrapper=stale
    # shellcheck disable=SC2016
    printf 'wrapper=stale This client is older than the hub. Update it: installer=$(curl -qfsS %s--retry 5 --retry-delay 2 --retry-connrefused https://%s/install) && bash -c "$installer" install --no-wait\n' "${hub_ca:+--cacert $hub_ca }" "${endpoint%%:*}" >&2
  fi
  echo "connected=true identity=$actor project=$project read=ok write=$write delete=no sweep=no metrics=off core=$core client=$version wrapper=$wrapper"
  if [[ -n $spaces ]]; then
    echo "spaces=$spaces Use a space marked yes with dibs --space NAME COMMAND. For one marked no, ask the owner to run hub/grant-space.sh $actor NAME on the hub."
  else
    echo "spaces=none This hub endpoint ($endpoint) lists no spaces. If the owner says one exists, report that to the owner."
  fi
  if [[ -n $page ]]; then echo "owner_page=$page"; fi
  if [[ ${2:-} == --verbose ]]; then echo "scope=$scopes"; fi
  exit 0
fi
CHECK
  # The generated wrapper expands its own arguments at runtime.
  # shellcheck disable=SC2016
  printf 'case ${1:-} in\n  setup|agent-hook) exec node %q "$@" ;;\n' "$bin/beads-agent-setup.mjs"
  # shellcheck disable=SC2016
  printf '  prime) cd -- "${space_dir:-$client_dir}" || exit ;;\nesac\n'
  printf 'if ! command -v python3 >/dev/null; then echo "Install python3 for hub attribution." >&2; exit 1; fi\n'
  printf 'exec python3 %q %q "$@"\n' "$bin/beads-attribution.py" "$bin/bd-hub"
} > "$stage/bdh"
(
  cd "$client"
  unset BEADS_HTTP_TOKEN
  export BEADS_DIR="$client/.beads" BD_BACKUP_ENABLED=0
  export BEADS_HTTP_TOKEN_COMMAND="$endpoint=cat \"$token_file\""
  # bd records the CA in its sidecar and trusts only it for this hub.
  "$bin/bd-hub" connect "https://$endpoint" --expect-project-id "$project_id" ${hub_ca:+--ca-file "$hub_ca"} >/dev/null
)
# bd warns on every call unless its directory is private.
chmod 700 "$client/.beads"
install -m 644 "$scripts/beads-agent-setup.js" "$bin/beads-agent-setup.mjs"
install -m 644 "$scripts/beads-ready.json" "$bin/beads-ready.json"
# Unchanged: leave it, so running claim heartbeats are not re-executed for nothing.
cmp -s "$scripts/beads-attribution.py" "$bin/beads-attribution.py" || install -m 644 "$scripts/beads-attribution.py" "$bin/beads-attribution.py"
install -m 644 "$scripts/beads-read.py" "$bin/beads-read.py"
install -m 755 "$stage/bdh" "$bin/bdh"
install -m 755 "$scripts/beads-task-hook" "$bin/"
entry=bdh
if [[ $install_dibs == yes ]]; then
  # symlink() fails atomically on an existing destination, including directories.
  python3 - "$bin/dibs" <<'DIBS'
import os, sys
try:
    os.symlink("bdh", sys.argv[1])
except FileExistsError:
    if not os.path.islink(sys.argv[1]) or os.readlink(sys.argv[1]) != "bdh":
        sys.exit("Another dibs appeared during setup. Use bdh.")
DIBS
  entry=dibs
fi
"$bin/bdh" self-check
printf 'Installed %s/%s as %s\n' "$bin" "$entry" "$name"
if [[ $setup_path == no ]]; then
  echo 'For fresh interactive Bash or Zsh shells, reinstall with --setup-path or add this to your shell startup file: export PATH="$HOME/.local/bin:$PATH"' >&2
  exit 0
fi

# Probe without the installer's PATH entry, even on a reinstall. Only opt-in
# runs execute interactive startup code. Keep its input separate from bash -s.
python3 - "$bin" "${SHELL:-}" <<'CHECK_PATH'
import os, pathlib, subprocess, sys

directory, shell = sys.argv[1:]
home = pathlib.Path.home()
export = 'export PATH="$HOME/.local/bin:$PATH"'
expected = directory + '/bdh'

def manual(reason):
    sys.exit(f'{reason}. Installed {expected}. Add to your shell startup file manually: {export}')

if shell.endswith('/bash'):
    rc = home / '.bashrc'
elif shell.endswith('/zsh'):
    rc = pathlib.Path(os.environ.get('ZDOTDIR') or home) / '.zshrc'
else:
    manual('Set SHELL to Bash or Zsh for --setup-path')

env = os.environ.copy()
env['PATH'] = ':'.join(p for p in env['PATH'].split(':') if p.rstrip('/') != directory)

def discovers_bdh():
    try:
        result = subprocess.run(
            [shell, '-ic', 'command -v bdh'], env=env, timeout=10,
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    except (OSError, subprocess.TimeoutExpired):
        manual(f'Could not start {shell} to check {rc}')
    return result.returncode == 0 and result.stdout.splitlines()[-1:] == [os.fsencode(expected)]

line = export + ' # beads-hub PATH'
if not discovers_bdh():
    try:
        if rc.is_symlink() or (rc.exists() and (not rc.is_file() or not rc.stat().st_mode & 0o222)):
            manual(f'Cannot safely update {rc}')
        if not rc.exists() or line.encode() not in rc.read_bytes().splitlines():
            with rc.open('a') as startup:
                startup.write('\n' + line + '\n')
            print(f'To undo PATH setup, remove the line ending in # beads-hub PATH from {rc}', file=sys.stderr)
    except OSError:
        manual(f'Cannot update {rc}')
    if not discovers_bdh():
        manual(f'Fresh {shell} did not resolve {expected}. Check {rc} for overrides')
print(f'Fresh {shell} resolves bdh to {expected}', file=sys.stderr)
CHECK_PATH
