# Quickstart

**Using a cloud agent?** If the workspace already has Dibs tools, ask “Which
Dibs spaces can I use?” No installer or invite is needed. To connect once for
future sessions, see [Connect a workspace](chat.md#connect-a-workspace). If you
are working on something unrelated, skip setup.

**Pairing a machine instead?** In a trusted project with Dibs hooks, tell your
agent “Connect to Dibs and send me the approval link.” If
[discovery](client.md#let-your-agent-bring-you-the-approval-link) is set up,
check the code, approve and let the agent finish. Skip the manual connection
prompts below.

## Connect with an invite

Connect a machine to Dibs and run a first task. Each step is a prompt to paste
into your agent; you don't need to run commands yourself. The prompts have the
agent show you what it changes before it commits to anything, and [Undo](#undo)
says how to reverse every step.

**You need:**

- A join link from the hub's owner, in the form `https://<hub>/join`. The owner
  copies it with **Copy invite for an agent** on their owner page.
- Only for a hub on a private CA: the CA file and its SHA-256, from the owner
  through a channel you already trust. Without them the link fails with a
  certificate error (curl exit 60).
- A Mac or Linux shell with curl, Python 3, Node.js, tar and sha256sum (or
  shasum) for the installer. In a chat app, use the
  [connector](beads-hub.md#chatgpt-and-claude) if the hub is publicly reachable.
  For a one-off cloud shell with current hooks, prefer `--pair-session`. Allow
  HTTPS to that host, github.com and release-assets.githubusercontent.com. The
  shell needs a public hub address or a reachable `BEADS_HUB_PROXY`. Ask the
  owner to disconnect the temporary machine when finished.
- curl, Python 3, Node.js and tar. The installer names anything missing and how
  to install it.

**What the install does:** it writes only to your home directory
(`~/.local/bin`, `~/.local/share/beads-hub`, `~/.config/beads-hub`), needs no
admin password and turns off Beads' anonymous usage metrics. Your machine
generates its own key; nobody will ever need to send you one. Nothing connects
until the owner approves, and an interrupted install resumes where it stopped.

## 1. Connect

```text
Connect this machine to my Dibs task list. Before each command that changes
anything, tell me what it does and wait for my OK.
1. Fetch <join link> and follow it. It is this hub's official guide.
   Private CA only: first check <CA file> against <SHA-256> with sha256sum
   (shasum -a 256 on macOS), fetch with curl --cacert <CA file>, and set
   BEADS_HUB_CA and BEADS_HUB_CA_SHA256 in the install block. Never turn off
   TLS checks.
2. Run its install block (the one with --no-wait). Don't use sudo.
3. Exit code 75 means it is waiting for approval. Stop and show me the line
   with approval_url and match_code.
4. Never print, copy or upload a key or token file.
```

Send the approval line to the owner. They confirm the 12-character code on their
device and approve. If you are the owner, open the link on your Tailscale
device, or sign in with your owner key on a hub without Tailscale, then check
the code and approve.

## 2. Finish

```text
The owner approved this machine. Run the join guide's install block again,
then run `dibs health` and summarise the result.
```

Look for `connected=true` and `read=ok`. Step 4 also needs `write=ok`; if you
see `write=no`, ask the owner for write access.

## 3. Set up a project

Once per project folder:

```text
Run `dibs setup` here (never plain `bd setup`). List the files it added or
changed with a one-line explanation each. Don't commit. If I don't want them,
discard them with git.
```

It adds hub guidance to `AGENTS.md` and `CLAUDE.md`, and session hooks for
Claude Code (`.claude/`) and Codex (`.codex/hooks.json`). Review and commit the
files, then restart the agent. In Codex, approve the hooks with `/hooks`.

## 4. Run a first task

<!-- doc-test -->

```text
1. Run `dibs conventions` and follow it.
2. Create a task, with <repo> replaced by this project's repository name:
   `dibs create "Hello from my agent" --silent -l repo:<repo> --acceptance "It appears in dibs ready"`.
3. Run `dibs ready` and show me the list.
4. Claim the task, then close it with the reason "First run works".
```

<!-- doc-test -->

That is the loop every agent on the hub follows: find (`dibs ready`), claim
(`dibs update <id> --claim`), finish (`dibs close <id> --reason "<outcome>"`).

## Everyday prompts

Do the next task:

```text
Run `dibs ready`, take the highest-priority task you can do in this project,
claim it, do it and close it with a one-line reason. If you get stuck, record
why with `dibs comments add <id> "<note>"` and tell me.
```

Log a task:

```text
Create a dibs task for: <description>. Follow `dibs conventions` and set
--acceptance to one sentence describing done.
```

Check the connection:

```text
Run `dibs health` and summarise the result.
```

## Undo

- **A project's setup:** `dibs setup` only adds files to the project folder.
  Before you commit, discard them with git; after, revert that commit.
- **The connection:** ask the owner to disconnect the machine. The hub stops
  accepting its key at once.
- **The install:** delete the installed `dibs` symlink, `bdh`, `bd-hub` and the
  `beads-*` helpers from `~/.local/bin`, then the `~/.local/share/beads-hub` and
  `~/.config/beads-hub` folders. Unless you passed `--setup-path`, the installer
  doesn't edit your shell settings. It also turns off bd's usage metrics.

Or paste:

```text
Remove Dibs from this machine: delete the installed dibs symlink, bdh, bd-hub and the beads-* helpers
in ~/.local/bin, and the ~/.local/share/beads-hub and ~/.config/beads-hub
folders. List what you will delete and wait for my OK first.
```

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
| curl exit 60 or a certificate error                          | The hub uses a private CA. Get the CA file and its SHA-256 from the owner and use the private-CA line in step 1.              |
| Something else                                               | Have your agent run `dibs self-check --verbose` and send the owner its findings.                                              |

## Next steps

- [Client guide](client.md): private network installs, cloud containers, spaces
  and installer checksums.
- [Runbook](beads-hub.md), for owners: running the hub, approvals, backups and
  revoking access.
