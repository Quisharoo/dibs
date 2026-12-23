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
  through a channel you already trust.
- A Mac or Linux shell. What the installer needs and writes:
  [manual connection](client.md#manual-connection). In a chat app, use
  [the connector](chat.md) instead. For a one-off cloud shell, see
  [disposable homes](client.md#let-your-agent-bring-you-the-approval-link).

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

For project changes, see [Undo](client.md#undo). Ask your agent to list proposed
removals and wait for your approval.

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

See [troubleshooting](client.md#troubleshooting) in the client guide.

## Next steps

- [Client guide](client.md): the reference for private network installs, cloud
  containers, spaces, installer checksums, undo and troubleshooting.
- [Runbook](beads-hub.md), for owners: running the hub, approvals, backups and
  revoking access.
