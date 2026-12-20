# Core setup

The shortest path from nothing to a working hub and one enrolled client. It is
for someone who is not the hub's original owner. It covers Dolt, the core, the
gateway and `dibs`, and nothing else. Everything the owner's own estate adds is
listed under [Optional extras](#optional-extras) and can wait.

Only joining someone else's hub? Skip this page and use the
[quickstart](quickstart.md).

## Try it on one machine

A local trial needs no invitation, domain or public server. Get the code first
(on a bare Debian or Ubuntu, `sudo apt-get install -y git` before cloning):

```bash
git clone https://github.com/Quisharoo/dibs.git
cd dibs
```

On macOS or Linux, run [the local launcher](#local-trial-without-docker) with
Node.js and no Docker. [Docker Compose](#try-docker-compose) works too.

Know its limits before you start:

- **One client.** The trial has no owner page and no invites, so no other
  machine can join. Agents on the same machine can still compete for tasks; see
  [two agents on one trial hub](#two-agents-on-one-trial-hub).
- **Disposable data.** Tasks stay in the trial. A shared hub cannot import them;
  see [trial data](#trial-data). You can
  [import open GitHub issues](client.md#import-open-github-issues) directly into
  a shared hub.

Evaluating for a team or several machines? Skip the trial and read
[what you need](#what-you-need) and [choose a front door](#choose-a-front-door).
A shared hub needs an always-on Linux host, Tailscale or a public DNS name with
a reverse proxy, and the owner approves each machine once.

## Try Docker Compose

Check Docker and Compose v2 first:

```bash
docker compose version
```

It should print `Docker Compose version v2…`. If `docker` is missing, or only
the old `docker-compose` (v1) command exists, install Docker Engine with the
Compose plugin from
[Docker's install guide](https://docs.docker.com/compose/install/linux/). Debian
12's own `docker-compose` package is v1 and does not work here. No Docker? Use
[the local launcher](#local-trial-without-docker) instead.

From the checkout root, use Docker with Compose v2 on amd64 or arm64 (including
Apple Silicon). The build downloads the pinned core, Beads CLI and Dolt for your
architecture; without a core pin for it, the image builds the core itself. You
need no host Go, systemd or Tailscale. Leave host port 28132 free.

The first `up -d` builds the image before starting the container. On an emulated
machine this can take several minutes. Watch the build output for layer
downloads and package installs. Container logs become available after the build.
If you interrupt it, repeat `docker compose up -d` to reuse completed layers.

```bash
docker compose up -d
docker compose up --wait
docker compose exec hub dibs create "Try Dibs" -d "Check persistence" --json
```

Copy the returned `id`. Stop and remove the container, then start it again from
the same directory and substitute that ID for `hub-abc` below.

```bash
docker compose down
docker compose up --wait
docker compose exec hub dibs show hub-abc
```

The health check runs an authenticated `dibs ready` query. A first start can
take a few minutes on a slow or emulated machine; `docker compose logs hub`
shows each step, and `up --wait` returns once the hub is ready. Each service
gets up to 240 seconds (`DIBS_START_TIMEOUT`) to open its port after launch.
Workspace creation runs separately. Compose applies its own health check to the
entire startup. Dolt and core listen only on container loopback. Docker
publishes the CLI gateway on host `127.0.0.1:28132`. This single-client
evaluation has no owner page or invites.

Nothing leaves the machine at runtime from this image or the local launcher
below. Stock bd 1.4.0 sends anonymous usage metrics by default (each command's
name, the bd version and OS, keyed by a machine-derived ID, to
`gastownhall-eventsapi.com`); both set `BD_DISABLE_METRICS=1`, so bd shows no
metrics notice. Set `BD_DISABLE_METRICS=0` to opt in. Dolt's metrics and release
check are off too. Building the image downloads the pinned binaries.

The Compose project's named `state` volume holds the database, workspace,
credentials and service logs under `/data/state`. Keep it private and retain the
whole volume. Use `docker compose down` to finish. Adding `--volumes` deletes
the tasks and credentials.

## Local trial without Docker

For a trial on one machine, use the foreground launcher from the checkout. It
binds Dolt, core and the CLI gateway to loopback ports 28130–28132 and keeps its
state wherever you point it. No front door or systemd setup is needed. Changing
Dibs itself? Use the
[contributor dev hub](../AGENTS.md#dev-hub-for-contributors) instead: it runs
your checkout's gateway with the client already on `PATH`. Use Bash, Node.js
22.16+, npm, Git, Python 3, jq, OpenSSL and the pinned binaries below. On macOS
15 or newer, Node.js and the Xcode Command Line Tools (`xcode-select --install`,
for Git and Python 3) are enough: no Docker, Go or Homebrew.

Run it as a regular user, not root: Beads refuses a root-owned workspace. In a
fresh container, create one first (`useradd -m dibs && su - dibs`).

<details>
<summary>Fresh Debian 12 or 13? Install the prerequisites</summary>

Run these commands in Bash. If you already have Node.js 22.16 or newer and npm,
keep them. Debian 12's default Node.js 18 is too old.

```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl git jq openssl python3 tar xz-utils
node --version && npm --version
```

If either command is missing or Node is too old, install Node and npm under your
home directory from the checkout root. This uses the latest Node 24 release for
your CPU and checks the archive against the official checksum before unpacking
it.

```bash
bash scripts/install-local-node.sh
export PATH="$HOME/.local/node24/bin:$PATH"
node --version && npm --version
```

Repeat the `export PATH="$HOME/.local/node24/bin:$PATH"` command in each new
terminal where you run the launcher.

</details>

From the checkout root on Linux or macOS, amd64 or arm64, run the setup script
once. It installs npm dependencies while `fetch.sh --prebuilt` downloads the
binaries and checks each SHA-256 against this checkout's pins. The download
needs curl, tar and sha256sum (or shasum on older macOS). Rerun setup after an
interruption to reuse verified binaries. If it reports a missing or stale
`hub/core-<os>-<arch>.pin`, run `git pull` and retry. To build the core from
source instead, install Go 1.26.5+ with toolchain downloads enabled and Git,
then run `npm ci --prefix hub --ignore-scripts` and
`bash scripts/contract/fetch.sh "$HOME/dibs-bin" --auto` instead of setup.

```bash
bin="$HOME/dibs-bin"
bash scripts/setup-local.sh "$bin" &&
  bash hub/local.sh "${DIBS_STATE:-$HOME/dibs-state}" "$bin/core/bd" "$bin/bd" "$bin/dolt"
```

To keep the state elsewhere, `export DIBS_STATE=<dir>` (not under `/tmp`) in
each terminal first; every snippet below reads it.

The launcher prints each startup step. Wait for `Local hub ready`, then in
another terminal choose the [two-agent demo](#two-agents-on-one-trial-hub) or
create a solo task below. Keep the state directory under your home directory:
Beads refuses a workspace under `/tmp`. The older `client/bdh` name still works.

```bash
dibs() { "${DIBS_STATE:-$HOME/dibs-state}/client/dibs" "$@"; }
task=$(dibs create "Try Dibs" -d "My first local task" --silent)
dibs ready
dibs update "$task" --claim
dibs close "$task" --reason "Local trial works"
dibs show "$task"
```

Before startup finishes, the client only reports the current step. Tool notes
from the first start go to `startup.log` in the state directory and are shown
only if a step fails. Each service has 240 seconds (`DIBS_START_TIMEOUT`) to
open its port after launch. Workspace creation does not count against this wait.
Ctrl-C also stops the database proxy the core starts, within 5 seconds. This
client has the standard CLI operations, including task writes, without
cross-holder release. Keep the whole state directory private (0700). It contains
the database, project, logs and credentials. Stop with Ctrl-C and repeat the
launcher command with the same directory to resume. Keep the checkout and
binaries in place for the generated wrapper.

To discard the trial, stop the launcher with Ctrl-C first. The downloaded
binaries take about 341 MB on macOS, plus separate state that grows with use.
Check the paths and sizes below. Only remove directories dedicated to this
trial. Deleting the state permanently removes its tasks and credentials.
Substitute your own paths if you changed them.

```bash
du -sh "$HOME/dibs-bin" "${DIBS_STATE:-$HOME/dibs-state}"
rm -ri -- "$HOME/dibs-bin" "${DIBS_STATE:-$HOME/dibs-state}"
```

Close the trial terminals to forget the shell function and session variables. If
you cloned the repository just for this trial, you can also remove that clone,
including the installed `hub/node_modules`, after saving any work.

## Two agents on one trial hub

Each agent session has its own holder ID, so two sessions on one machine compete
for tasks just as two machines would. `BEADS_CALLER_SESSION` names the session.
Set it in each terminal; coding agents such as Claude Code and Codex set their
own.

Terminal A creates two tasks and claims the first:

```bash
dibs() { "${DIBS_STATE:-$HOME/dibs-state}/client/dibs" "$@"; }
export BEADS_CALLER_SESSION=a
one=$(dibs create "Task one" -d demo --acceptance "closed" --silent)
two=$(dibs create "Task two" -d demo --acceptance "closed" --silent)
dibs update "$one" --claim
echo "one=$one two=$two"
```

Terminal B tries the same task, then takes the other one. Paste the two IDs from
terminal A:

```bash
dibs() { "${DIBS_STATE:-$HOME/dibs-state}/client/dibs" "$@"; }
export BEADS_CALLER_SESSION=b
one='paste first ID here' two='paste second ID here'
dibs update "$one" --claim # refused: "<id> is held by <holder>..."
dibs ready                 # lists only task two
dibs update "$two" --claim # succeeds
```

Run `dibs show "$one"`. The assignee has a generated suffix. Under
`claimed_via`, check that `holder` matches the assignee and `session` is still
`a`. For JSON output, the session is under `metadata.claimed_via`:

```bash
dibs show "$one" --json | jq '.[0] | {session: .metadata.claimed_via.session, holderMatches: (.assignee == .metadata.claimed_via.holder)}'
```

To finish, run `dibs close "$one" --reason "Demo complete"` in terminal A and
`dibs close "$two" --reason "Demo complete"` in terminal B.

With Compose, run each command as
`docker compose exec -e BEADS_CALLER_SESSION=a hub dibs …` (or `=b`), since each
`exec` is a new process.

Sessions share their machine's key. On a shared hub, each separately enrolled
machine has its own key, approved once by the owner, and can be disconnected on
its own. The claim rules are the same.

## Trial data

Trial tasks stay in the trial. No supported route moves them into a shared hub:
the hub client can export but not import, and a shared hub starts empty. Treat
trial data as disposable. To keep a record, `dibs export -o trial.jsonl` writes
the tasks to a file; recreate the ones you still need on the shared hub. Trial
credentials never move: each machine enrolls with the shared hub afresh.

## What you need

> **Status:** personal project. Built for one person's agents and shared as is.
> It's for developers: running a hub takes a terminal and a few hours. Expect
> rough edges.

| Need                    | Detail                                                                                                                      | Status                                                                                                        |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Hub host OS             | Linux with a systemd user manager. `deploy.sh` exits on any other OS.                                                       | Verified (code)                                                                                               |
| Lingering               | Run `loginctl enable-linger <user>` once. Without it user services stop at logout and do not start at boot.                 | Needed by systemd; the runbook never says so                                                                  |
| Front door              | Tailscale (the default), or your own reverse proxy with a public DNS name. See [Choose a front door](#choose-a-front-door). | Tailscale verified; proxy verified end to end on a fresh runner (see [Not verified here](#not-verified-here)) |
| Tools on the hub        | Node.js 22.16+, npm, jq, curl, flock, sha256sum, tar, git, Go only for source builds, and `gh` only if you list consumers   | Verified (code)                                                                                               |
| Binaries                | Beads v1.4.0 `bd` and Dolt v2.7.5 `dolt` at `~/services/beads-hub/bin/`. Deploy checks both versions exactly.               | Verified (code)                                                                                               |
| A checkout of this repo | On `main`, with its `origin` URL equal to `BEADS_RELEASE_ORIGIN`.                                                           | Verified (code)                                                                                               |
| Memory                  | The units share one cap in `hub/units/beads-hub.slice`. See [Unit resources](#unit-resources).                              | Cap verified; host floor not measured                                                                         |
| CPU architecture        | Linux amd64 or arm64. See below.                                                                                            | arm64 verified by CI (Compose quickstart); no long-running arm64 hub yet                                      |

### Unit resources

Every hub unit runs in `beads-hub.slice`. Read from `hub/units`:

<!-- generated:unit-resources -->

| Unit                                 |  MemoryMax | CPUQuota |
| ------------------------------------ | ---------: | -------: |
| `beads-hub-activity-feed.service`    |       128M |      15% |
| `beads-hub-automation.service`       |       128M |      25% |
| `beads-hub-backup.service`           |       256M |      25% |
| `beads-hub-core.service`             |       256M |      25% |
| `beads-hub-digest.service`           | slice only |     none |
| `beads-hub-dolt.service`             |       768M |      50% |
| `beads-hub-gate-alerts.service`      |       128M |      15% |
| `beads-hub-handoff-wake.service`     |       128M |      15% |
| `beads-hub-household.service`        |       128M |      25% |
| `beads-hub-ops-sync.service`         | slice only |     none |
| `beads-hub-public.service`           |       192M |      25% |
| `beads-hub-reclaim.service`          |       128M |      15% |
| `beads-hub-space@.service`           |       128M |      25% |
| `beads-hub-telegram.service`         |       128M |     100% |
| `beads-hub-weekly.service`           | slice only |     none |
| `beads-hub-workflow-webhook.service` | slice only |     none |

All of them share `MemoryMax=1152M` in `beads-hub.slice`. The ceilings of the
resident core (Dolt, core and gateway) add up to 1152 MiB of that 1152 MiB.

<!-- /generated:unit-resources -->

Those are ceilings, not measured use. Nobody has measured the minimum host RAM.
Each [new space](beads-hub.md#create-a-space) adds a `beads-hub-space@` core
inside the same cap. Release preparation (`npm ci`, the gateway tests and core
installation) runs in your deploy shell, not in the slice, so size the host for
that peak too. A host with less than 2 GiB is untested here.

**arm64.** The client installer and `scripts/contract/fetch.sh` support Linux
amd64 and arm64, with pinned checksums for each. CI runs the Compose quickstart
on a native arm64 runner. No long-running hub has run on arm64 yet.

**Patched HTTP core.** On Linux amd64 or arm64, a checkout with
`hub/core-linux-<arch>.pin` installs the prebuilt core without Go. Deploy
downloads the raw binary from GitHub Releases, verifies its SHA-256 against that
reviewed file before execution and checks for `bd version 1.4.0 (hub)`. Keep the
stock `bin/bd` from step 1 for maintenance. A failed download, stale pin or
checksum mismatch stops deployment. Never replace the pin with a digest from a
failed download.

Checkouts without the pin and other architectures build from pinned source with
the same memory patch. For this path install Go 1.26.5+ with toolchain downloads
enabled. To choose it explicitly, prefix the deploy command with
`DIBS_CORE_MODE=source`. See [releasing a core](beads-hub.md#releasing-a-core).

## Choose a front door

Clients reach the hub on 443 (installer) and the owner approves machines
on 10000. Pick one way to serve them before step 1. The steps below mark each
difference **Tailscale** or **Proxy**.

|                     | Tailscale (default)                                          | Proxy (`BEADS_FRONT_DOOR=proxy`)                                                                                                                    |
| ------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| You need            | A tailnet with Funnel and HTTPS certificates allowed         | A public DNS name (your domain, or a dynamic-DNS name), Caddy run as root so it can bind 443 and 10000                                              |
| Certificates        | Tailscale issues them                                        | Caddy gets publicly trusted ones automatically, or issues them from its internal CA; clients then pin that CA ([Private CA](client.md#private-ca)). |
| Owner approves with | The owner's Tailscale login, on a signed-in Tailscale device | An owner key you keep in a password manager; the hub stores only its SHA-256                                                                        |
| Private CLI port    | 10443, tailnet only                                          | None. Clients use the installer and their own tokens.                                                                                               |
| Details             | [Steps](#steps), [runbook, deploys](beads-hub.md#deploys)    | [Runbook, without Tailscale](beads-hub.md#without-tailscale), [decision 0007](decisions/0007-front-door-without-tailscale.md)                       |

Deploy refuses the proxy front door unless `enroll.json` uses owner-key
approval, so a proxy can never sit in front of Tailscale-header approval.

## The core pieces

| Piece   | Unit                           | Port                       | Job                                                                    |
| ------- | ------------------------------ | -------------------------- | ---------------------------------------------------------------------- |
| Dolt    | `beads-hub-dolt.service`       | 18130 (loopback)           | The database.                                                          |
| Core    | `beads-hub-core.service`       | 18131 (loopback)           | The Beads HTTP API. Only the gateway talks to it.                      |
| Gateway | `beads-hub-automation.service` | 18133, 18135, `serve.sock` | Per-machine tokens, tool scopes, enrollment and approval, attribution. |
| `dibs`  | on each client                 | none                       | The command agents use. Installed by the hub's `/install`.             |

A default deploy also runs a backup timer, which writes to
`~/.local/share/beads-hub/backups`, and a reclaim timer, which returns stale
claims to open. See
[what a default deploy also starts](#what-a-default-deploy-also-starts) for
every timer.

## Binaries and checksums

Deploy checks only the version strings (`bd version 1.4.0`,
`dolt version 2.7.5`), not a digest, so verifying the download is your job.
Linux assets:

| Tool         | Release asset                    | SHA-256                                                            | Where the digest comes from                                                                                                                             |
| ------------ | -------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Beads v1.4.0 | `beads_1.4.0_linux_amd64.tar.gz` | `aa15ed0645ad56ccccfb152d636c88877a3b8715c5c0c4a517da72dab0b81c5d` | Pinned in this repo: `scripts/install-binary.sh` (client installer), `Linux-x86_64` line.                                                               |
| Beads v1.4.0 | `beads_1.4.0_linux_arm64.tar.gz` | `aeeb3adf3bec5d6d85a682d6e45db42f674d0f874e4dd17b8cc75047dd233ad0` | Pinned in this repo: same file, `Linux-aarch64` line.                                                                                                   |
| Dolt v2.7.5  | `dolt-linux-amd64.tar.gz`        | `ab4f57f6031da5123d4edb9fa43676d5fe50cd08d099cdf3e0ae632bf378dbba` | Pinned in this repo (`scripts/contract/fetch.sh`), and equal to the digest GitHub lists for that asset on the dolthub/dolt v2.7.5 release (2026-12-18). |
| Dolt v2.7.5  | `dolt-linux-arm64.tar.gz`        | `56d1fbf89f173ba386421f13d401efce1dc1bd50f7f981ce37479b6aaa548d69` | Pinned in this repo (`scripts/contract/fetch.sh`), and equal to the per-asset digest on the dolthub/dolt v2.7.5 release (rechecked 2026-12-19).         |

- Beads:
  `https://github.com/gastownhall/beads/releases/download/v1.4.0/<asset>`. The
  archive holds `bd`. The release also carries a `checksums.txt` you can compare
  (the homelab retest checked the amd64 tarball against it).
- Dolt: `https://github.com/dolthub/dolt/releases/download/v2.7.5/<asset>`. The
  archive unpacks to `dolt-linux-<arch>/bin/dolt`. The retest found no checksums
  file at the release URL, so the only upstream source is the per-asset digest:
  `gh api repos/dolthub/dolt/releases/tags/v2.7.5 --jq '.assets[] | [.name,.digest] | @tsv'`.
- The repo pins all four digests above.
- Go module path: the core build fetches source from the `gastownhall/beads`
  repo by commit, but the module inside it is `github.com/steveyegge/beads` (see
  `hub/core-memory-author.patch`). That matters only if you fetch it through the
  Go module proxy yourself, as `go install` would. With the release archives
  above you never need it.

## Credentials and config files

Everything below lives under `~/.config/beads-hub` on the hub host unless the
path says otherwise. That directory is mode 0700. Never paste a secret into chat
or a shell history; write each file directly with tracing off (`set +x`).

| Path                                                                        | Mode           | What it is for                                                                                 | Created by                                              | Required                               |
| --------------------------------------------------------------------------- | -------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------- | -------------------------------------- |
| `~/services/beads-hub/bin/bd`, `dolt`                                       | 0755           | Pinned Beads and Dolt binaries.                                                                | You, step 1                                             | Yes                                    |
| `deploy.env`                                                                | 0600           | Hub DNS name, trusted release origin, front door, optional safeguards.                         | You, step 2                                             | Yes                                    |
| `gateway-token`                                                             | 0600           | The gateway's bearer for the core. 64 hex characters.                                          | You, step 3                                             | Yes                                    |
| `core-tokens`                                                               | 0600           | The core's token file. One line holding the same token as `gateway-token`.                     | You, step 3                                             | Yes                                    |
| `automation.json`                                                           | 0600           | Scoped tokens for automation clients. Use `{}` until you have one.                             | You, step 3                                             | Yes                                    |
| `enroll.json`                                                               | 0600           | Hub DNS name and how the owner approves (Tailscale login, or owner-key digest).                | You, step 4                                             | Yes, to enroll any client              |
| `cloud-hook-repos`                                                          | 0600           | Repos that use the cloud hook. May be empty. See [the runbook](beads-hub.md#cloud-hook-repos). | You, step 4                                             | Yes, once `enroll.json` exists         |
| `cli.json`                                                                  | 0600           | Registry of enrolled machines: SHA-256 of each token and its scopes.                           | You create `{}` (step 4); approvals and installers edit | Yes, to enroll any client              |
| `dolt-credentials`                                                          | 0600           | Dolt `root` password. This file is its only copy.                                              | First deploy                                            | Created for you. Back it up.           |
| `~/.config/beads/credentials`                                               | link           | Lets Beads read `dolt-credentials`.                                                            | First deploy                                            | Created for you                        |
| `serve.sock`                                                                | socket         | The private gateway socket that Tailscale Serve maps to port 10000. Unused with a proxy.       | Gateway at start                                        | Created for you                        |
| `policy.json`                                                               | 0600           | Write rules, such as `{"require_acceptance": true}`.                                           | You                                                     | Optional                               |
| `conventions.md`                                                            | 0600           | Labels and priorities served by `dibs conventions`.                                            | You, from `hub/conventions.md.example`                  | Optional                               |
| `oauth-signing-key`                                                         | 0600           | Signs OAuth tokens for chat apps and the standalone GitHub listener.                           | You                                                     | Optional, chat apps only               |
| `github-client-secret`, `hub.env`                                           | 0600           | The standalone GitHub OAuth listener (`--enable-public`).                                      | You                                                     | Optional, not needed for the core path |
| Deploy signers (`BEADS_DEPLOY_GNUPGHOME` or `BEADS_DEPLOY_ALLOWED_SIGNERS`) | operator-owned | Keys that auto-deploy trusts on `main`.                                                        | You                                                     | Needed only for auto-deploy            |

Client side, under `~/.config/beads-hub` on each enrolled machine: the hub name
in `host` and a per-machine gateway token. The installer creates both with your
home directory's permissions and never asks you to write them. Each machine
generates its own key, and nothing sends it to a hub that did not issue it.

## Steps

Before you start: run every step as a dedicated non-root user (for example
`adduser beads`), logged in directly rather than through `su` or `sudo`.
`bd serve` refuses to run from `/root`. `deploy.sh` checks the user, the systemd
user bus, lingering, tools, ports and its token files first, and lists every
problem with its fix before it changes anything. Other config files are read
later; a missing one fails the deploy then.

1. **Prepare the host.**
   - Enable lingering: `loginctl enable-linger "$USER"`.
   - **Tailscale:** join the host to your tailnet. Note its DNS name without the
     trailing dot. Funnel needs a tailnet policy that allows it and HTTPS
     certificates.
   - **Proxy:** point a public DNS name at the host, open 443 and 10000 in its
     firewall, and install Caddy.
   - Install the tools in the table above.
   - Download the Beads and Dolt release archives named in
     [Binaries and checksums](#binaries-and-checksums), verify each SHA-256, and
     put `bd` and `dolt` at `~/services/beads-hub/bin/bd` and
     `~/services/beads-hub/bin/dolt`. Deploy fetches and verifies the patched
     hub core itself.
   - Clone this repository to `~/code/beads-hub` and switch to `main`.
     Auto-deploy only looks there.

2. **Write `deploy.env`.** Create the directory
   (`install -d -m 700 ~/.config/beads-hub`), copy
   [deploy.env.example](../hub/deploy.env.example) and keep only two settings
   for now, three with a proxy. Use literal assignments with no quotes,
   mode 0600.

   ```sh
   BEADS_EXPECTED_HOST=<the hub's DNS name>
   BEADS_RELEASE_ORIGIN=<the exact origin URL of your checkout>
   # Proxy only:
   BEADS_FRONT_DOOR=proxy
   ```

   Delete or leave commented every other line. `deploy.sh` rejects unknown
   settings.

3. **Write the tokens.** With tracing off, from the hub host:

   ```sh
   set +x; umask 077; cd ~/.config/beads-hub
   token=$(openssl rand -hex 32)
   printf '%s\n' "$token" > gateway-token
   printf '%s\n' "$token" > core-tokens
   printf '{}\n' > automation.json
   unset token
   ```

4. **Turn on enrollment.** Write `enroll.json` with your hub's DNS name and how
   you approve machines, then create the other two files empty.

   **Tailscale:** your exact Tailscale login (what `tailscale status` shows for
   you).

   ```sh
   printf '{ "host": "hub.example.test", "owner": "you@example.test" }\n' > enroll.json
   ```

   **Proxy:** make an owner key and keep only its digest on the host. The key
   goes to a private file, not the screen, so an agent running this step never
   sees it.

   ```sh
   umask 077; key=$(openssl rand -hex 32); printf '%s\n' "$key" > owner-key
   digest=$(printf %s "$key" | sha256sum | cut -d' ' -f1); unset key
   printf '{ "host": "hub.example.test", "approval": "owner-key", "owner_key_sha256": "%s" }\n' "$digest" > enroll.json
   ```

   The owner then opens `~/.config/beads-hub/owner-key` in their own terminal,
   saves the key in a password manager and deletes the file. An agent doing the
   setup must not read it.

   With a private CA (Caddy's `local_certs`, step-ca), add `"private_ca": true`
   to either form so `/join` shows the pinned-CA install block. Give clients the
   CA file and its SHA-256 yourself; the hub never serves them.

   Then, for both:

   ```sh
   printf '{}\n' > cli.json
   : > cloud-hook-repos
   chmod 600 enroll.json cli.json cloud-hook-repos
   ```

5. **Deploy.** From the checkout on `main`, whose `origin` is
   `BEADS_RELEASE_ORIGIN`. This is the one deploy command; later manual deploys,
   `--enable-public` and `--migrate` reruns use it too.

   ```sh
   cd ~/code/beads-hub
   git switch main && git fetch origin main
   release_sha=$(git rev-parse origin/main)
   git show "$release_sha:hub/deploy.sh" | bash -s -- deploy "$release_sha"
   journalctl --user -u beads-hub-backup.service -n 15
   jq -r .project_id ~/.local/state/beads-hub/workspace/.beads/metadata.json
   ```

   The script fetches `origin/main` again before accepting the full SHA. It
   installs dependencies, runs the gateway tests, fetches the core, starts the
   services, takes a backup and health-checks everything. It rolls back on a
   failed check. If it stops with exit 3, a Beads schema migration needs your
   consent; read [migrations](beads-hub.md#schema-migrations) before rerunning
   with `--migrate`. After this the hub deploys itself
   ([auto-deploy](beads-hub.md#auto-deploy)).

6. **Add the routes.**

   **Proxy:** use the Caddy profile in
   [the runbook](beads-hub.md#without-tailscale). It sends 443 to the installer
   and only the approval paths on 10000 to the gateway. Check from outside that
   only those answer.

   **Tailscale:** compare `tailscale serve status` with the
   [port table](beads-hub.md#dibs) first. The unprivileged hub user may need
   `sudo -n` for Serve. Funnel 443 serves either this installer or the
   [OAuth MCP listener](beads-hub.md#optional-standalone-github-oauth-listener),
   never both.

   ```sh
   sudo -n tailscale serve --bg --https=10000 "unix:$HOME/.config/beads-hub/serve.sock"
   sudo -n tailscale serve --bg --https=10443 http://127.0.0.1:18133
   tailscale funnel --bg --https=443 http://127.0.0.1:18135
   tailscale serve status
   ```

   Check from off the tailnet that 10000 and 10443 are unreachable. After an
   upgrade, repeat the 10000 command. From the tailnet, make a disposable issue
   and check its history, and check that a read-only automation token gets 403
   for a write.

7. **Enroll the first client.** On the client machine, run the install block
   from the [client guide](client.md) with `BEADS_HUB_HOST` set to your hub's
   DNS name. It exits 75 and prints an approval line. Open the link: with
   **Tailscale**, on a Tailscale device signed in as the `owner` in
   `enroll.json`; with a **proxy**, from the owner network allowed in your Caddy
   profile, signing in with your owner key. Match the 12-character code within
   ten minutes and approve the work scopes. Run the same block again. On a
   private CA, use the [Private CA](client.md#private-ca) block with
   `BEADS_HUB_CA` and `BEADS_HUB_CA_SHA256` instead.

   Then enroll the hub host itself the same way, as the hub user. Auto-deploy
   files its failure beads through the hub host's own `dibs`. Approve it with
   write access and check `dibs health` there too.

8. **Check it.** On the client, run `dibs health`. Look for `connected=true` and
   `read=ok`. Then run `dibs setup` in a project, create a task with
   `dibs create --silent "<title>" --acceptance "<done when>"`, and close it
   with `dibs close <id> --reason "<outcome>"`. Add
   `{"require_acceptance": true}` to `policy.json` if you want the hub to insist
   on that. `dibs conventions` shows agents how to raise a human gate; copy
   [conventions.md.example](../hub/conventions.md.example) to `conventions.md`
   to add your own labels and priorities.

On a machine you can reach over SSH, `scripts/connect-machine.sh <name>` is an
alternative to step 7. See
[private network install](client.md#private-network-install).

## Outbound calls

Every host the hub and clients contact, read from the code. "Account?" means you
need your own account or credential with that service. Rows marked optional
belong to features you can leave unconfigured.

| Host                                                                  | When                                                                                     | Why                                                                                                 | Account?                          | Can it be avoided?                                                                                            |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `github.com`, `release-assets.githubusercontent.com` (release assets) | Hub step 1, prebuilt core preparation and every client install                           | Beads and Dolt release archives and the patched hub core                                            | No                                | Hub: fetch elsewhere, copy the files, check the digests above. Client: no mirror setting.                     |
| `codeload.github.com`                                                 | Source builds only (`hub/prepare-core.sh`)                                               | Beads source tarball, checked against a pinned SHA-256                                              | No                                | No setting. An offline hub must serve an identical archive itself (a `curl` shim, per the homelab retest).    |
| `proxy.golang.org`, `sum.golang.org` (Go toolchain and module proxy)  | Source builds only                                                                       | `GOTOOLCHAIN=go1.27.3` downloads that toolchain, then the core's modules                            | No                                | Possibly through your own `GOPROXY` mirror. Untested here.                                                    |
| `registry.npmjs.org`                                                  | Every release preparation (`npm ci`)                                                     | Locked gateway dependencies; every `resolved` URL in `hub/package-lock.json` is on this host        | No                                | Possibly through an npm registry mirror. Untested here.                                                       |
| `api.github.com` (through `gh`)                                       | Deploy, only if `cloud-hook-repos` lists repos; auto-deploy                              | Compares each listed repo's cloud hook with this release's, and auto-deploy opens a PR to update it | Yes: a GitHub login for `gh`      | Yes: leave `cloud-hook-repos` empty and auto-deploy unconfigured. Optional.                                   |
| `github.com/web-flow.gpg`                                             | Once, when you set up auto-deploy signers                                                | Imports GitHub's commit-signing key (runbook, step 3)                                               | No                                | Yes: auto-deploy is optional; name your own signers instead. Optional.                                        |
| `api.github.com`, `github.com` (`hub/inbox-github.js`, ops-sync)      | Runtime                                                                                  | Decision inbox issues through a GitHub App; ops-sync reads PRs and CI through `gh`                  | Yes: a GitHub App, a private repo | Yes: pick another channel in `channels.json`, and leave `ops.json` absent. Optional.                          |
| `api.telegram.org`                                                    | Runtime (`hub/inbox-telegram.js`)                                                        | Polls and posts the decision inbox through your bot                                                 | Yes: a Telegram bot token         | Yes. Optional.                                                                                                |
| Your `MATRIX_HOMESERVER`                                              | Runtime (`hub/inbox-matrix.js`)                                                          | Posts decisions to and reads answers from your room                                                 | Yes: a Matrix account and token   | Yes. Optional.                                                                                                |
| The HTTPS webhook URLs you list in `handoff-wake.json`                | Runtime (`hub/handoff-wake.js`)                                                          | POSTs to wake an agent when a handoff waits                                                         | Whatever that service needs       | Yes: the timer stays off without its config. Optional.                                                        |
| The HTTPS URLs you list in `activity-feed.json`                       | Runtime (`hub/activity-feed.js`)                                                         | Posts bead status changes                                                                           | Whatever that service needs       | Yes: the timer stays off without its config. Optional.                                                        |
| `api.github.com`, `github.com` (`hub/public.js`)                      | Runtime, only with `--enable-public`                                                     | GitHub OAuth sign-in for chat apps                                                                  | Yes: a GitHub OAuth app           | Yes: not part of the core path. Optional.                                                                     |
| `sentry.io`, `uptime.betterstack.com`, `appstoreconnect.apple.com`    | Runtime, only if `ops.json` names them (`ops/sync.py`)                                   | Syncs incidents, monitors and build status into beads                                               | Yes: a token for each             | Yes: ops-sync exits 0 when not configured. Optional.                                                          |
| Tailscale control plane and certificate issuer                        | Deploy (`tailscale status`) and runtime, Tailscale front door only                       | Node identity, Funnel and HTTPS certificates                                                        | Yes: a Tailscale account          | Yes: use the proxy front door.                                                                                |
| A public certificate authority (Caddy's default)                      | Runtime, proxy front door only                                                           | Caddy obtains and renews the certificate for your DNS name                                          | No                                | Yes: Caddy's internal CA (`local_certs`) and a pinned CA on each client ([Private CA](client.md#private-ca)). |
| Beads usage metrics host (`gastownhall-eventsapi.com`)                | Off: `hub/deploy.sh` and the client installer run `bd metrics off`                       | Anonymous usage metrics, on in stock Beads                                                          | No                                | Already avoided on the hub's stock `bd` and on clients. The source-built core is not separately checked.      |
| Dolt usage metrics host (`eventsapi.dolthub.com`) and release check   | Off: deploy sets `metrics.disabled` and `versioncheck.disabled` in the hub's Dolt config | Dolt usage metrics and the "latest release" check                                                   | No                                | Already avoided under the hub's `DOLT_ROOT_PATH`. A `dolt` you run by hand elsewhere still has both on.       |

Sources: `scripts/install-binary.sh`, `hub/prepare-core.sh`, `hub/deploy.sh`,
`hub/autodeploy.sh`, `hub/inbox-github.js`, `hub/inbox-telegram.js`,
`hub/inbox-matrix.js`, `hub/handoff-wake.js`, `hub/activity-feed.js`,
`hub/public.js`, `ops/sync.py`, `hub/package-lock.json`. The two usage-metrics
hostnames were seen in the binaries and in a blocked connection during a setup
trial, not in this repo's code. Calls made by your OS package manager, or by the
tools you install, are out of scope.

## What a default deploy also starts

A default deploy starts Dolt, core, the gateway and a backup. It enables only
the timers that work without setup: backup, reclaim and gate-alerts, which
delivers decisions once you connect a channel. Every other timer stays off until
the file in the last column exists. The public unit is installed, stopped and
disabled. Read from `hub/units`:

<!-- generated:timers -->

| Timer                           | Runs                               | Description                                          | On when this exists        |
| ------------------------------- | ---------------------------------- | ---------------------------------------------------- | -------------------------- |
| `beads-hub-activity-feed.timer` | 1 minute after the last run ends   | Check for bead status changes to post                | `activity-feed.json`       |
| `beads-hub-autodeploy.timer`    | 5 minutes after the last run ends  | Check Beads Hub main for a new release               | Always                     |
| `beads-hub-backup.timer`        | `OnCalendar=*-*-* 03:05:00 UTC`    | Nightly Beads Hub backup                             | Always                     |
| `beads-hub-digest.timer`        | `OnCalendar=*-*-* 19:00:00 UTC`    | Send the evening dispatch digest                     | `telegram.env`, `ops.json` |
| `beads-hub-gate-alerts.timer`   | 20 seconds after the last run ends | Check for new Beads human gates                      | Always                     |
| `beads-hub-handoff-wake.timer`  | 1 minute after the last run ends   | Check for unclaimed agent handoffs                   | `handoff-wake.json`        |
| `beads-hub-ops-sync.timer`      | `OnCalendar=*:0/10`                | Reconcile operational beads every ten minutes        | `ops.json`                 |
| `beads-hub-reclaim.timer`       | 2 minutes after the last run ends  | Check for expired Beads Hub leases                   | Always                     |
| `beads-hub-weekly.timer`        | `OnCalendar=*-*-* 04:15:00 UTC`    | Collect mature weekly cohorts and retry missed weeks | `ops.json`                 |

<!-- /generated:timers -->

To turn an optional job on, write its file, then either run the next deploy or
`systemctl --user enable --now beads-hub-<job>.timer`. To turn it off, remove
the file: the next deploy leaves its timer disabled. Deploys decide from the
files alone, so a timer you disable by hand while its file exists comes back
with the next deploy.

Auto-deploy has no file. It turns on once `deploy.env` names trusted commit
signers ([auto-deploy](beads-hub.md#auto-deploy)), and a deploy never stops it.

## GitHub Actions as a client

The client guide documents only Claude Code cloud sessions
([Cloud containers](client.md#cloud-containers)), whose session hook installs
`dibs`. It has no tested recipe for a GitHub Actions runner, which has no
session hook and is not on your tailnet. This page does not invent one. What the
code supports: a cloud key from `scripts/join.sh cloud ./cloud.key` is read from
the `BEADS_CLOUD_TOKEN` environment variable by the installer without further
approval.

## Optional extras

None of these is needed for a working hub. Most belong to one owner's own setup.
Skip them until the core works.

| Extra          | What it is                                                                                                  | Where                                                                                                                                |
| -------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Dispatch       | Starts coding agents for ready work. **macOS launchd only today.** Nothing ships for Linux systemd or cron. | [dispatch.md](dispatch.md), `ops/install-dispatch.sh`                                                                                |
| ops-sync       | A timer job that syncs PRs, CI and incidents into beads. Needs `ops.json`.                                  | [Where the watch list lives](beads-hub.md#where-the-watch-list-lives), `ops/`                                                        |
| Auto-merge     | PRs from the owner merge themselves when checks pass. Armed by ops-sync, single author.                     | [Decision records](decisions/README.md)                                                                                              |
| Codex review   | An automated review gate on pull requests.                                                                  | [Decision records](decisions/README.md)                                                                                              |
| Decision inbox | Human decisions sent to GitHub issues, Telegram or Matrix. Needs the hub host's own `dibs` (step 7).        | [Human gate alerts](beads-hub.md#human-gate-alerts)                                                                                  |
| Handoff wake   | The hub POSTs to an agent's HTTPS webhook when work is handed to it.                                        | [Wake an agent](beads-hub.md#wake-an-agent-for-its-handoffs)                                                                         |
| Backup extras  | Off-host copies and host health incidents. Local backups already run in a default deploy.                   | [Revocation and recovery](beads-hub.md#revocation-and-recovery), [Host and backup incidents](beads-hub.md#host-and-backup-incidents) |
| Chat apps      | ChatGPT and Claude connectors over MCP. Needs `oauth-signing-key` and callback URLs in `enroll.json`.       | [ChatGPT and Claude](beads-hub.md#chatgpt-and-claude)                                                                                |
| Named spaces   | Separate project and personal lists with their own tools.                                                   | [Create a space](beads-hub.md#create-a-space), [Chat guide](chat.md)                                                                 |
| Weekly report  | A weekly summary job.                                                                                       | [weekly.md](weekly.md)                                                                                                               |

The runbook mentions machines such as hel, the Pro and a NAS, a private inbox
repo and Better Stack. Those are the owner's own estate. Replace each with
yours, or leave it out.

## Not verified here

- Minimum host RAM, and release-preparation memory use.
- A long-running hub on arm64 (CI covers the Compose quickstart).
- The proxy front door with a public ACME certificate on a real VPS. The
  `Front door` workflow (`scripts/e2e/proxy-front-door.sh`) runs these steps on
  a fresh GitHub runner with no Tailscale, Caddy's internal CA and a private CA
  client: deploy, owner-key sign-in, approval from the host's own install and a
  human gate answered. It also confirms Caddy sends `X-Forwarded-Host` with
  `:10000` and replaces a client's `X-Forwarded-Host` and `X-Forwarded-For`.
- Any GitHub Actions client setup.
- That the optional timers stay quiet on a hub with none of their config, beyond
  reading their code.
