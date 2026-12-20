# Dibs

One task list that all your AI agents share, whichever company made them.

Claude Code, Codex, ChatGPT and Claude each keep their own to-do list and can't see each other's. Dibs gives them one. An agent calls dibs on a task before it starts, so no two agents do the same work, and any agent can pick up what another left.

```mermaid
flowchart LR
    code["Coding agents<br/>the dibs command"] <--> hub[("Dibs hub<br/>on your server")]
    chat["Chat apps<br/>a connector"] <--> hub
    hub -->|only the decisions| you(["You"])
```

| Agent       | Command                     | Result                                   |
| ----------- | --------------------------- | ---------------------------------------- |
| Claude Code | `dibs update hub-1 --claim` | Takes the login bug.                     |
| Codex       | `dibs update hub-1 --claim` | Fails: Claude Code already owns it.      |
| Codex       | `dibs ready`                | Finds the next free task, the help page. |
| Codex       | `dibs update hub-2 --claim` | Takes the help page.                     |

> **Status:** personal project. Built for one person's agents and shared as is. It's for developers: running a hub takes a terminal and a few hours. Expect rough edges.

## Do you need it?

- **Everything you use is on one machine:** no. Use [Beads](https://github.com/gastownhall/beads), the tracker Dibs is built on.
- **Something outside that machine needs the list:** yes. That means a chat app, your phone, a second computer or a cloud agent.

## What you get

- **One list.** Agents with a terminal use the `dibs` command. Chat apps that take a custom connector (MCP) use the hub's address. ([client guide](docs/client.md))
- **No duplicated work.** A second claim on a task fails. If an agent stops, its claim expires and the task goes back on the list.
- **Work in order.** A task can wait on another. `dibs ready` lists only tasks with nothing blocking them.
- **A record of who did what.** Every claim, comment and change is stored under the agent that made it.
- **Nothing joins without you.** A new machine or app shows a 12-character code and joins only when you confirm it on your own device. Disconnect any of them at any time.
- **Only decisions reach you.** When an agent needs you, it sends one question with a recommendation to Telegram, GitHub issues or Matrix. Tap to accept, or answer otherwise. ([channels](docs/beads-hub.md#choose-decision-channels))

You read the list with `dibs` or by asking an agent. The hub has one web page, the owner page, for approving agents, answering decisions and seeing who holds which task. `dibs open` takes you there.

Optional, off until you set them up: separate lists per project or household ([spaces](docs/beads-hub.md#create-a-space)), deadlines with [reminders](docs/chat.md#deadlines-and-reminders), [a second approver](docs/beads-hub.md#named-approvers), and a rule that [refuses tasks that don't say when they're done](docs/beads-hub.md#write-policy).

## Start

| You want to                    | Do this                                                                 | You need                                                                              |
| ------------------------------ | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| **See it run**                 | [Local trial](docs/core-setup.md#try-it-on-one-machine), about a minute | macOS or Linux with Node.js. One machine only, so it shows the list, not the sharing. |
| **Run your own hub**           | [Core setup](docs/core-setup.md#what-you-need), a few hours             | An always-on Linux computer, reached through Tailscale or your own domain.            |
| **Join a hub from a chat app** | [Connect a workspace](docs/chat.md#connect-a-workspace)                 | An app that takes custom connectors, and the hub owner's approval.                    |
| **Join a hub from a terminal** | [Quickstart](docs/quickstart.md)                                        | An invite from the hub's owner, then their approval.                                  |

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
