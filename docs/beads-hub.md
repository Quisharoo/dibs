# Dibs

Not the owner? Start with [core-setup.md](core-setup.md).

Beads tracks shared agent tasks. The hub keeps its database outside the
checkout. Why the hand-off loop works as it does:
[decision records](decisions/README.md).

| Loopback listener | Service            | Ingress                |
| ----------------- | ------------------ | ---------------------- |
| 18130             | Dolt SQL           | None; SSH forward      |
| 18131             | Beads v1.4.0 HTTP  | None                   |
| 18132             | MCP and OAuth      | Funnel HTTPS on 443    |
| 18133             | CLI and automation | Tailnet HTTPS on 10443 |
| 18136             | Household HTTP     | None                   |
| serve.sock        | Private gateway    | Tailnet HTTPS on 10000 |

Keep core credentials on the hub. Only the gateway and an optional local
break-glass operator need one. Both HTTPS ports terminate at the gateway. The
CLI and automation APIs have separate token registries and scopes. Dolt has no
tailnet route. Anything that reaches the listener, an SSH forward included,
arrives from loopback and matches `root@localhost`, so root has a password:
deploy generates it once into `~/.config/beads-hub/dolt-credentials` (mode 0600)
and sets it on root with `hub/dolt-root.sh ensure`. That file is its only copy.
Beads reads it through `~/.config/beads/credentials`, a link the helper creates,
and `hub/dolt-root.sh sql` runs SQL from stdin as root with it.

## Release constraints

Set `BEADS_RELEASE_ORIGIN` to the exact trusted Git remote URL. Releases
validate `main` and the requested commit against that remote. Hosts sharing
resources with other jobs can configure `BEADS_SYNC_WINDOWS_UTC`
(space-separated `HHMM-HHMM` UTC ranges), `BEADS_SYNC_LOCK` (an absolute
lock-file path) and `BEADS_SYNC_UNIT` (a systemd user unit). Deploy and rollback
check these constraints before preparation and again before activation. A
missing lock file is skipped. Existing locks are probed read-only with
`flock -n -E 75`. Beads manages its own units, slice and release paths.

| Beads unit | MemoryMax | CPUQuota |
| ---------- | --------: | -------: |
| Dolt       |      768M |      50% |
| Core       |      256M |      25% |
| Public     |      192M |      25% |
| Automation |      128M |      25% |
| Household  |      128M |      25% |
| Backup     |      256M |      25% |

All units run in `beads-hub.slice` with a shared `MemoryMax=1152M`. The private
resident unit ceilings add up to 1152 MiB. The optional household core and
backups share that budget with the resident services.

## Local checks

Run `npm run setup && npm run all` from the checkout. Releases install gateway
dependencies from `hub/package-lock.json`.

## Private first release

1. Install verified Linux amd64 or arm64
   [Beads v1.4.0](https://github.com/gastownhall/beads/releases/tag/v1.4.0) and
   [Dolt v2.7.5](https://github.com/dolthub/dolt/releases/tag/v2.7.5) binaries
   at `~/services/beads-hub/bin/bd` and `~/services/beads-hub/bin/dolt`. Verify
   the upstream checksums. Confirm Node.js 22.16+ (24 LTS recommended), npm, jq,
   curl, flock, git, tar, sha256sum and the systemd user manager are available.
   Release preparation installs the locked hub dependencies, runs the gateway
   tests and installs the patched HTTP core. Linux releases with a reviewed
   binary pin for the host arch need no Go. For unpinned checkouts or an
   explicit [source build](core-setup.md#what-you-need), install Go 1.26.5+ with
   toolchain downloads enabled (the build uses go1.27.3). The core units run
   `current/core/bd` and use the same workspace, host allowlist and gateway
   token registry; the stock `bin/bd` handles workspace initialization and
   administrative commands. Before checking the pinned Dolt version, it disables
   update notices in the hub’s isolated Dolt config under
   `~/.local/state/beads-hub/dolt-config`.
2. Create `~/.config/beads-hub` mode 0700 on the hub host. Copy the structure of
   [deploy.env.example](../hub/deploy.env.example) to an operator-owned, mode
   0600 `~/.config/beads-hub/deploy.env`. Use literal assignments without quotes
   and set `BEADS_EXPECTED_HOST` and `BEADS_RELEASE_ORIGIN` before the first
   private release. Set the other public MCP values only when enabling public
   MCP.

   | Setting                 | Value                                                                                                 |
   | ----------------------- | ----------------------------------------------------------------------------------------------------- |
   | `BEADS_EXPECTED_HOST`   | The node’s Tailscale DNS name without the trailing dot. Verify it against `tailscale status --json`.  |
   | `BEADS_FRONT_DOOR`      | Optional. `tailscale` (default) or `proxy`; see [Without Tailscale](#without-tailscale).              |
   | `BEADS_PUBLIC_URL`      | The intended HTTPS origin, with no port, path or trailing slash. For Funnel, use the node’s DNS name. |
   | `BEADS_GITHUB_OWNER_ID` | The positive numeric GitHub account ID that can authorize public MCP.                                 |

   Every release checks this file and, unless `BEADS_FRONT_DOOR=proxy`, matches
   the expected DNS name against the running Tailscale node. The core service
   uses it for its allowed host and the public service reads the URL and owner
   ID from it.

   Provision the following files directly from your secret store on the hub
   host, with shell tracing off and file mode 0600.

   | Credential                      | Destination                                                                                   |
   | ------------------------------- | --------------------------------------------------------------------------------------------- |
   | `BEADS_HUB_GATEWAY_TOKEN`       | `gateway-token` and one line in `core-tokens`                                                 |
   | `BEADS_HUB_AUTOMATION_<CLIENT>` | Deliver to that client, store only the SHA-256 digest and its tool scope in `automation.json` |

   Use [automation.json.example](../hub/automation.json.example). Generate each
   token from at least 32 random bytes, hex encoded. Use an empty JSON object
   for automation until a client exists.

3. For enrollment deployments create `~/.config/beads-hub/cloud-hook-repos` on
   the hub host. List each GitHub project using cloud bootstrap, one
   `owner/repo` per line. Use an empty file if there are no consumers. Include
   the hub repository itself when it consumes the hook. Keep the 64 zeros in the
   setup template. Release preparation runs `scripts/refresh-installer.js` on
   the archived commit and records the final SHA-256 in `installer.sha256`. The
   installer names the `approval` mode from `enroll.json`, so changing it needs
   a newly prepared release. Auto-deploy then opens an auto-merging PR with the
   generated `.claude/hooks/beads-cloud.py` in each stale consumer, closes older
   generated PRs there and deploys once the hooks match. Before stopping
   services the deploy uses authenticated `gh api` to compare each consumer's
   main branch with the candidate. A stale hook or failed lookup stops the
   release. Rollbacks stay available.

   SSH to the hub host, then deploy manually from the beads-hub checkout on
   `main`, whose `origin` is `BEADS_RELEASE_ORIGIN`. The host keeps that
   checkout at its clone path. The script fetches `origin/main` again before
   accepting the requested full SHA. The default starts Dolt, core, automation,
   a backup and the nightly timer, and the reclaim timer. The public unit is
   installed, stopped and disabled.

   ```bash
   cd ~/code/beads-hub
   git switch main
   git fetch origin main
   release_sha=$(git rev-parse origin/main)
   git show "$release_sha:hub/deploy.sh" | bash -s -- deploy "$release_sha"
   journalctl --user -u beads-hub-backup.service -n 15
   jq -r .project_id ~/.local/state/beads-hub/workspace/.beads/metadata.json
   ```

   After this first deploy the hub deploys itself. `beads-hub-autodeploy.timer`
   checks `origin/main` every five minutes and runs the same command for a new
   commit, so merging is the only decision. deploy.sh health-checks the new
   release and restores the previous one if a check fails. Exit codes tell the
   timer what to do: 75 (sync window, conflicting deploy, stale consumer hook)
   retries on the next run; 3 (schema migrations pending) opens a human gate;
   any other failure files a bead with the log, labelled by
   `BEADS_DEPLOY_FAILURE_LABELS` in deploy.env (default `ops`), so whatever
   dispatches those labels to agents picks it up. Either way that commit is held
   until main moves. Logs: `journalctl --user -u beads-hub-autodeploy.service`.
   Revisit if a merge needs a staged rollout: hold that commit with
   `echo <sha> > ~/services/beads-hub/autodeploy.held`.

   Auto-deploy runs only a main commit whose signature `git verify-commit`
   accepts against keys the operator names in deploy.env. With none named it
   refuses and tracks one open bead per failure condition, so a push to main
   alone never runs code on the hub. The running release is untouched either
   way: the merge that introduced this check still deploys under the previous
   release's auto-deploy, and later merges wait until signers are configured.
   GitHub signs the merges it makes with its web-flow GPG key, so trusting that
   key accepts anything merged through GitHub by an account with merge rights;
   for the owner's own key only, merge locally with a signed commit and push.

   ```bash
   umask 077
   export GNUPGHOME="$HOME/.config/beads-hub/deploy-gnupg"
   mkdir -p "$GNUPGHOME"
   curl -fsSL https://github.com/web-flow.gpg | gpg --import
   echo "BEADS_DEPLOY_GNUPGHOME=$GNUPGHOME" >> ~/.config/beads-hub/deploy.env
   rm -f ~/services/beads-hub/autodeploy.held
   ```

   For SSH-signed commits set `BEADS_DEPLOY_ALLOWED_SIGNERS` to an
   allowed-signers file (`ssh-keygen -Y verify` format) instead or as well.

   A deploy also ships the client: each connected machine updates itself at its
   next `dibs` command, and `/admin` lists machines still behind. Approving a
   deploy approves that. Revisit if a bad release reaches machines before anyone
   notices: add a soak period before clients follow.

   When the pinned Beads version brings schema migrations, the deploy stops
   before switching and says so. Migrating is one-way: the previous release
   cannot serve a migrated database, so rollback after that point is a fix
   forward or a restore. Rerun with `--migrate` to consent; the deploy stops
   core, takes a backup, migrates every hub database, then starts the release.
   Revisit if: deploys are rerun with `--migrate` by reflex, without anyone
   reading why they stopped. Then the stop is ceremony: migrate after the backup
   automatically and keep only the no-rollback warning.

4. After loopback checks pass, compare `tailscale serve status` with the port
   table and add the private routes. On the hub host, the route changes required
   `sudo -n` because the unprivileged user lacked permission.

   ```bash
   sudo -n tailscale serve --bg --https=10000 "unix:$HOME/.config/beads-hub/serve.sock"
   sudo -n tailscale serve --bg --https=10443 http://127.0.0.1:18133
   tailscale serve status
   ```

   Verify off-tailnet that 10000 and 10443 are unreachable. From the tailnet,
   connect with the project pin, make a disposable issue and check its history.
   Check that the read-only automation token gets 403 for a write.

5. For explicit code rollback run
   `bash ~/services/beads-hub/current/hub/deploy.sh rollback <prior-full-sha>`
   from the same `main` checkout. The target must already be prepared and be an
   ancestor of this repo’s `origin/main`. Database and OAuth state stay outside
   release rollback. Public OAuth stores its local client, consent, and token
   state in `~/.local/state/beads-hub/oauth/oauth.sqlite`. The same explicit
   public flag is required to keep MCP enabled on rollback. An activation
   failure restores the prior public unit state and the prior release’s reclaim
   timer. Rolling back to a release before the timer removes its units.

The reclaim timer checks every two minutes. It runs
`bd reclaim --older-than 10m` against the hub workspace. Claims have a
five-minute lease, then a ten-minute grace period before they are eligible to
return to open. The service loads `deploy.env`, so the timer honors the same
optional `BEADS_SYNC_WINDOWS_UTC`, `BEADS_SYNC_LOCK` and `BEADS_SYNC_UNIT`
constraints as releases: it skips configured windows and runs only when it can
take a shared lock on the release lock and any configured lock file. Check it
with `systemctl --user list-timers beads-hub-reclaim.timer` and
`journalctl --user -u beads-hub-reclaim.service`.

To release an abandoned claim without waiting for it to lapse, there are two
paths (decision 0004).

From a phone or any browser, open `/admin` → Claimed work. Held beads are listed
stalest first, with the holder, when the claim started and when its lease was
last renewed. Open the row, optionally say why, tick the confirm box and press
Release claim. The hub re-reads the bead and writes nothing if its holder or
last write changed since the page loaded, a release and re-claim by the same
holder included. It then clears the holder, reopens the bead and adds the note
in one update that core applies only while the revision and holder are still the
ones it read (`expected_version`, `expected_assignee`, never `force`), recorded
as `owner/admin`. A dispatched bead goes straight back to the queue, and a PR
the old holder armed can still merge itself; the row says so.

For coordinator agents that triage without you, grant their machine once:

```bash
~/services/beads-hub/current/hub/grant-release.sh <machine>
~/services/beads-hub/current/hub/grant-release.sh --revoke <machine>
```

Then on that machine, `bdh unclaim <id> --force --reason "<why>"`. The release
names the current holder (core's `expected_assignee`), so it cannot take a claim
that has since moved, and core records which session released it. `force` itself
stays refused at the gateway.

## Optional standalone GitHub OAuth listener

For the installer listener with owner approval, use
[ChatGPT and Claude](#chatgpt-and-claude) instead. Keep this standalone listener
disabled when using approval codes.

Set `BEADS_PUBLIC_URL` and `BEADS_GITHUB_OWNER_ID` in `deploy.env` before a
release with `--enable-public`.

With the owner's approval, create the GitHub OAuth App in **Settings → Developer
settings → OAuth Apps → New OAuth App**. Use **Application name** `Dibs`,
**Homepage URL** the value of `BEADS_PUBLIC_URL`, and **Authorization callback
URL** that same origin with `/auth/callback/github` appended. The optional
description is `Shared agent task queue`. Leave device flow off. Use the GitHub
account that matches `BEADS_GITHUB_OWNER_ID` in `deploy.env`.

| Credential                       | Mode 0600 destination under `~/.config/beads-hub`         |
| -------------------------------- | --------------------------------------------------------- |
| `BEADS_HUB_GITHUB_CLIENT_ID`     | `hub.env` as `BEADS_GITHUB_CLIENT_ID`                     |
| `BEADS_HUB_GITHUB_CLIENT_SECRET` | `github-client-secret`                                    |
| `BEADS_HUB_OAUTH_SIGNING_KEY`    | `oauth-signing-key`, at least 32 random bytes hex encoded |

The public gateway uses Better Auth for OAuth and the MCP SDK for Streamable
HTTP. Use [hub.env.example](../hub/hub.env.example) with the connectors' exact
redirect URLs. Activate the same merged SHA with the opt-in flag. This starts
and probes the public listener on loopback.

```bash
git show "$release_sha:hub/deploy.sh" | bash -s -- deploy "$release_sha" --enable-public
```

After the OAuth readiness check passes, enable Funnel as a separate operator
action. Ensure the tailnet policy grants Funnel capability and HTTPS certificate
provisioning.

```bash
tailscale funnel --bg --https=443 http://127.0.0.1:18132
tailscale funnel status
```

Verify from off-tailnet that unauthenticated MCP requests return 401. To
withdraw public access, run `tailscale funnel --https=443 off` and
`systemctl --user disable --now beads-hub-public.service`. Deploying without the
opt-in flag also stops and disables the public unit. Funnel is a separate
operator action. Remove any existing hub Funnel mapping before returning to a
private release.

Both JavaScript listeners close stalled HTTP headers after 10 seconds, close
idle keep-alive connections after 5 seconds, and return HTTP 408 if the request
body takes more than 10 seconds. The rate limit is 240 requests per client and
2,400 per listener per minute. Keep the listeners on loopback. Only listeners
behind a front door that replaces `X-Forwarded-For` read it: the Funnel
listeners (18132, 18135), the private Serve socket, and 18133 when the proxy
profile fronts it. Elsewhere a local process could forge the header, so 18133 on
a Tailscale hub budgets each bearer token instead.

## Releasing a core

1. Keep the source commit, archive checksum, toolchain and build flags in
   `hub/prepare-core.sh`. The release tag hashes this recipe and
   `hub/core-memory-author.patch`. When changing either, remove the old
   `hub/core-linux-*.pin` files in the same PR. Deploys of this interim revision
   require Go.
2. Run **Release hub core** on main. The workflow builds Linux amd64 and arm64
   from scratch, each on its own runner, checks the hub version and runs the
   real gateway contract, including authenticated memory authorship, before
   creating a GitHub release. The asset must be publicly readable for anonymous
   installs.
3. Review the run summary and submit each arch's SHA-256 and URL line as
   `hub/core-linux-amd64.pin` and `hub/core-linux-arm64.pin`. The contract job
   downloads through the deploy installer and compares the bytes to the source
   build before running the gateway tests. Verify release preparation on Linux
   without Go after the pins land.

## Upgrading an existing hub

To change the Beads core or client version, update the pins in
`hub/prepare-core.sh` and `scripts/install-binary.sh`. The CI `contract` job
(`scripts/contract/run.sh`) then runs the gateway in front of that real core and
drives it with that client: create, the acceptance refusal, claim, heartbeat,
human gates and close. A core change the gateway does not handle fails there,
not on the hub. Run it locally on Linux with `scripts/contract/fetch.sh <dir>`
and `scripts/contract/run.sh <dir>/core/bd <dir>/bd <dir>/dolt`.

Before switching releases, disable any retired browser unit with
`systemctl --user disable --now beads-hub-board.service`, remove its unit file
from `~/.config/systemd/user`, run `systemctl --user daemon-reload` and remove
its Serve route after verifying the destination. Retire its token.

Stage a fresh 32-byte hex bearer on each client in
`~/.config/beads-hub/<name>.gateway.token` (0600). In the hub's 0600 `cli.json`,
use one entry per machine keyed by name, with `sha256` (digest of the bearer
without the newline) and `tools` (allowed operation names from `hub/cli.js`,
including `context`). The installer registers these automatically on new setups.
Reinstalling preserves restricted scopes. Use `previous_sha256` temporarily for
the old credential during a live rotation. Optionally pin running legacy
heartbeat workers with a `holders` map from issue ID to the existing full
machine-qualified holder. Remove pins when leases end.

Test the new credentials through 10443 before redirecting 10000 to the service
socket. Reconnect and check every client, including active claims. Only then
remove old client entries from `core-tokens`, drop previous digests and retire
old client files. Never restore direct Serve access to core during rollback. Use
a gateway-capable release. CLI writes get their actor or comment author from the
machine token. When the credential names a session, every write acts as
`<machine>/<agent>/<session hash>`, so concurrent sessions on one machine hold,
renew, close and comment as themselves. An assignee may be the machine or the
session. Metadata is descriptive, not proof of identity. Issue delete and sweep
have no gateway routes.

## Read-only graph access

The v1.4.0-rc.4 HTTP client refuses the reads behind `bd graph --all`,
`bd graph <epic>` children and `bd swarm status`. Viewers use stock `bd` in
server mode against Dolt instead, as the SELECT-only user `beads_ro`. Writes
stay on the HTTP client and fail here with Dolt error 1142.

On the hub host, once:

```bash
umask 077
openssl rand -hex 24 > ~/.config/beads-hub/dolt-readonly-password
printf "CREATE USER IF NOT EXISTS 'beads_ro'@'%%' IDENTIFIED BY '%s'; GRANT SELECT ON beads_hub.* TO 'beads_ro'@'%%';\n" \
  "$(cat ~/.config/beads-hub/dolt-readonly-password)" | ~/services/beads-hub/current/hub/dolt-root.sh sql
```

The grant lives in the Dolt privileges file, so releases keep it. Forwards
arrive from loopback, which is why the user's host is `%`. Revoke with
`printf "DROP USER 'beads_ro'@'%%';\n" | ~/services/beads-hub/current/hub/dolt-root.sh sql`.

Viewers reach Dolt through an SSH forward from their own machine, so the SQL
port is never offered to the whole tailnet:
`ssh -N -L 13306:127.0.0.1:18130 <hub-ssh-host>`. If an older setup still serves
it with `tailscale serve --tcp=13306`, turn that off with
`sudo tailscale serve --tcp=13306 off`.

On a client, copy the password to a mode 0600 file and wrap the v1.3.4 CLI,
which matches the server schema. Use a workspace outside all repositories with a
server-mode `metadata.json` naming host `127.0.0.1`, port 13306, `beads_hub`,
the hub project ID and `"dolt_server_user": "beads_ro"`.

```bash
export BEADS_DIR="$HOME/.local/share/beads-hub/readonly/.beads"
export BD_BACKUP_ENABLED=0 BEADS_DOLT_SERVER_MODE=1 BEADS_DOLT_AUTO_START=0
export BEADS_DOLT_SERVER_HOST=127.0.0.1 BEADS_DOLT_SERVER_PORT=13306
export BEADS_DOLT_SERVER_DATABASE=beads_hub BEADS_DOLT_SERVER_USER=beads_ro
export BEADS_DOLT_PASSWORD="$(cat ~/.config/beads-hub/dolt-readonly-password)"
bd graph --all --html > graph.html
bd swarm status <epic-id>
```

v1.3.4 ignores `BEADS_DOLT_PASSWORD_COMMAND`, so set the password itself.

For a live tree, board and dependency view, run
[b9s](https://github.com/vanderheijden86/b9s) from the same workspace with the
same environment. It takes the user from `metadata.json`, not
`BEADS_DOLT_SERVER_USER`, and falls back to `root`. It sends the password only
to endpoints listed in `B9S_TRUSTED_DOLT_ENDPOINTS`, so set that to
`127.0.0.1:13306`. Its writes fail with the read-only user.

## ChatGPT and Claude

For workspace and chat setup, see
[Connect a workspace](chat.md#connect-a-workspace). The owner page shows the MCP
address when OAuth is enabled. Keep the connection scoped to the intended
projects and tools. Each connection supports up to 256 active attribution
sessions. Expired records are removed on the next session start. Revoking the
grant removes its sessions immediately.

Chat apps connect over MCP with OAuth on the installer listener. The owner
approves each connection with a 12-character code. No GitHub login is needed.
Their servers, not your devices, fetch the hub, so the hub needs a publicly
trusted certificate: a private CA works for `dibs` but blocks chat apps.

One-time setup on the hub:

1. Add an exact `redirect_uris` array to `enroll.json` with the callback URI
   each app shows when you add the connector. For example ChatGPT uses
   `https://chatgpt.com/connector_platform_oauth_redirect` and Claude
   `https://claude.ai/api/mcp/auth_callback`; copy the one your app displays.
2. Write a fresh signing secret to `oauth-signing-key` (mode 0600):
   `umask 077; openssl rand -hex 32 > ~/.config/beads-hub/oauth-signing-key`.
3. Deploy (or restart `beads-hub-automation.service` after a deploy has already
   created `~/.local/state/beads-hub/oauth`). Use a single public issuer and
   keep the
   [standalone GitHub listener](#optional-standalone-github-oauth-listener) off.
   Grants live in `oauth/join.sqlite`.

Each connection:

1. In ChatGPT developer mode create a custom app, or add a custom connector in
   Claude. Both need a plan that allows custom connectors. Use OAuth and
   automatic registration. Name the connector **Dibs** and enter
   `https://<host>/mcp` once per app. The owner selects tools in one or more
   spaces during approval.
2. Keep the connection tab open and open the owner page
   `https://<host>:10000/admin`: **Tailscale**, on the owner's device with
   Tailscale on; **proxy**, in any browser, signed in with the owner key or a
   passkey. You can also follow the approval link on the connection screen from
   an authorized device. Match the 12-character code. Select only the tools
   needed in each space.
3. Return to the connection tab, wait for consent and select **Allow**. The
   server assigns the actor and checks the grant on every call; the subject,
   client and audience must all match. ChatGPT caches the connector’s tool list
   until you select **Refresh**. Do that after an update. Existing household
   grants keep their permissions. The old add and list names map to add_items
   and list_items. Each of done, edit and reopen authorizes only its
   corresponding action in update_items. For example, a done-only grant cannot
   rename or reopen. Legacy grocery adds need list access to match existing
   items. To expand access, reconnect, match the code, approve the needed tools
   and select **Allow** again.

## Revocation and recovery

See [Off-host recovery and access incidents](recovery.md) for encrypted push and
restore, a lost owner key, a stolen laptop or a leaked agent token.

Replace `automation.json` atomically with the revoked entry removed. The gateway
reads both registries for every request. Revoke a CLI machine with
`scripts/disconnect-machine.sh <name>` or atomically remove its entire
`cli.json` entry. For code-approved OAuth, revoke the saved grant on the private
admin page and disconnect the connector. Only the standalone GitHub listener
uses a GitHub OAuth App grant.

In `~/.local/state/beads-hub/dolt/beads_hub`, inspect `dolt log` and
`dolt diff <parent> <commit>`. Correlate issue history with the gateway journal.
On the hub host, export
`DOLT_ROOT_PATH="$HOME/.local/state/beads-hub/dolt-config"` for backup, restore
and revert commands, or configure a Dolt author separately on a recovery
machine. Prefer a compensating edit if that will preserve later work. For a Dolt
revert, take a fresh backup, stop the timer and entry services, wait for the
backup unit, then stop Dolt. Rehearse `dolt revert <commit>` on a restored copy
before applying the inverse commit. Restart Dolt, entry services and timer, then
check the affected issue and dependencies.

Snapshots under `~/.local/share/beads-hub/backups` are pruned after each backup
to the newest 3 plus the newest of each of the last 7 UTC days
(`hub/prune-backups.sh` owns the rule). Every deploy takes one. For host loss,
[push an encrypted copy with config and workspaces](recovery.md). For a local
snapshot alone, keep config and workspace metadata separately. Rehearse in a
temporary directory with
`dolt backup restore file:///absolute/path/to/snapshot beads_hub`. Verify
history and issue counts. For production restore, pause as above, move the old
database aside, put the verified `beads_hub` directory in its place and retain
workspace metadata. Start services and check the project ID and queue before
reopening ingress. Keep the displaced directory until verified.

## Cutover

Pick a quiet window and inventory open work. Stop legacy writers before
archiving the old database and JSONL exports together. Verify the archive
independently. Recreate agreed active issues in the fresh hub with their
historical IDs in the notes, link in-flight PRs, then restore dependencies
between the new IDs. Switch the claim workflow after the CLI and connectors pass
smoke checks. Preserve installed Git hooks and local paths. Configure the hub in
agent shells independently of legacy Beads maintenance and verify a normal
commit and checkout in a disposable worktree before retiring it.

## Optional public CLI installation

Reserve Funnel port 443 for either this installer or the OAuth MCP service. Keep
Serve port 10000 private and mapped to the service socket as shown above. On
upgrade, repeat the port 10000 command after deployment. Keep the configuration
directory mode 0700. TCP approval attempts are refused. Only Tailscale Serve may
supply the Tailscale-User-Login header there. Protect the service account. Never
forward a public proxy to that port. For a hub without Tailscale, follow
[Without Tailscale](#without-tailscale) instead.

Create a mode 0600 `~/.config/beads-hub/enroll.json` with the hub DNS name and
the owner's exact Tailscale login. Initialize `cli.json` to `{}` with mode 0600
only if it does not exist. Deploy normally, then enable the separate listener.

```json
{ "host": "hub.example.test", "owner": "operator@example.test" }
```

```sh
tailscale funnel --bg --https=443 http://127.0.0.1:18135
```

Give clients one link, `https://<your-host>/join`. It serves the
[client guide](client.md) with your host filled in. **Copy invite for an agent**
on `/admin` copies that link with the steps an agent follows: run the install,
send you the pending line, then list one ready task with `dibs ready --limit 1`.
The invite holds no key or token, so you still match the code and approve. Links
expire after ten minutes or on gateway restart. Three machines from one network
can wait for approval at once; a fourth is refused until one is approved or
expires. An IPv6 network is its /48. To enroll a team from one office, add
`"pending_per_network": 10` (1 to 256) to enroll.json and restart the automation
service. The hub-wide cap of 256 waiting requests stays; a full queue refuses
new requests rather than dropping waiting ones. The first refusal for each
network logs one `enrollment_flood` line to the automation journal, and the
approval page names the source network and how many others from it wait. The
owner checks the code on a signed-in tailnet device before approving the new
client. Revoke with `scripts/disconnect-machine.sh <client-name>`. To disable
public CLI access, turn off the 443 Funnel, move enroll.json aside and restart
the automation service. Existing private access remains available.

## Without Tailscale

A plain VPS or home server can run its own reverse proxy instead of Tailscale
Serve and Funnel
([decision 0007](decisions/0007-front-door-without-tailscale.md)). The proxy
keeps the same ports, 443 for the installer and 10000 for owner approval, so
clients and the installer work unchanged. Approval then uses an owner key
instead of a Tailscale login.

1. Point a public DNS name at the host and set it as `BEADS_EXPECTED_HOST`. Add
   `BEADS_FRONT_DOOR=proxy` to `deploy.env`.
2. Make the owner key on the hub host. Save the key in your password manager;
   the hub keeps only its digest.

   ```sh
   key=$(openssl rand -hex 32); echo "$key"
   printf %s "$key" | sha256sum | cut -d' ' -f1
   ```

3. Write `enroll.json` (mode 0600) with the digest. Deploy refuses
   `BEADS_FRONT_DOOR=proxy` with any other approval.

   ```json
   {
     "host": "hub.example.test",
     "approval": "owner-key",
     "owner_key_sha256": "<64 lowercase hex characters>"
   }
   ```

4. Install Caddy and use this profile. Caddy gets certificates automatically and
   replaces client `X-Forwarded-*` headers, which the per-network limits rely
   on. Only approval paths go through on 10000; core, Dolt and the CLI and
   automation listener get no route. Replace `<owner-cidr>` with the owner's
   source address or trusted network as seen by Caddy, such as a WireGuard
   subnet. Keep the public installer on 443 accessible to joining devices.

   ```caddyfile
   hub.example.test {
     reverse_proxy 127.0.0.1:18135
   }
   hub.example.test:10000 {
     @owner {
       remote_ip <owner-cidr>
       path /admin /admin/login /admin/login/* /admin/passkey /admin/passkey/* /approve/*
     }
     handle @owner {
       reverse_proxy 127.0.0.1:18133
     }
     respond 404
   }
   ```

   Remove the `remote_ip` line only if you deliberately want approvals from any
   network. On an internet-facing host this exposes the sign-in page and
   approval routes to everyone. Anyone with a stolen owner key or valid session
   cookie can then approve requests from anywhere.

   Caddy listens on 443 and 10000 on every address, so its reload fails with
   `bind: address already in use` if any other program listens on either port,
   even on another loopback address. Check before you reload:

   ```sh
   sudo ss -ltnp '( sport = :443 or sport = :10000 )'
   ```

   If another program must keep its listener, put `default_bind` with the
   address the hub's DNS name points at in the global options block (the block
   in braces at the top of the Caddyfile, added if there is none yet), so Caddy
   listens only there:

   ```caddyfile
   {
     default_bind <the host's address>
   }
   ```

   Then apply it with `sudo systemctl reload caddy`. A failed reload keeps the
   previous config running; `journalctl -u caddy` shows why it failed.

5. Deploy, open `https://<host>:10000/admin`, sign in with the key and approve
   the hub host's own machine from `/join`; decision answers run through it
   ([Enroll the hub host's own `dibs`](#enroll-the-hub-hosts-own-dibs)).
   Sessions last 12 hours. On `/admin`, choose **Sign out all devices** to end
   all owner sessions immediately, including this one, without restarting. The
   owner key and registered passkeys still work. Restarting the automation
   service also ends all sessions. To rotate the key, replace the digest and
   restart `beads-hub-automation.service`.

6. Optional, recommended: add a passkey. Signed in with the key, open
   **Passkeys** on `/admin` and add one on each device you approve from. The
   sign-in page then offers **Sign in with a passkey**; the key stays as
   recovery and is the only way to add or remove a passkey. Passkeys live in
   `passkeys.json` (mode 0600) in the hub config directory. A hub set up before
   passkeys needs the `/admin/login/*` and `/admin/passkey*` paths added to its
   Caddy matcher.

With a private CA instead of ACME (Caddy's internal CA, step-ca, a `.lan` name),
give each client the root certificate and its SHA-256 out of band; see
[Private CA](client.md#private-ca). Add `"private_ca": true` to `enroll.json`
and restart `beads-hub-automation.service`, so `/join` leads with the pinned-CA
install block; the hub never serves the CA itself. Chat apps need a publicly
trusted certificate ([ChatGPT and Claude](#chatgpt-and-claude)). For Caddy's
internal CA, put this global options block first in the Caddyfile above:

```caddyfile
{
  local_certs
}
```

The root is then
`/var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt` for the apt
package, created when Caddy first loads this profile. It is mode 0600 and owned
by the `caddy` user, so read it and its pin with `sudo cat` and `sudo sha256sum`
on the hub host. The root certificate is public; only Caddy's `root.key` beside
it is secret. Clients never need the CA in the system store.

`scripts/join.sh` and the cloud hook take the same `BEADS_HUB_CA` and
`BEADS_HUB_CA_SHA256` as the installer. Not covered yet: installer and connector
wording that still names Tailscale.

## Conventions

Write the labels, priorities and areas you want agents to use in
`~/.config/beads-hub/conventions.md`, starting from
[conventions.md.example](../hub/conventions.md.example). Enrolled clients read
it with `dibs conventions`; the gateway reads the file on each request, so edits
need no restart. Without the file, `dibs conventions` says the hub has none.

## Write policy

Conventions explain the rules. To enforce one, put it in
`~/.config/beads-hub/policy.json`:

```json
{ "require_acceptance": true }
```

The gateway then refuses any new work issue without acceptance criteria, from
`dibs`, MCP, HTTP tools and batch creates alike, before it reaches core. The
refusal tells the caller to add `--acceptance`. The file is read on each write,
so edits need no restart. Without it, nothing is enforced. An invalid file
refuses writes with 503 until the owner fixes it. Household and custom spaces
are not affected.

Set `"memory_actors": ["owner-machine"]` to allow work-queue memory writes only
from the listed machine credentials. Use an empty list to refuse all memory
writes. `dibs prime` shows the machine that last wrote each memory through the
gateway. Entries stored before attribution display an unknown author until an
authorized machine updates them.

Revisit if: acceptance criteria turn into filler ("done when done"), or refusals
in the gateway log mostly hit quick notes rather than real work. Then narrow the
rule (for example to bugs and P1/P2) instead of adding exceptions.

Add `"projects": ["repo:*", "personal"]` to require every new work issue to
carry exactly one project label: `repo:<name>`, or `personal` for the owner's
own tasks. A trailing `*` matches any suffix. Each project then has its own
queue (`dibs ready --label repo:myapp`), and the owner can see their own tasks
with `dibs list --label personal`. The refusal names the labels and an example.
ops-sync and auto-deploy label their incidents already; set `betterstack_repos`
in `ops.json` (`{"heartbeat:<id>": "beads-hub"}`) for monitors outside the app.

Revisit if: agents pick a project label at random to get past the refusal, or
work that spans projects keeps being refused. Then link one bead per project
rather than allowing several labels.

Human gates follow Principle 5 by default: a `decision` or `task` reason (see
[conventions.md.example](../hub/conventions.md.example)). A refusal shows the
rule, what failed, and a corrected example built from the caller's valid fields.
Set `"human_gate": false` to accept any reason, or replace the format:

```json
{
  "human_gate": {
    "rule": "Ask the owner one plain question.",
    "schema": { "type": "object", "required": ["ask"] },
    "examples": [{ "ask": "Renew the subscription?" }]
  }
}
```

`schema` is a JSON Schema; every example must pass it, or the policy is invalid.
The inbox renders only Principle 5 gates as cards; others show their raw text.
Custom spaces check gates against Principle 5.

## Optional household board

For a new setup, [create a named personal space](#create-a-space). The following
instructions cover the original space named `household` and its dedicated
private credentials. An existing board can join the Dibs connector as it stands.
No data move is needed.

The tailnet gateway serves a second Beads database on a separate authenticated
loopback core. Each board has its own registry. Grant a front door one fresh key
per board. Use the same actor name across registries if needed. Never copy a key
between boards. The server chooses the project, upstream token and actor.
Tailnet household access needs no public listener, enrollment or OAuth changes.

For [ChatGPT and Claude](#chatgpt-and-claude), provision this board first, then
restart automation. The installer listener exposes the household resource when
the board is configured and code approval is enabled. Older single-board grants
stay scoped to their original board. The separate standalone GitHub listener
requires `BEADS_PUBLIC_HOUSEHOLD=1` in `hub.env` to expose this resource.

Provision once on the service host with Dolt running. Check the new paths and
database are unused. In a fresh Bash shell as the service user run

```bash
set -eC
umask 077
config="$HOME/.config/beads-hub"
state="$HOME/.local/state/beads-hub"
test ! -e "$state/dolt/beads_household"
mkdir "$state/household"
cd "$state/household"
git init -q
"$HOME/services/beads-hub/bin/bd" init --server --external --server-port 18130 \
  --skip-hooks --skip-agents --prefix home --database beads_household
openssl rand -hex 32 > "$config/household-token"
printf '{}\n' > "$config/household.json"
```

Deploy normally. The release probes the second core and both gateway routes.
Backups include the second database under `household` beside the work snapshot.

Give each front door a unique actor and a random 32-byte bearer (64 hex
characters). Store the bearer in the front door's secret store. Keep the core
token on the hub. Put only the SHA-256 digest of the bearer text without a
newline in the mode 0600 `household.json` registry. For example

```json
{
  "kitchen": {
    "sha256": "<64 lowercase hex characters>",
    "tools": [
      "add_items",
      "list_items",
      "update_items",
      "plan_meal",
      "shopping_list"
    ]
  }
}
```

Limit the tools array as needed. To revoke one actor, run the following in
`~/.config/beads-hub` as the sole writer. Both routes recheck every request.

```bash
(umask 077 && tmp=$(mktemp ./household.XXXXXXXX) && jq 'del(.kitchen)' household.json > "$tmp" && mv "$tmp" household.json)
```

Call `https://<host>:10443/household` from a trusted backend with tailnet
access. Send `Authorization: Bearer <key>` and JSON on every POST. Keep the key
out of browser code. Use Streamable HTTP MCP at `/mcp` or send the arguments
directly to `/tools/<name>` under that base.

| Tool          | Example arguments                                                                       |
| ------------- | --------------------------------------------------------------------------------------- |
| add_items     | `{"title":"Milk","shopping":true}` (omit shopping for a to-do)                          |
| add_items     | `{"items":["Milk","Eggs","Bread"],"shopping":true,"idempotency_key":"trip-1"}`          |
| list_items    | `{"kind":"shopping","status":"open","search":"milk"}`                                   |
| list_items    | `{"ids":["home-abc","home-def"]}`                                                       |
| update_items  | `{"items":[{"title":"Milk","reason":"completed"},{"title":"Eggs","reason":"removed"}]}` |
| update_items  | `{"items":[{"id":"home-abc","reopen":true,"new_title":"Oat milk"}]}`                    |
| plan_meal     | `{"date":"2027-01-03","title":"Soup","ingredients":["Carrots"]}`                        |
| shopping_list | `{}`                                                                                    |

For to-dos, send `due_at` (native Beads deadline) or `remind_at` (Dibs inbox)
with a time zone, for example `2027-01-03T17:00:00+01:00`. Set either field to
`null` in an update to clear it. Filter by `due_before` and `due_after`. Project
tools also accept deadlines on create, update and list. The automation service
scans open personal reminders every ten seconds and on startup. The versioned
metadata change moves the reminder into the inbox. Use `list_items` with
`{"inbox":true}` to read delivered entries. Closing an item or changing its
reminder removes the previous entry.

For both lists, pass `next_cursor` back as `cursor` until absent, including
after an empty filtered page. Shopping entries with an `id` can be marked done
individually. Ingredients with a `meal_id` disappear when that meal is done.
List defaults to open. Filter by status (open or closed), kind (todo, shopping
or meal) and case-insensitive text in titles or descriptions. Pass up to 40
exact IDs without a cursor to look up items across both statuses.

Update takes 1–40 changes in one transaction. Use one entry per item, with an ID
or an exact case-insensitive title. Open matches take precedence over closed
ones. On ambiguity nothing changes. Ask which candidate and retry by ID. Closing
keeps the item and its first `close_reason` until reopened. Use `completed` for
bought or finished and `removed` for cancelled. Rename with `new_title`, alone
or alongside a status change.

Add takes one title or 1–40 titles in one transaction. Matching open groceries
ignore case and merge by increasing `quantity` (one if absent). The receipt
marks them `merged`. This includes repeats within a batch. Multiple existing
matches return candidates without writing. For add_items and plan_meal use a
fresh optional `idempotency_key` per request. Retrying identical input as the
same actor returns the original receipt, even after edits. Changed input
conflicts. Without a key, check the list after an uncertain write before
retrying.

## Approval codes for people, agents and apps

Run `BEADS_HUB_HOST=hub.example.test scripts/join.sh app ./app.key` (or
substitute `person` or `agent`). Keep the key file private. Match the 12
characters on the owner page within ten minutes (see
[Approve on a phone](#approve-on-a-phone)). Select only the needed tools under
each space. Use the file contents as a bearer on the private tool routes. No CLI
scopes are issued for these clients. Machine installers and cloud keys use work
CLI scopes. For chat apps over OAuth, see
[ChatGPT and Claude](#chatgpt-and-claude).

## Create a space

On the Linux hub, choose a unique lowercase alphanumeric name (2–20 characters,
starting with a letter), an unused loopback port from 18200 through 18299 and a
subset of either the project tools or the personal tools. Check the slice budget
first. Each new core has a 128 MiB ceiling. This command creates a new database,
starts the service and restarts automation, expiring pending requests.

```bash
cd ~/services/beads-hub/current
flock -n ~/services/beads-hub/deploy.lock ./node hub/create-space.js garden 18201 list ready create close
```

The example creates `beads_space_garden` with its own project and core
credential. No clients receive access automatically. Approve an app for selected
garden tools on [Dibs](#chatgpt-and-claude). The private project endpoints
`/garden/tools/<tool>` and `/garden/mcp` still work.

For a personal space, choose an unused name and port and run this instead.

```bash
flock -n ~/services/beads-hub/deploy.lock ./node hub/create-space.js errands 18202 add_items list_items update_items shopping_list plan_meal
```

Personal spaces use the shared connector. Keep project and personal tools in
separate spaces. In a new Dibs connection, `list_spaces` shows approved names
and the current time. Tools include the space name, such as
`errands__shopping_list` or `garden__ready`. The
[item examples](#optional-household-board) use the same arguments. Privately
enrolled apps with tool grants can also use the private listener's `/mcp`.
Reconnect older OAuth apps to select more spaces. The standalone GitHub listener
keeps its existing single-board routes.

### Project spaces on the command line

To let a connected machine use the space from the command line, run on the hub:

```bash
~/services/beads-hub/current/hub/grant-space.sh <machine> garden        # every garden tool
~/services/beads-hub/current/hub/grant-space.sh <machine> garden ready  # only ready
~/services/beads-hub/current/hub/grant-space.sh --revoke <machine> garden
```

The grant takes effect on the next request. On that machine,
`dibs --space garden ready` (or any native command) works in a workspace of its
own, connected once to `/garden` on whichever hub endpoint the machine uses (the
private listener or the installer's public one). The machine's work credential
is reused; the grant decides what it may do in the space, capped by the space's
tools (see `spaceOperations` in `hub/cli.js` for the CLI operations each tool
allows). The work write policy does not apply to spaces. `dibs health` lists
every space and whether the machine may use it.

Inspect `systemctl --user status beads-hub-space@garden` and the private
`~/.local/state/beads-hub/spaces/garden` directory if creation fails. Keep
partial data for recovery. To narrow the toolset, edit the tools array in
space.json there and restart automation. Previously approved tools can become
active again if restored. The normal backup includes a separate
`beads_space_garden` snapshot. Older releases without space support cannot serve
or back up additional spaces.

## Human gate alerts

Each open human gate goes to its approvers through a decision channel: GitHub
issues, Telegram or Matrix
([Choose decision channels](#choose-decision-channels)). Agents raise one with
`dibs gate create --type=human --blocks <id> --reason '<JSON>'`, passing
[task or decision JSON](../hub/conventions.md.example); `dibs conventions`
prints the syntax even on a hub without `conventions.md`. Closing a task queues
verification. A decision resolves to the option the approver picks, or to the
recommended one when they accept without choosing. A gate resolved in Beads
closes its ask.

### Enroll the hub host's own `dibs`

`beads-hub-gate-alerts.service` applies every answer by running `dibs` on the
hub host, from `~/.local/bin` of the hub user. Without it an answer is
acknowledged in the channel but the gate stays open, and the run fails with
`spawn bdh ENOENT`. Answers are kept and land once `dibs` works. So, once, as
the hub user on the hub host:

1. Run the install block from the [client guide](client.md) with
   `BEADS_HUB_HOST` set to the hub's own DNS name. On a private-CA hub use the
   [Private CA](client.md#private-ca) block with `BEADS_HUB_CA` and
   `BEADS_HUB_CA_SHA256`.
2. It exits 75. Approve the printed code on the owner page with the work scopes,
   write included, then run the same block again.
3. Check with `dibs health`: `connected=true`, `read=ok` and `write=ok`.

### Timer

`beads-hub-gate-alerts.timer` syncs open gates every 20 seconds. Without channel
configuration it logs the required files and sends nothing. Check
`journalctl --user -u beads-hub-gate-alerts` for errors. The admin page lists
open gates under “Waiting on you”.

It polls instead of following `events:watch` because the events journal is off,
and enabling it adds a journal write to every mutation. Revisit if: something
else needs the journal.

## Choose decision channels

Decisions reach approvers through the channels named in
`~/.config/beads-hub/channels.json` (mode 600):

```json
{ "decisions": ["github"] }
```

The first channel posts new decisions. A channel later in the list keeps
answering decisions it already posted, so you can switch channels without losing
open asks. Without the file the hub uses GitHub when `inbox-app.env` and
`inbox-app.pem` exist, as before. A listed channel that is unknown, or whose own
configuration is missing, stops the run with an error naming it. Each channel
keeps durable state under `~/.local/state/beads-hub/channels/<name>/`.

Channels:

| Name       | Config file (mode 600)           | How answers arrive                              |
| ---------- | -------------------------------- | ----------------------------------------------- |
| `github`   | `inbox-app.env`, `inbox-app.pem` | Closing or commenting on the inbox issue        |
| `telegram` | `telegram.env`                   | A button press, or a reply to the hub's message |
| `matrix`   | `matrix.env`                     | A reply or thread reply to the hub's message    |

Every channel needs the [hub host's own `dibs`](#enroll-the-hub-hosts-own-dibs)
before answers land.

### GitHub

Each open gate becomes one issue in a private inbox repository, opened by a
GitHub App. Placeholders below: `<owner>` is your account or organisation,
`<inbox>` the repository.

1. Create a **private** repository `<owner>/<inbox>` for the inbox alone. Gate
   text and evidence land there.
2. Create a GitHub App under **Settings → Developer settings → GitHub Apps → New
   GitHub App** (for an organisation, under its settings). Any name and homepage
   URL. Turn **Webhook** off. Under **Repository permissions** set **Issues** to
   **Read and write**; **Metadata** read-only is added for you. Nothing else.
   Allow installation only on this account.
3. On the App's page note the **App ID**, then **Generate a private key**. Move
   the downloaded `.pem` to the hub as `~/.config/beads-hub/inbox-app.pem`
   (mode 0600) and delete other copies.
4. **Install App**, choose **Only select repositories** and pick `<inbox>`.
5. Write `~/.config/beads-hub/inbox-app.env` (mode 0600):

   ```sh
   INBOX_APP_ID=<App ID>
   INBOX_REPO=<owner>/<inbox>
   # Optional. Who is assigned and may answer; defaults to the repo owner.
   INBOX_ASSIGNEE=<github login>
   # Optional. Up to ten logins with access to the repo; replaces the above
   # for every gate, pending ones included.
   INBOX_APPROVERS=<login>,<login>
   ```

6. Put `github` first in `channels.json`, or leave the file out: GitHub is the
   default when both files exist.

Close an issue to accept: a task reports done, a decision takes the recommended
option. To choose differently, comment first as a listed approver; the last such
comment wins. Any approver can close it, and the hub reopens issues closed by
anyone else. Tokens are minted per run, scoped to the inbox repo and issues.

### Telegram

From a phone: sign in to the owner page, follow **Get these on your phone:
connect Telegram** (`/admin/telegram`), paste a new bot's token, open the bot
from the link and press Start, then press Check. The link carries a one-time
code, so only the account that opens it becomes the approver. The hub writes
`telegram.env`, then lists `telegram` first in `channels.json` (keeping any
channel already listed, or GitHub if it was in use) and sends a test message.
The page connects one bot; to change it, remove `telegram.env` first. The hub
host still needs its [own `dibs`](#enroll-the-hub-hosts-own-dibs).

By hand:

1. Create a bot with BotFather and keep it for the hub alone. Telegram hands
   each update to one reader, and a bot with a webhook can't be polled.
2. Send the bot any message from your account, so it may write to you. Your
   numeric user id is the chat id of that private chat.
3. Write `~/.config/beads-hub/telegram.env` (mode 600):

   ```sh
   TELEGRAM_BOT_TOKEN=<token from BotFather>
   TELEGRAM_CHAT_ID=<your numeric user id, or a group id>
   # Optional. Defaults to TELEGRAM_CHAT_ID. Needed for a group chat.
   TELEGRAM_APPROVERS=<user id>,<user id>
   ```

4. Put `telegram` first in `channels.json`, followed by `github` if GitHub still
   has open asks.
5. [Enroll the hub host's own `dibs`](#enroll-the-hub-hosts-own-dibs) if you
   haven't.

Each decision arrives with one button per option, recommended first, and a "None
of these" button that declines. A task arrives with Done and Not done. Reply to
the message to answer in your own words. Presses and replies from anyone not in
`TELEGRAM_APPROVERS` never answer. The hub polls `getUpdates` on the gate-alerts
timer, so it needs no public address.

### Matrix

1. Create a Matrix account for the hub alone and get its access token (for
   example from your client's settings, or a `/login` call). Its own messages
   never answer a gate.
2. Create an unencrypted room, invite the hub account and every approver, and
   accept the invite as the hub. The hub uses the plain Client-Server API, so it
   cannot read end-to-end encrypted rooms.
3. Write `~/.config/beads-hub/matrix.env` (mode 600):

   ```sh
   MATRIX_HOMESERVER=https://<homeserver>
   MATRIX_ACCESS_TOKEN=<hub account access token>
   MATRIX_ROOM_ID=!<room id>:<server>
   # Required. Only these accounts can answer.
   MATRIX_APPROVERS=@<user>:<server>,@<user>:<server>
   # Optional. A homeserver on a private CA: that CA's PEM, absolute path.
   MATRIX_CA_FILE=/home/<user>/.config/beads-hub/matrix-ca.pem
   ```

   `MATRIX_CA_FILE` is trusted for this homeserver's requests only. Verification
   stays on, and no other channel or the system trust store changes.

4. Put `matrix` first in `channels.json`, followed by any channel that still has
   open asks.
5. [Enroll the hub host's own `dibs`](#enroll-the-hub-hosts-own-dibs) if you
   haven't.

Each decision arrives with its options numbered, recommended first, and a last
"None of these" option that declines. A task offers 1 Done and 2 Not done. Reply
to the message, or in its thread, with a number to pick, or in your own words.
Replies from anyone not in `MATRIX_APPROVERS` never answer. The hub pages
through the room's new messages on the gate-alerts timer, so it needs no public
address.

To add another channel, implement `DecisionChannel` in `hub/inbox.js`, register
it in `hub/channels.js` and pass `channelContract` from `hub/inbox-contract.js`.

## Wake an agent for its handoffs

`beads-hub-handoff-wake.timer` checks every minute for open, unclaimed beads
labelled `handoff-<agent>` and POSTs `{"label", "ids"}` to that agent's webhook.
The agent then reads and claims the beads with its own `dibs` credentials, so
the payload carries no bead content and no secret. A bead still unclaimed an
hour later is sent again, and a failed webhook is retried on the next run.
Configure `~/.config/beads-hub/handoff-wake.json` (mode 600; the URL is the only
secret):

```json
{
  "targets": [{ "label": "handoff-example", "url": "https://example.com/wake" }]
}
```

An agent without a webhook, such as one on a laptop, can name a decision channel
instead of a URL. The hub then messages you through that channel with each
bead's id and title, and you start the agent:

```json
{ "targets": [{ "label": "handoff-example", "channel": "telegram" }] }
```

The message is plain text with no buttons. Replying to it answers nothing, and
it never resolves a gate. It resends and retries on the same schedule as a
webhook. `telegram` and `matrix` can send these notices, using their files from
[Choose decision channels](#choose-decision-channels). A target whose channel is
unknown or not configured is logged and skipped, and the other targets still
run.

**Telegram-only bots.** Dibs cannot automatically wake a bot without a webhook.
The Telegram notice goes to you. A second bot cannot rely on seeing messages
from the hub's bot. The [proxy profile](#without-tailscale) also keeps
`/tools/*` private, so an agent key alone cannot claim or close beads through
that proxy.

For a chat-only workflow, open [ChatGPT or Claude](#chatgpt-and-claude) with an
OAuth MCP connection to the bead's space and permission to read, claim and close
work. Copy the bead ID from the notice into the chat and ask:

> Read bead `<id>` and claim it before starting. If the claim fails, stop. Once
> the acceptance criteria are met, close it with a summary of the result.

For automatic wake-ups, use the `url` target above with a webhook receiver that
can run [an enrolled agent](quickstart.md) with write access.

Without `handoff-wake.json` the timer logs once per run and sends nothing. Check
`journalctl --user -u beads-hub-handoff-wake`.

## Post an activity feed

`beads-hub-activity-feed.timer` checks every minute for beads whose status
changed and posts one message per change: claimed, blocked, closed or reopened.
Other edits post nothing. Messages carry the bead's id, title, status, previous
status, actor and time, never its description, notes or any gate. The first run
only records what exists, so enabling the feed posts no backlog. Configure
`~/.config/beads-hub/activity-feed.json` (mode 600; webhook URLs are secrets):

```json
{
  "targets": [
    { "url": "https://example.com/hook" },
    { "url": "https://example.com/slack-hook", "format": "slack" },
    { "channel": "telegram", "labels": ["ops"], "maxPriority": 1 }
  ]
}
```

- `url` with no `format` gets a JSON POST of
  `{"event", "id", "title", "status", "from", "actor", "at"}`.
- `format` `slack`, `discord` or `ntfy` sends one text line in that service's
  incoming-webhook shape.
- `channel` sends the same line through a decision channel's file from
  [Choose decision channels](#choose-decision-channels).
- `labels` keeps beads with any of those labels; `maxPriority` keeps P0 to that
  number.

A failed post is retried each run for a day, then dropped. A delivered one is
never sent again. Without `activity-feed.json` the timer logs once per run and
contacts nothing. Check `journalctl --user -u beads-hub-activity-feed`.

## Approve on a phone

Bookmark `https://<host>:10000/admin` on the device you approve from. With
**Tailscale**, use the owner's Tailscale device: the private Serve socket checks
the original host and owner login, and port 10000 stays off Funnel. With a
**proxy**, sign in with the owner key or a passkey
([Without Tailscale](#without-tailscale)). Form submissions also require the
same origin.

1. Open your bookmark. Match the 12 characters with the device requesting
   access. Deny unfamiliar requests. Select the space and tools, then approve.
   For OAuth, return to the requesting browser to finish.
2. Expand an entry under Saved grants to review access. To revoke the whole
   entry, tick the confirmation and press **Revoke**. The next request must
   authenticate again. After concurrent registry changes, refresh and recheck.

## Where the watch list lives

`ops.json` holds credentials, hosts and anything else only this machine should
know. What ops-sync watches (`workflow_repo`, `workflows`, `workflow_modes`,
`pr_repos`, `reviewed_repos`, `review_exempt_authors`, `auto_merge_author`) may
instead live in `watch.json` beside it, so a private repository can own the list
and a change to it is reviewed like any other. Set `OPS_WATCH` to read it from
elsewhere, such as a checkout of that repository. A key in `watch.json` wins
over the same key in `ops.json`, and the sync says so on stderr until you remove
the duplicate. `watch.json` rejects any other key, naming it. Start from
`ops/watch.json.example`, and keep the real values out of this repository.

## Wake ops-sync from GitHub

By default the ten-minute timer does everything, so a green PR can wait up to
ten minutes for its `codex-review` status and auto-merge. A webhook receiver
wakes two fast passes instead, and the timer keeps running as the safety net and
for everything else (dispatch waits, deploy lag, other sources, the heartbeat).

- **Landing pass** (`sync.py --pr-only`): pull requests opened, pushed to or
  marked ready; reviews submitted; comments on pull requests; check suites
  completed; pushes to `main`, in any `pr_repos` repository. It posts
  `codex-review` and arms auto-merge (or updates branches that fell behind).
- **CI pass** (`sync.py --ci-only`): completed runs of the watched `main`
  workflows in `workflow_repo`.

1. Store a dedicated random GitHub webhook secret in
   `~/.config/beads-hub/workflow-webhook.secret` (mode 0600). Install
   `hub/units/beads-hub-workflow-webhook.service` in `~/.config/systemd/user/`,
   run `systemctl --user daemon-reload` and
   `systemctl --user enable --now beads-hub-workflow-webhook.service`.
2. Route only HTTPS POST `/github` (or the older `/workflow-run`) through an
   operator-managed proxy to `127.0.0.1:18139`. Limit bodies to 1 MiB and
   preserve the raw body and GitHub headers. On each `pr_repos` repository
   configure a JSON webhook with the matching secret for Pull requests, Pull
   request reviews, Issue comments, Check suites and Pushes, plus Workflow runs
   on `workflow_repo` if you want the CI pass.
3. Check a signed ping (204) and a pull request event (202), and confirm the
   pass in `journalctl --user -u beads-hub-workflow-webhook`. For the CI pass,
   also check a watched `main` completion (202) before setting
   `"workflow_webhook": true` in `ops.json`, which stops the timer checking CI.
   Check that repeated failures share one external reference and the next
   passing job closes the open, unclaimed bead with its run URL.

Deliveries are only wakeups: each pass reads the current state from GitHub, so a
forged or replayed delivery can at most cause an extra pass, and the signature
check stops even that. The receiver coalesces bursts and runs each pass under
the timer's lock. A failed pass retries after a minute. Startup runs both passes
once to catch up on missed deliveries. Restart the service after receiver
updates or secret rotation. To roll back, remove `workflow_webhook` from
`ops.json`, then disable the receiver and remove the proxy route and repository
webhooks; the timer alone still lands everything.

## When ops-sync itself fails

Set `heartbeat_url` in `~/.config/beads-hub/ops.json` to a Better Stack
heartbeat URL (period 10 minutes, grace 20). Only an applied run with no errors
pings it. A failure the next run doesn't fix, or a stopped timer, raises one
Better Stack incident, and the next clean run resolves it. A missed ping is the
signal, so the run doesn't fail when Better Stack is unreachable. Read the cause
with `journalctl --user -u beads-hub-ops-sync`.

## Host and backup incidents

Enable the optional `host_health` section of `~/.config/beads-hub/ops.json`
using `ops/ops.json.example`. The ten-minute sync reads the local root
filesystem and the last vps-health CSV sample (UTC timestamp, four resource
fields plus disk level, status, failures). A sample older than 45 minutes, a
failed check, or root usage above 90% opens one dispatch task per host.

Set `read_last_success` to an operator-controlled argument list for a read-only
command through the backup relay. Its first output field must be an ISO 8601
timestamp with timezone. A marker older than 26 hours or an unreadable probe
(including the 20-second timeout) keeps the same task active. Only a fresh
successful sample, healthy disk and current marker together close it.

## Repository switch

1. Obtain owner approval. Land the compatible client first. Record the current
   origin, release pin, deployed SHA and watch, policy and dispatch
   configuration. Check for pending cloud-hook PRs and confirm the required
   checks and GitHub App access.
2. Pause dispatch and ops sync. Stop `beads-hub-autodeploy.timer` with
   `systemctl --user stop` and wait for the service to finish. Rename the
   existing GitHub repository to `Quisharoo/dibs`. Leave the old name free for
   redirects.
3. Keep the checkout at `~/code/beads-hub`. Set its origin to the new URL and
   set `BEADS_RELEASE_ORIGIN` in `~/.config/beads-hub/deploy.env` to that exact
   URL. Check `git remote get-url origin` and `git fetch origin main`. Add a
   `~/code/dibs` symlink to that checkout only if the destination is free.
4. Set `hub_repository` to `Quisharoo/dibs` in watch.json (or ops.json) and
   update PR, review and workflow repository lists. Set `hub_slug` to `dibs` in
   dispatch.json. Keep the old project label in policy.json and allow
   `repo:dibs` as well. Existing tasks retain their labels. Leave deploy
   references and generated cloud-hook branch and title conventions intact.
5. In the first PR after the rename, change the README heading to `# Dibs` and
   set both the GitHub description and the README summary to “One shared task
   list for all your AI agents.” Remove the temporary Dibs subheading. The
   shared standard checks both lines against live GitHub metadata.
6. Confirm the old link redirects, required checks still run and both labels
   route to the checkout. Resume the timers and workers. Verify the next
   reviewed merge deploys unattended, the deployed marker equals origin/main and
   ops reports no lag. Update links in dotfiles, onemore, ops-watch and
   colmquish after verification.

If verification fails, pause the same workers again. Keep the last working
release serving. Rename the repository back if necessary, restore the saved
origin, release pin and configuration together, and remove only the symlink
created above. Fetch main, verify the release checks and restart the workers.
Never bypass origin or signature verification to complete a rollback.
