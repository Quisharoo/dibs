# Off-host recovery and access incidents

## Set up once

On a deployed hub, run as the service user with Bash, tar, curl, GnuPG 2.2+ and
the pinned Dolt binary in `~/services/beads-hub/bin`. Choose a private HTTPS
store on another host that accepts file PUT and GET with Basic auth (such as a
WebDAV directory). Enable independent retention or versioning. Give the uploader
create-only access where possible.

Create `~/.config/dibs-backup` with mode 0700. With `umask 077`, create three
mode 0600 files there.

- `url` contains the directory URL, for example
  `https://storage.example.test/backups`. Leave out credentials, query strings
  and redirects.
- `netrc` contains `machine storage.example.test login USER password PASSWORD`
  with the store's actual host and credentials.
- Generate `key` **once** in that directory with
  `(set -C; openssl rand -hex 32 > key)`. Save it and recovery access to the
  store in a separate password manager. Losing this key loses the backups.

## Push

Choose a quiet window. Pause writes, enrollment and configuration changes for
consistency across databases. Leave Dolt running.

```sh
bash ~/services/beads-hub/current/hub/offsite.sh push
```

Record the printed filename off-host. Schedule this command separately and alert
on nonzero exit. The nightly local timer and pruning stay independent. Each
upload contains fresh Dolt snapshots for work, household and named spaces,
`~/.config/beads-hub` (including registries and Dolt credentials), and the
workspace, household and spaces directories with project IDs. GnuPG encrypts the
tar stream before upload. Keep secrets in regular files. Symlinks archive only
the link. Back up external targets, proxy configuration and operator keys
separately. The backup settings and live OAuth state are excluded.

## Restore into a new directory

Rehearse on an isolated machine with the same release and Dolt version. Recreate
the three settings files with the original key and read access. Use private
local scratch space with room for ciphertext, decrypted tar, snapshots and
databases. Set `archive` to the recorded filename.

```sh
bash ~/services/beads-hub/current/hub/offsite.sh restore "$archive" "$HOME/recovered"
```

Only use the output after exit zero. A failed Dolt restore may leave partial
output. Keep the directory private. Check `dolt log` and
`dolt sql -q 'select count(*) from issues'` in each database under
`recovered/.local/state/beads-hub/dolt`. Compare counts, recent work and
workspace `.beads/metadata.json` project IDs with known values.

For cutover keep ingress closed, stop timers and services including Dolt, and
move existing config and state aside. Install the recovered `.config/beads-hub`
and the restored `dolt`, `workspace`, and optional `household` and `spaces`
under their original home-relative paths. Leave the drill's `dolt-config` and
raw `databases` behind. Review restored grants, passkeys and token registries
against revocations since the snapshot. Remove stale access before starting
services. Follow the [deploy steps](core-setup.md) to reestablish Dolt
credentials and services. Reauthorize OAuth clients as needed. Verify the queue
and project IDs before reopening ingress.

## Access incidents

Use a trusted device and the host console. Config files below live in
`~/.config/beads-hub`. Pause enrollment during edits, preserve evidence, and
replace files atomically with mode 0600. Keep core and Dolt private.

- **Lost owner key, or a planned rotation.** The hub stores only a digest. From
  the host, generate and save a replacement as in
  [core setup, step 4](core-setup.md#steps) (**Proxy**). Change only
  `owner_key_sha256` in `enroll.json`. Restart `beads-hub-automation.service`
  with `systemctl --user restart` to reload it and invalidate sessions. Sign in
  with the new key and review passkeys, machines and saved grants. Without host
  access, recover the host through your provider first.
- **Stolen laptop.** Disable the device in Tailscale if applicable. Remove its
  entire `cli.json` entry, revoke its saved grants and remove its passkeys at
  `/admin/passkey` using an owner-key login. Restart the automation service to
  clear sessions. Rotate any accessible owner key, agent tokens and store
  credentials. If the backup key was exposed, use a fresh key for new uploads
  and treat accessible old archives as exposed. Enroll the replacement device
  afresh with the same restricted scopes.
- **Leaked agent token.** Remove the actor from `automation.json`, or the whole
  machine from `cli.json` for a CLI bearer. Both registries reload per request.
  Verify the old token fails a read. Issue a new random bearer with the original
  minimum tools or re-enroll the CLI. Never retain a leaked digest in
  `previous_sha256`. Treat CLI tokens as valid until revoked. For planned
  rotation, schedule a reinstall and remove any overlap digest as soon as the
  new token works.

Review the gateway journal and Dolt history for unauthorized writes and
[repair affected issues](beads-hub.md#revocation-and-recovery). Record
revocations outside the hub and push a fresh encrypted backup.
