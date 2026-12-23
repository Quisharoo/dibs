# Connect a machine

For a cloud workspace with remote MCP,
[connect once](chat.md#connect-a-workspace). The following steps are for
machines that need the CLI.

Agents with a shell use `dibs`. If setup detects another program called `dibs`,
use `bdh` for all commands below. The installer leaves the other program alone.
Using chat? [Connect Dibs once per app](chat.md) at the owner’s `/mcp` address.

## Let your agent bring you the approval link

In a trusted checkout prepared with a current `dibs setup`, ask your agent to
connect to Dibs. The agent runs `python3 -I .claude/hooks/beads-cloud.py --pair`
and keeps the process running. It sends you the link and a 12-character code.
Open the link on your own device, check the code, review the permissions and
approve. The installer finishes on its own. The same home reuses that client.

For a disposable cloud home the agent uses `--pair-session` instead. Access
expires 24 hours after approval. Revoke it sooner under **Saved access**.
Discard that home when done. A fresh home needs its own approval unless the
environment already provides a [cloud identity](#cloud-containers).

The agent checks these sources in order. A configured address wins.

1. `BEADS_HUB_HOST`, then `host` or `issuer` in `~/.config/beads-hub/`.
2. One Tailscale peer tagged `tag:dibs-hub`. Restrict assignment of the tag to
   trusted operators. If several peers have it, set the host explicitly.
3. The signed-in GitHub CLI user's private, non-fork `dibs-home` repository. Its
   Website must be exactly `https://<hub>/join`.

To opt into GitHub discovery, run `dibs setup --github-discovery` once on a
connected machine signed in to your personal GitHub account. This creates a
private repository with the join address in its Website field. It uploads no
code or keys. Anyone with access can see your hub address. Keep the repository
private, restrict admin access and allow the agent read access. Clear the
Website field to disable discovery. This does not revoke clients.

Discovery cannot open a firewall or supply a private CA. The hub must be
reachable, and private CA users still need the trusted file and pin below. If
discovery fails, independent work can continue. For manual pairing, use the
guide below. An exact-pin hook needs a refresh when the installer changes. On a
signing-enabled hub, the same hook accepts fresh proofs for different client
releases. If verification fails, check the deployed release and repository hook
with the operator before retrying.

## Manual connection

There are two installers. This page's main flow is the pairing link:
`https://<hub>/install` over HTTPS, which prints an approval link for the owner.
`scripts/connect-machine.sh` is the
[private network install](#private-network-install): it registers over SSH to
the hub and never prints a pairing link, so use it only where
`BEADS_HUB_SSH_TARGET` already works.

The owner gives you a join link, `https://<hub>/join`. It serves this guide with
the hub's DNS name filled in. Otherwise ask the owner for the name and put it in
the block below. It does not wait for approval. On a hub with a private CA,
fetch the link with `curl --cacert <CA file>` and use the
[Private CA](#private-ca) block instead.

The installer refuses to send a saved credential to a hub that did not issue it.
If it does, stop and ask the owner.

```sh
export BEADS_HUB_HOST=hub.example.test
installer=$(curl -qfsS --retry 5 --retry-delay 2 --retry-connrefused "https://$BEADS_HUB_HOST/install") &&
  bash -c "$installer" install --no-wait &&
  export PATH="$HOME/.local/bin:$PATH"
```

<!-- doc-test -->

Exit 75 means approval is pending. Show the owner the printed line, which holds
the approval link and match code. Once they approve, run the finish command it
printed, or the same block again. Then check access with `dibs health`. Pick
work with `dibs ready`, claim it with `dibs update <id> --claim` and finish with
`dibs close <id> --reason "<outcome>"`.

### Isolate interactive repository edits

For a CLI claim with one `repo:<name>` label, run
`tree=$(dibs worktree <id>) && cd "$tree"` in the matching trusted checkout
before editing. This fetches the default branch from origin and prints the path
of a separate branch and worktree under `~/.local/share/dibs/worktrees`. Run it
again from the same CLI session to resume with your edits intact. A new claim
gets a separate checkout. A new worktree gets the locked dependencies of the
repository root and `hub/` installed (`npm ci --ignore-scripts`, with output on
stderr); if that fails it warns and prints the path anyway, and `npm run setup`
retries it. A resumed worktree is left as it is.

Once your PR is open, run `dibs worktree --done` in the worktree, or pass its
path. The work is on GitHub by then, and nobody is left to clean up when the PR
merges later. It works on any linked worktree and keeps the branch. It refuses
if anything is uncommitted, if no open or merged PR has your commit, or if an
ignored `.env` file would be lost. If the PR needs a fix, check the branch out
again with `git worktree add <path> <branch>`.

This command checks the CLI holder and lease. It cannot adopt an MCP claim or
move an already running editor. Normal claims and non-repository tasks need no
Git installation.

### Optional PATH setup

By default the installer leaves shell files alone. For new interactive,
non-login shells, add `--setup-path` after `--no-wait` above or after the client
name in `scripts/connect-machine.sh`. After installation it starts a fresh shell
using `$SHELL` and checks that `command -v bdh` finds `$HOME/.local/bin/bdh`. If
needed it appends a marked export to Bash's `~/.bashrc` or Zsh's `.zshrc` (under
`$ZDOTDIR` or home) and checks again. Remove the line ending in
`# beads-hub PATH` to undo the change.

If the file is read-only or symlinked and needs editing, setup reports a failure
and leaves the installed client in place. For manual setup, add
`export PATH="$HOME/.local/bin:$PATH"` to the appropriate startup file. Run that
export in the current shell too. Login shells and unattended jobs may need their
own PATH configuration.

The installer requires curl, Python 3, Node.js, tar and sha256sum or shasum, on
arm64 or x86-64 macOS or glibc Linux, and names anything missing. Use a
Debian-based container for the pinned Linux binary. It writes only to your home
directory (`~/.local/bin`, `~/.local/share/beads-hub`, `~/.config/beads-hub`)
and needs no admin password. The client generates its own key; nobody ever sends
you one. Nothing connects until the owner approves, and an interrupted install
resumes with the same key. Set `BEADS_CLIENT_NAME` to override the hostname.
Before enrolling a revoked client again, remove its gateway token.

## Optional agent hooks

After pairing, you can run `dibs ready`, `dibs create` and `dibs health` without
changing your checkout. Skip setup if you only use the CLI or your project
already tracks the agent hooks.

To add hooks to a project, run `dibs setup` once. It adds hub guidance to
`AGENTS.md` and `CLAUDE.md`, and installs Claude Code hooks (`.claude/`) and
Codex hooks (`.codex/hooks.json`) once each: session start, compaction and a
guard against `git stash` in shared checkouts. Review the files before
committing, then restart the agent (in Codex, trust the hooks with `/hooks`).
Never run plain `bd setup` there: upstream hooks route agents to the checkout's
local `.beads` database. Put Node.js, Python 3 and `$HOME/.local/bin` on the
agent's PATH.

Before filing work, run `dibs conventions` for the labels and priorities this
hub's owner expects. Use `dibs create --silent` to print only the new ID.

`dibs health` reads one ready item and reports access, versions and metrics. It
prints how long each step took, and `wrapper=stale` with the update command when
this `dibs` doesn't match the hub's version. Use `dibs self-check --verbose` for
all scopes.

`dibs open` prints the owner page address and opens it in your browser. The
owner page is where the owner approves connections and answers decisions. The
address comes from the hub, and `dibs health` prints it too, as
`owner_page=https://<host>:10000/admin`. Over SSH, or on Linux without a
desktop, `dibs open` only prints it. A hub without enrollment has no owner page,
so `dibs open` says so and `dibs health` leaves the line out.

### Spaces

Separate projects live in hub spaces, not in the work queue. `dibs health` lists
them as `spaces=garden:yes,shop:no`. Run any native command in a space with
`dibs --space garden <command>`, for example `dibs --space garden ready` or
`dibs --space garden create "Prune roses"`. Each space gets a workspace of its
own, connected once to `/garden` on whichever hub endpoint the machine uses. For
a space marked `no`, ask the owner to
[grant it](beads-hub.md#project-spaces-on-the-command-line).

<!-- generated:space-refused -->

These commands are for the work queue only, and `dibs --space` refuses them:
`setup`, `agent-hook`, `self-update`, `self-check`, `health`, `doctor`,
`conventions`, `unclaim`, `open`, `moved`, `pickup`.

<!-- /generated:space-refused -->

### Import open GitHub issues

From a Dibs checkout on a paired machine, use Node.js 22.16+ and a signed-in
GitHub CLI with `gh api --paginate --slurp` support. Check that everyone with
access to the destination may read the issue text. Replace `example/project` and
`garden` with your repository and a space marked `yes` by `dibs health`.

```bash
node scripts/import-github.js example/project garden
```

Omit the space to import into the main work queue with a `repo:project` label.
The command reads all open issues, skips pull requests and creates one task per
issue. It copies the title and body, appends the GitHub link and stores that
link as the external reference. Labels get a `github:` prefix to keep them
separate from automation labels. Special characters are URL-encoded, so
`needs review` becomes `github:needs%20review`.

Run one import at a time. Rerun after an interruption or to pick up new issues.
Existing references in the destination, including closed tasks, are skipped.
Later edits and closures do not sync in either direction.

### Diagnose an installation

Run `dibs doctor` (or `bdh doctor`) without `--space`. It skips automatic
updates, sends no version report and makes at most one authenticated
`GET /identity` request. It never prints tokens, proxy settings or response
bodies. Use `health` separately to test reading work.

`dibs doctor --json` writes one object to stdout. Its numeric `exit_code`
matches the process exit code, 0 for success or 1 if any check failed. The
`checks` object always has these keys, each with a string `status` (`ok`, `fail`
or `skipped`) and a string `remedy` (empty unless failed). For example, a
successful gateway check is `{"status":"ok","remedy":""}`. A skipped check needs
a prerequisite or does not apply to this machine.

| Check          | What it checks                                                               |
| -------------- | ---------------------------------------------------------------------------- |
| `dependencies` | curl, Python 3, Node.js, tr and the installed bd-hub executable              |
| `permissions`  | Private token and client .beads directory, readable target and configured CA |
| `gateway`      | HTTPS response from the identity endpoint                                    |
| `credentials`  | Token format, acceptance and expected machine identity                       |
| `project`      | Local target URL and project match the installation and gateway              |
| `services`     | On a hub installation, active Dolt, core and automation user services        |

### Automatic updates

Clients update themselves. Normal `dibs` commands start
`dibs self-update --if-due` in the background, at most hourly, so any agent
stays current. It reinstalls from the hub whenever the hub's client differs,
newer or older, so a hub rollback rolls clients back. It runs the downloaded
installer only if its SHA-256 matches the digest the hub names in the
authenticated identity check; a mismatch, or a hub that names no digest, is
refused and nothing runs. A failed or refused update keeps the installed client
and logs to `~/.local/share/beads-hub/client/self-update.log`. Set
`BEADS_HUB_NO_AUTO_UPDATE=1` to pin a machine. Health checks and updates report
the client to the hub, whose `/admin` page lists machines behind.

### Finding work and writing tasks

Plain `dibs ready` and `dibs ready --limit 1` show a compact list. `dibs ready`
leaves out epics and blocked work. On the work board, `dibs blocked` shows tasks
waiting on dependencies. It needs the `blocked.list` read permission. If your
client lacks it, use `dibs show <id>` to inspect dependencies and `dibs ready`
to see what can start. A task waiting on a dependency can still have open
status. Use `dibs list --status blocked --label parked` to see dispatch work
waiting on a PR, a run, a source observation or recovery. Use `--json` for
scripts. Filters, claims and JSON output use the native CLI.

The hub checks every write against its owner's rules, and each refusal names the
rule and the fix. Run `dibs conventions` first. Common rules:

- **Acceptance:** when the owner requires it, pass `--acceptance "<done when>"`
  on every `dibs create`.
- **Project label:** when the owner lists projects, every new issue needs
  exactly one `repo:<name>` or `personal` label, for example
  `dibs create "Fix login" -l app,repo:myapp --acceptance "..."`.
- **Human gates:** a gate for the owner needs a complete question. Build it with
  flags, for example
  `dibs gate create --blocks <id> --authority taste --question "Ship it?" --why "..." --option "Ship=..." --option "Wait=..."`.
  `dibs gate create --help` lists the decision and task forms. `dibs wait <id>`
  blocks until a gate or bead closes.

## Groom a shared backlog

Start with full snapshots of open, unassigned issues. Keep the plan private and
reuse the same file when resuming. For example, to propose a priority change and
add a source link to the existing notes, run

```sh
dibs show demo-123 demo-456 --json |
  jq 'map({before: ., changes: {priority: 3, append_notes: "See https://example.org/review"}})' > plan.json
dibs groom plan.json
dibs groom plan.json --apply
```

Each entry needs a unique full ID in its original `before` snapshot. Edit only
`changes`. Preview is read-only. Each invocation covers at most ten entries from
a zero-based `--offset` and prints the next offset if needed. Review each window
before continuing. Other clients share the rate budget. On a rate limit the
command waits for the reported Retry-After seconds (default 60) and stops.
Repeat the same window after an interruption.

Each `ready` item gets one native revision-guarded update on apply. Items commit
independently. A fresh read must match the planned priority, full notes, parent,
labels, description, external reference and dependency links to report
`verified`, including on resume. A changed revision with a different result is a
`conflict`. Review it against a fresh snapshot. Leave `claimed` work to its
holder.

You can include a desired `parent` (empty string to detach) or `labels` (the
full array) for comparison. If either still needs changing, the whole item is
`unguarded` and stays untouched. Stock field guards cannot protect these
operations. Review those changes separately. Exit 1 means some items need
attention. Exit 2 means the command stopped, for example on a rejected write or
unreadable plan.

## Private network install

With ssh and openssl installed, set `BEADS_HUB_SSH_TARGET` and `BEADS_HUB_HOST`,
then run `scripts/connect-machine.sh <name>` and `dibs ready`. The wrapper pins
the project and uses the machine's gateway token. Claim a specific issue with
`dibs update <id> --claim`, record decisions and PR links with
`dibs comments add <id> "<note>"`, and close with
`dibs close <id> --reason "<outcome>"`. Use `npm run hub:status` for the queue
and PRs. Set `BD_BIN` if your verified CLI is installed under another name. Its
blocked section shows explicitly blocked issues. Ready work excludes issues with
active dependencies.

## Automation

Only the Tailscale profile exposes the automation API on port 10443. The proxy
profile has no equivalent automation endpoint.

Send your bearer in the Authorization header on every request to the private
hub. Start with `GET /tools` for your granted `scopes` and each available tool's
name, description and JSON `inputSchema`. MCP clients can also send JSON-RPC
`tools/list` to `POST /mcp`. Read `GET /conventions` for the hub's project
labels and filing rules.

Send JSON to `https://<hub-dns-name>:10443/tools/<tool>` via POST. For example,
`/tools/ready` accepts `{"limit":5}`. Pass a list response's `next_cursor` as
`cursor` on the next `POST /tools/list`, keeping the same filters.

With the `create` scope, send this to `POST /tools/create` to link a new task to
an existing parent in one request. Substitute your parent ID and labels. The
registry key supplies the actor and owner.

```json
{
  "title": "Check the import",
  "parent": "hub-123",
  "labels": ["app", "repo:example"],
  "acceptance_criteria": "All sample records import successfully."
}
```

## Helpers

Every install adds `beads-task-hook`, and `dibs` handles merge-only acceptance:

- `beads-task-hook start` claims the task in `BEADS_TASK` when a session starts,
  for example `BEADS_TASK=hub-abc codex "<prompt>"`. Register it as a
  `SessionStart` hook. It never blocks or fails the session.
- For merge-only acceptance, link with
  `dibs update <id> --set-metadata pr=123 --set-metadata repo=owner/project`.
  The hub checks every linked PR (comma-separated numbers) in an allowed
  repository. Omitted repos use the workflow repository.

## Bot handoffs

- **Separate shells in one job.** Set `BEADS_CALLER` to the bot name and
  `BEADS_CALLER_SESSION` to the same unique, non-secret run ID in every
  invocation, starting with the claim. Without a session, two shells can get
  different holders and the second cannot close the first claim. Never share a
  run ID across jobs. Keep the claiming process alive for automatic renewal or
  run `dibs heartbeat <id>` once a minute with the same identity. If renewal
  fails, stop and check the holder before continuing.
- **Replies.** Check `comment_count` and `comments_omitted` in
  `dibs list --json`. The hub list cannot return comment bodies. Read the
  relevant thread with `dibs comments <id> --json` or
  `dibs show <id> --json --include-comments`.
- **Owner input.** Use `dibs gate create --blocks <id>` with the decision or
  task flags in `dibs gate create --help`. A human gate puts the request in the
  inbox and blocks the work until resolved. A label does neither.
- **Files.** Store files privately where the recipient already has access. Add a
  description and a restricted link with `dibs comments add <id> "<note>"`. Keep
  credentials and signed download URLs out of the thread.

## Caller attribution

<!-- generated:callers -->

The client recognises these caller IDs automatically: `claude`, `codex`, `agy`,
`grok`, `pi`.

<!-- /generated:callers -->

For ordinary `dibs create` and `dibs new` commands, the client stores the
configured machine name in `metadata.created_via.machine`. It adds the caller
and session when the environment identifies a caller. Other tools and services
can set `BEADS_CALLER` and optionally `BEADS_CALLER_SESSION`. Set these
explicitly when launching one agent inside another. Existing issues claimed with
`dibs update ID --claim` record `metadata.claimed_via`; machine lease ownership
is unchanged. Read attribution with `dibs show ID --json`. A leased claim starts
one detached heartbeat per bead and actor; the worker refreshes the lease once a
minute while the nearest agent ancestor is alive and active. Without a known
agent, a claim follows the terminal's shell, or the program that launched a
one-off `sh -c` command. `BEADS_CALLER` also names the holder: lowercase
letters, digits, `-` and `_`, up to 32 characters, and other characters become
`-`. If one program runs several sessions, give each its own
`BEADS_CALLER_SESSION`. Renewals stop when the process tree uses less than 5 CPU
seconds in two hours, or when no `bdh` command from the claiming session has
named the bead for 12 hours. Any command naming it counts: `bdh show`, a note, a
comment, a close or `bdh heartbeat <id>`. Set `BEADS_HUB_IDLE_SECONDS`,
`BEADS_HUB_IDLE_CPU_SECONDS` or `BEADS_HUB_ISSUE_IDLE_SECONDS` before claiming
to change these. Running workers pick up an updated client automatically.

A claim exists only while its task is in progress: setting it to open, blocked
or deferred ends the claim. The holder can also run `bdh unclaim <id>`, and the
owner can [release an abandoned claim](beads-hub.md#release-an-abandoned-claim).

In Pi Roam, install the [Dibs plugin](../integrations/pi-roam/README.md) to give
each conversation its own holder. Without it, each Roam session has one.

## Verify the installer

Ask the owner for the DNS name and the SHA-256 from the verified release
(`cat ~/services/beads-hub/current/installer.sha256` on the hub host). Set
`BEADS_INSTALLER_SHA256` to that value through a trusted channel independent of
the download. This checks the host-independent installer before running it. The
installer checks the upstream archive separately. The installer pins each helper
by SHA-256.

For a split proxy, keep your normal HTTPS proxy for GitHub and set
`export BEADS_HUB_PROXY=http://127.0.0.1:1055` to the HTTP proxy that reaches
the hub, such as Tailscale's on a Tailscale hub. The installer saves it in
`dibs`, so later calls and self-updates use it from any shell; a value set in
the environment still wins. A proxy URL with credentials is not saved: keep that
one set for every `dibs` call. It overrides both spellings of `NO_PROXY` for the
hub. Without it, curl and Go use their normal proxy settings. The block below
scopes the initial download the same way.

```sh
export BEADS_HUB_HOST=hub.example.test
(
  set -eu
  file=$(mktemp)
  trap 'rm -f "$file"' EXIT
  (
    if [ -n "${BEADS_HUB_PROXY:-}" ]; then
      export https_proxy="$BEADS_HUB_PROXY" HTTPS_PROXY="$BEADS_HUB_PROXY"
      unset NO_PROXY no_proxy
    fi
    curl -qfsS --retry 5 --retry-delay 2 --retry-connrefused "https://$BEADS_HUB_HOST/install/v2" -o "$file"
  )
  if command -v sha256sum >/dev/null; then set -- sha256sum; else set -- shasum -a 256; fi
  printf '%s  %s\n' "${BEADS_INSTALLER_SHA256:?set the verified release checksum}" "$file" | "$@" -c -
  bash "$file" --dry-run
)
```

Replace `--dry-run` with `--no-wait` for unattended installs. Exit 75 prints
`status=pending machine=... approval_url=... match_code=...` on stdout. Give the
line to the owner. Only the owner opens the link on port 10000: a Tailscale hub
needs their signed-in Tailscale device, an owner-key hub their owner key. Rerun
the same command after approval. Repeated requests keep the original deadline.
Changing the proposed name replaces the previous link. If the name is taken,
choose a unique `BEADS_CLIENT_NAME`. An expired link or gateway restart requires
a new link. Keep the pending key private.

Allow outbound HTTPS on port 443 to the hub and, for binary downloads,
`github.com` and `release-assets.githubusercontent.com`. A proxy 403 can mean a
host is missing from a cloud environment's allowlist. Existing private clients
can also use port 10000. Set `export PATH="$HOME/.local/bin:$PATH"`.
Installation disables anonymous bd metrics for the local user. The supported
pair is core 1.4.0 and client 1.4.2. Older clients lack `connect`. The gateway
reads the deployed core version at startup. A mismatch fails `dibs self-check`.
Redeploy the pinned core and rerun the installer.

## Private CA

A hub whose certificate comes from a private CA (Caddy's internal CA, step-ca, a
`.lan` name) needs its root certificate on each client. Never turn off TLS
verification and never add the CA to the system store. Get the CA file and its
SHA-256 from the owner through a channel you already trust, then pass both to
the first download and the installer:

```sh
export BEADS_HUB_HOST=hub.example.lan
export BEADS_HUB_CA=$HOME/hub-root.crt
export BEADS_HUB_CA_SHA256=<64 hex characters from the owner>
printf '%s  %s\n' "$BEADS_HUB_CA_SHA256" "$BEADS_HUB_CA" | sha256sum -c - &&
  installer=$(curl -qfsS --cacert "$BEADS_HUB_CA" --retry 5 --retry-delay 2 --retry-connrefused "https://$BEADS_HUB_HOST/install") &&
  bash -c "$installer" install --no-wait &&
  export PATH="$HOME/.local/bin:$PATH"
```

On macOS use `shasum -a 256 -c -`. The installer refuses a CA without its pin or
with the wrong one before it contacts the hub. It saves the CA as
`~/.config/beads-hub/ca.pem` (0600) and uses it only for the hub: `dibs`,
self-update and `bd` (through `bd connect --ca-file`) trust that file alone for
hub requests, while GitHub downloads keep the system store. Later runs need
neither variable. When the owner rotates the CA, rerun with the new file and
pin. If the hub moves to a publicly trusted certificate, remove `ca.pem` and
`~/.local/share/beads-hub/client/spaces`, then rerun the installer.

## Read an assigned task on a fresh machine

Use this option when the platform projects a signed workload identity into each
trusted agent. No CLI, local pairing, GitHub account or interactive login is
needed for the agent. For platforms that inherit an approved MCP connector, use
[the existing connector](chat.md#connect-a-workspace) instead.

The hub owner approves **one work task** in
`~/.config/beads-hub/cloud-read.json` (mode 0600). Set the issuer and public key
URL from the identity provider's trusted configuration. Use a subject unique to
a trusted workload and require exact workspace and tenant claims. Do not grant
access to fork jobs or untrusted checkouts.

```json
{
  "origin": "https://tasks.example.test",
  "issuer": "https://issuer.example.test",
  "jwks": "https://issuer.example.test/keys",
  "subject": "trusted-agent",
  "claims": { "workspace": "team-a", "tenant": "org-a" },
  "task": "hub-example"
}
```

On the hub, install the optional reader unit from the deployed release.

```bash
cd ~/services/beads-hub/current
install -Dm644 hub/units/beads-hub-cloud-read.service ~/.config/systemd/user/beads-hub-cloud-read.service
systemctl --user daemon-reload
systemctl --user enable --now beads-hub-cloud-read.service
```

Route only `POST /v1/task` over trusted HTTPS to `127.0.0.1:18137`. For a hub
behind NAT, one option is a dedicated locally managed Cloudflare Tunnel. The
tunnel provider terminates TLS and can see the short-lived bearer and task
summary. Use only a trusted provider. Create a named tunnel and point its DNS
record at the hostname above. Install cloudflared at `/usr/bin/cloudflared`.
Copy [the ingress example](../hub/cloud-tunnel.yml.example) to
`~/.config/beads-hub/cloud-tunnel.yml`, fill in the hostname, tunnel ID and
absolute path to its private credentials file, then run from the release root

```bash
cloudflared tunnel --config ~/.config/beads-hub/cloud-tunnel.yml ingress validate
install -Dm644 hub/units/beads-hub-cloud-tunnel.service ~/.config/systemd/user/beads-hub-cloud-tunnel.service
systemctl --user daemon-reload
systemctl --user enable --now beads-hub-cloud-tunnel.service
```

In the cloud workspace template, set `DIBS_CLOUD_ORIGIN` to the approved HTTPS
origin and `DIBS_IDENTITY_FILE` to a platform-managed token file. The platform
must issue a fresh RS256 or ES256 token with the configured issuer, subject and
claims, unique `jti`, `iat`, `exp`, a lifetime of at most 300 seconds and sole
audience `https://tasks.example.test/v1/task`. Anyone who obtains that bearer
can replay it during its lifetime. Never save a token in the template. An
environment without an issuer or inherited connector needs operator
provisioning.

On a newly provisioned machine, the agent runs
`python3 -I scripts/cloud-read.py` from the trusted checkout. Verify the task
ID, title and status against the assigned task and match the returned actor with
`journalctl --user -u beads-hub-cloud-read.service`. A successful startup or an
empty list cannot establish access. Replace the policy atomically to change
assignments. Remove it to withdraw access, then verify a repeat read fails. For
permanent removal disable and stop both units and retire the tunnel.

## Cloud containers

Use one identity per trusted environment. Every job with the secret can read
shared tasks and update them under that name. Normal client scopes apply,
without delete or sweep. Keep the secret away from untrusted jobs.

1. Set `BEADS_HUB_HOST` and run `scripts/join.sh cloud ./cloud.key` on a trusted
   machine. Match the code on the private owner page. Approve the work CLI
   scopes the job needs. The server assigns a unique cloud name.
2. Use the environment's secret settings to save the contents of `./cloud.key`
   without the trailing newline as `BEADS_CLOUD_TOKEN`. Use a secure file input.
   Never print the key, paste it in chat or include it in a startup script. In
   the same settings change, set `BEADS_HUB_HOST` to the hub DNS name and put
   `$HOME/.local/bin` on PATH for sessions. Alternatively the setup script can
   write the nonsecret DNS name to `~/.config/beads-hub/host` without reading
   the key. Keep the hostname out of Git. On a private-CA hub, set
   `BEADS_HUB_CA` and `BEADS_HUB_CA_SHA256` for `join.sh` and in the environment
   as for the [Private CA](#private-ca) installer; the setup script writes the
   CA file to that path. The hook refuses a missing or wrong pin before it
   contacts the hub. Use only trusted checkouts and enable their hooks. Run the
   current `dibs setup` once per project and commit the generated hook files,
   including `.claude/hooks/beads-cloud.py` used by both agents. SessionStart
   launches a detached installer. The first prompt may appear before
   installation finishes. An installed client stays quiet. With no cloud token
   the hook stays silent and skips installation. A failed background install
   reports the failure and retries at the next session start. Auto-deploy
   updates the hook in registered consumer repositories when a release changes
   the installer. Use the installed setup command for other repositories.
3. Check `dibs health` in a fresh container. A rejected secret stops
   installation without asking for approval. On the hub run
   `./scripts/disconnect-machine.sh <assigned-name>` to revoke all copies, then
   remove the environment secret. Other identities keep working.

## Undo

- **A project's setup:** `dibs setup` only adds files to the project folder.
  Before you commit, discard them with git; after, revert that commit.

<!-- generated:undo -->

Save work in `~/.local/share/dibs/worktrees` first. Use `git worktree remove`
from the repository for each unused worktree. Ask the owner to disconnect this
machine.

- In `~/.local/bin`, remove only the installed files (`dibs`, `bdh`, `bd-hub`,
  `beads-agent-setup.mjs`, `beads-attribution.py`, `beads-read.py`,
  `beads-ready.json`, `beads-task-hook`). Remove `dibs` only if it links to
  `bdh`.
- Remove `~/.config/beads-hub` and `~/.local/share/beads-hub/client`. If you
  used `--setup-path`, remove the marked PATH entry from your shell settings.
  The installer also disables bd usage metrics.
- Remove `~/.local/state/dibs-attention` and `~/.local/state/dibs/pickup` when
  you no longer need their state.

<!-- /generated:undo -->

## Troubleshooting

| What you see                                                 | Fix                                                                                                                           |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| Exit code 75, or `status=pending`                            | Waiting for approval. Send the owner the approval line, then rerun the install block.                                         |
| `dibs: command not found`                                    | Run `export PATH="$HOME/.local/bin:$PATH"`. The installer prints the line that makes it permanent.                            |
| The approval link stopped working                            | Links last ten minutes. Run the install block again for a fresh one.                                                          |
| `Too many pending requests from this network`                | Only three machines per network wait at once. Get the waiting ones approved, or ask the owner to raise `pending_per_network`. |
| The owner's page says `Name or key already registered`       | Set a unique name first, for example `export BEADS_CLIENT_NAME=my-laptop`, and rerun.                                         |
| The installer refuses to send a saved credential             | A safeguard against sending your key to the wrong hub. Confirm the address with the owner.                                    |
| A proxy error or `403` while downloading                     | Your network is blocking a required site. Allow the hub's address, `github.com` and `release-assets.githubusercontent.com`.   |
| A new task or gate is refused                                | The refusal names the hub rule and the fix: acceptance, a project label, or a structured gate. `dibs conventions` lists them. |
| `dibs health` shows `wrapper=stale`                          | Run the update command it prints. Clients also update themselves hourly.                                                      |
| `dibs health` shows a space marked `no`, such as `garden:no` | Ask the owner for access to that space.                                                                                       |
| curl exit 60 or a certificate error                          | The hub uses a private CA. Get the CA file and its SHA-256 from the owner and use the [Private CA](#private-ca) block.        |
| Something else                                               | Have your agent run `dibs self-check --verbose` and send the owner its findings.                                              |
