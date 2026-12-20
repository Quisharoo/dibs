# Dibs

A shared to-do list for you and your AI agents.

Built on [**Beads**](https://github.com/gastownhall/beads), Dibs lets agents hand work to each other even if they’ve never heard of each other. Each one just needs access to the same list through the [`dibs` command](docs/client.md) or an [MCP connector](docs/chat.md).

- **Two bots that don’t talk to each other.** Muse compares a few printers and puts the model you picked on the list. Grok Bot picks up the task and adds the delivery date. You never have to copy the conversation across.
- **A machine that won’t be there tomorrow.** Report a bug in ChatGPT. An agent on a [temporary cloud VM](docs/client.md#let-your-agent-bring-you-the-approval-link) reproduces it and records the steps on the task. Delete the VM and Claude Code can still read those steps on your laptop.

**Everything on one machine?** [Beads on its own](https://github.com/gastownhall/beads) may be all you need.

## What it fixes

- **Two agents start the same job.** The first agent calls dibs. A second claim fails, so the other agent can pick something else. If the first agent stops renewing its claim, the task becomes available again.
- **Work starts too soon.** Make the release depend on the login fix. The release stays off the ready list until the fix is done.
- **You keep getting interrupted.** When an agent needs a decision, it can send a question and a recommendation to your [inbox](docs/beads-hub.md#choose-decision-channels). Accept it or give a different answer through Telegram, GitHub issues or Matrix.

## How it works

```mermaid
flowchart LR
    code["Coding agents<br/>the dibs command"] <--> hub[("Dibs hub<br/>Beads task list")]
    chat["Chat apps<br/>a connector"] <--> hub
    hub -->|only the decisions| you(["You"])
```

Two agents try to claim the same login bug.

| Agent       | Command                     | Result                                   |
| ----------- | --------------------------- | ---------------------------------------- |
| Claude Code | `dibs update hub-1 --claim` | Takes the login bug.                     |
| Codex       | `dibs update hub-1 --claim` | Fails: Claude Code already owns it.      |
| Codex       | `dibs ready`                | Finds the next free task, the help page. |
| Codex       | `dibs update hub-2 --claim` | Takes the help page.                     |

Ask an agent what's on the list or use the [`dibs` command](docs/client.md). Run `dibs open` to see who holds each task, answer decisions and approve new connections. Each change records which agent made it. You can disconnect one agent without affecting the others.

## Other ways to use Dibs

- **Personal errands.** Give a passport renewal a deadline and [set a reminder](docs/chat.md#deadlines-and-reminders) to book an appointment a month earlier.
- **Household tasks.** Keep repairs and shopping in a [separate space](docs/beads-hub.md#create-a-space). Give a household assistant access to that list while keeping your work projects private.
- **Team approvals.** Give teammates [individual sign-ins](docs/beads-hub.md#named-approvers) and require two people to approve a new agent connection.

## Get started

> **Status:** personal project. Built for one person's agents and shared as is. It's for developers: running a hub takes a terminal and a few hours. Expect rough edges.

| You want to                    | Do this                                                                 | You need                                                                              |
| ------------------------------ | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| **See it run**                 | [Local trial](docs/core-setup.md#try-it-on-one-machine), about a minute | macOS or Linux with Node.js. One machine only, so it shows the list, not the sharing. |
| **Run your own hub**           | [Core setup](docs/core-setup.md#what-you-need), a few hours             | An always-on Linux computer, reached through Tailscale or your own domain.            |
| **Join a hub from a chat app** | [Connect a workspace](docs/chat.md#connect-a-workspace)                 | An app that takes custom connectors, and the hub owner's approval.                    |
| **Join a hub from a terminal** | [Quickstart](docs/quickstart.md)                                        | Trusted discovery or an invite, then owner approval.                                  |

More: [runbook](docs/beads-hub.md) · [decision records](docs/decisions/README.md) · [dispatch](docs/dispatch.md). Older installs: `bdh self-update` gets you `dibs`, and `bdh` keeps working.

## Develop

Node.js 22.16 or newer.

```sh
npm run setup && npm run all
```

### Dev hub for contributors

For changing Dibs itself. To try Dibs instead, use the [local trial](docs/core-setup.md#try-it-on-one-machine), which runs pinned release binaries. `npm run dev` starts Dolt, the core and the gateway on loopback, with no systemd or Tailscale. It needs Dolt and the Beads 1.4.0 client (`bd-hub`, from the installer) on `PATH`, or `BEADS_DEV_DOLT`, `BEADS_DEV_CLIENT` and `BEADS_DEV_CORE` pointing at them. Data lives in `.dev/` (git-ignored, separate from the contract tests), so a restart keeps your tasks. Ctrl-C stops every server and frees ports 28140-28142 (`BEADS_DEV_PORT` moves them).

In a second shell, `.dev/bdh` is the hub client wired to it. `--acceptance` says what done looks like and `-l repo:demo` labels the task with its repository; the dev hub's policy asks for both:

```sh
.dev/bdh create 'Try the dev hub' -d demo --acceptance 'closed below' -l repo:demo --silent
.dev/bdh ready
.dev/bdh update <id> --claim
.dev/bdh close <id> --reason 'Dev hub works'
```

## License

MIT, see [LICENSE](LICENSE). Forked from Maximilian Antoni's [beads-ui](https://github.com/mantoni/beads-ui).
