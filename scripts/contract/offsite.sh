#!/usr/bin/env bash
# Real Dolt and GnuPG, with a file-backed HTTPS endpoint.
set -euo pipefail
umask 077
script=$(cd "$(dirname "$0")/../../hub" && pwd)/offsite.sh
root=$(mktemp -d "${TMPDIR:-/tmp}/offsite.XXXXXXXX")
trap 'rm -rf -- "$root"' EXIT
export HOME=$root TMPDIR=$root PATH="$root/bin:$PATH"
binary=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
cd "$root"
state=.local/state/beads-hub
config=.config/beads-hub
settings=.config/dibs-backup
mkdir -p bin services/beads-hub/bin "$config" "$settings" "$state/workspace/.beads"
ln -s "$binary" services/beads-hub/bin/dolt
printf 'https://storage.example.test/backups\n' > "$settings/url"
openssl rand -hex 32 > "$settings/key"
echo 'fixture-secret' > "$config/dolt-credentials"
echo '{"device":{}}' > "$config/cli.json"
echo '{"project_id":"original"}' > "$state/workspace/.beads/metadata.json"
cat >bin/curl <<'CURL'
#!/usr/bin/env bash
set -eu
while (( $# )); do
  case $1 in
    --upload-file) source=$2 ;;
    --output) dest=$2 ;;
    https://storage.example.test/backups/dibs-*.tar.gpg) remote="$HOME/${1##*/}" ;;
  esac
  shift
done
if [[ -n ${source:-} ]]; then cp "$source" "$remote"; else cp "$remote" "$dest"; fi
echo "${MOCK_STATUS:-200}"
CURL
chmod +x bin/curl
dolt=$HOME/services/beads-hub/bin/dolt
export DOLT_ROOT_PATH=$HOME/$state/dolt-config
mkdir -p "$DOLT_ROOT_PATH"
"$dolt" config --global --add user.name test
"$dolt" config --global --add user.email test@example.test
databases=(beads_hub beads_household beads_space_garden)
for db in "${databases[@]}"; do
  mkdir -p "$state/dolt/$db"
  (
    cd "$state/dolt/$db"
    "$dolt" init
    "$dolt" sql -q "create table issues (id varchar(64) primary key); insert into issues values ('$db')"
    "$dolt" commit -Am seed
  )
done
bash "$script" push > receipt
name=$(<receipt)
mv "$state" original
mv "$config" secrets
if MOCK_STATUS=302 bash "$script" restore "$name" redirected || [[ -e redirected ]]; then exit 1; fi
bash "$script" restore "$name" recovered
cmp secrets/cli.json "recovered/$config/cli.json"
cmp secrets/dolt-credentials "recovered/$config/dolt-credentials"
cmp original/workspace/.beads/metadata.json "recovered/$state/workspace/.beads/metadata.json"
[[ ! -e recovered/$settings ]]
for db in "${databases[@]}"; do
  (cd "recovered/$state/dolt/$db" && "$dolt" sql -r csv -q 'select id from issues' | grep -Fx "$db")
done
if bash "$script" restore "$name" recovered; then exit 1; fi
cp "$settings/key" original-key
openssl rand -hex 32 > "$settings/key"
if bash "$script" restore "$name" wrong-key || [[ -e wrong-key ]]; then exit 1; fi
mv original-key "$settings/key"
size=$(wc -c < "$name")
head -c "$((size - 10))" "$name" > truncated
mv truncated "$name"
if bash "$script" restore "$name" damaged || [[ -e damaged ]]; then exit 1; fi
