# Dibs

A shared to-do list for you and your AI agents.

An agent calls dibs on a task before it starts, so no two agents do the same work.

**There's no task board to open.** You and your agents read and change the list from chat apps and the `dibs` command. The hub's one web page is the owner page, where you approve agents, answer decisions, check reminders and see who holds which task. Teams and households can [give each approver a separate sign-in](docs/beads-hub.md#named-approvers) and require two people to agree on connections and inbox decisions.

You can [try Dibs for free on one machine](docs/core-setup.md#try-it-on-one-machine) without setting up a separate server. To share the list across machines, run a small server called a hub. Free, open source and built on the [Beads](https://github.com/gastownhall/beads) tracker, which the installer sets up for you.

> **Status:** personal project. Built for one person's agents and shared as is. Expect rough edges, and read [what it needs](#made-for) before running your own hub.

## What it fixes

For anyone running several AI agents, such as Claude Code, Codex, ChatGPT or Claude:

- **Two agents do the same task.** An agent claims a task before starting. A second claim fails, so the other agent picks something else. If an agent stops working, its claim expires and the task returns to the list.
- **Agents start work that isn't ready.** A task can wait on another. The ready list shows only tasks with nothing blocking them.
- **Each tool keeps its own to-do list.** Coding agents use the `dibs` command. Chat apps that support custom MCP connectors add the hub's address. All of them see one list.
- **You get asked about everything.** Agents send you only decisions, through GitHub issues, Telegram or Matrix. Accept the recommendation or answer.
- **You can't tell which agent did what.** A new machine or app shows a 12-character code, and it joins only after you confirm that code on your own device. Every change is recorded under its name, and you can disconnect it at any time.

Separate lists, such as work and errands, live in their own spaces. You choose which spaces and actions each app can use, and personal spaces can carry deadlines with [reminders in the Dibs inbox](docs/chat.md#deadlines-and-reminders).

## How it works

```mermaid
flowchart LR
    you(["You"]) -->|approve each agent once| hub[("Dibs hub<br/>on your server")]
    chat["Chat apps<br/>via connector"] <--> hub
    code["Coding agents<br/>via dibs"] <--> hub
    hub --> ready["Ready list"]
    ready -->|claim| work["Agent does the work"]
    work -->|close| hub
    hub -->|decisions only| you
```

Two agents see the same ready list:

| Agent       | Command                     | Result                                   |
| ----------- | --------------------------- | ---------------------------------------- |
| Claude Code | `dibs update hub-1 --claim` | Takes the login bug.                     |
| Codex       | `dibs update hub-1 --claim` | Fails: Claude Code already owns it.      |
| Codex       | `dibs ready`                | Finds the next free task, the help page. |
| Codex       | `dibs update hub-2 --claim` | Takes the help page.                     |

Pick one way in:

| You want to                         | Path                                                             | You need                                                                                                    |
| ----------------------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| **Try it on one machine**           | [Local trial](docs/core-setup.md#try-it-on-one-machine), minutes | macOS requires Docker. On Linux, use Docker or Node.js. No invitation, domain or public server.             |
| **Join someone's hub**              | [Quickstart](docs/quickstart.md), about five minutes             | A join link from the hub's owner.                                                                           |
| **Share a hub with other machines** | [Core setup](docs/core-setup.md#what-you-need), a few hours      | An always-on Linux computer, Tailscale or a domain with a reverse proxy, and you approve each machine once. |

The local trial is one client on one machine: no owner page, no invites and no way to add another machine. Several agents on that machine can still compete for tasks ([two-agent demo](docs/core-setup.md#two-agents-on-one-trial-hub)). Its tasks stay in the trial; a shared hub starts empty.

## Details

| What you get                    | How it works                                                                                                                                                                                                                                                |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **One list for every agent**    | Agents with a terminal use the `dibs` command. Chat assistants that support custom connectors use the hub's MCP address. ([client guide](docs/client.md))                                                                                                   |
| **No duplicated work**          | An agent claims a task before starting, and no other agent [can release that claim](hub/cli.spec.js).                                                                                                                                                       |
| **Tasks that wait their turn**  | A task can depend on another. The ready list shows only work whose blockers are done.                                                                                                                                                                       |
| **Know who did what**           | Every claim and comment is [recorded under the agent that made it](hub/gateway.spec.js).                                                                                                                                                                    |
| **Nothing joins without you**   | Each new machine or app shows a 12-character code, and you confirm it on your own device. Each machine makes its own key, and the installer [won't send it to a hub that didn't issue it](hub/enroll.spec.js).                                              |
| **Only decisions reach you**    | The [decision inbox](hub/gate-alerts.spec.js) sends each decision to GitHub issues, Telegram or Matrix. Accept the recommendation, or answer to decide otherwise. ([channels](docs/beads-hub.md#choose-decision-channels), [why](docs/decisions/README.md)) |
| **Tasks with a clear finish**   | Optionally, the hub [refuses tasks that don't say when they're done](hub/policy.spec.js).                                                                                                                                                                   |
| **Deadlines and reminders**     | Personal spaces take a due date per task. Reminders land in the [Dibs inbox](docs/chat.md#deadlines-and-reminders) on the owner page and through connected chat apps.                                                                                       |
| **Access you can take back**    | Disconnect one machine or app at any time. The others keep working.                                                                                                                                                                                         |
| **Agents that stay up to date** | Connected machines update themselves from the hub, so every agent runs the same version.                                                                                                                                                                    |

## Made for

- **Several AI agents working for one person**, such as chat assistants and coding agents like Claude Code or Codex.
- **Work with an order to it**, where one task has to wait for another.
- **An owner with an always-on Linux computer** reached through [Tailscale](https://tailscale.com/) or a reverse proxy with its own domain ([core setup](docs/core-setup.md#choose-a-front-door)), or a friend who runs a hub and invites you.

Dibs is less useful if you work with a single agent, or want a to-do app with a board you click through. Running a hub today takes a few hours and comfort with a terminal, or an agent you're happy to supervise in one.

## Get started

**You want to look before committing:** run the [local trial](docs/core-setup.md#try-it-on-one-machine). It needs no invitation, domain or public server, and it is single-client: one machine, no owner page and no invites.

**You have a join link or an invite** from the owner: follow the [quickstart](docs/quickstart.md). With neither, ask the owner to press **Copy invite for an agent** on their owner page; don't guess the link. If the owner also gave you a CA file and its SHA-256, the hub uses a private CA; the quickstart covers that. It's a set of prompts you paste into your agent. Each one asks before it changes anything, and the page says how to undo every step. About five minutes.

**You use a chat assistant with custom connectors:** follow [connect a chat app](docs/chat.md): add **Dibs** once in each compatible app with the address the hub's owner gives you, then approve it.

**You want your own hub:** start with [core setup](docs/core-setup.md), the minimum path to a hub and one client. The [runbook](docs/beads-hub.md) covers the rest. Then open your owner page (`https://<hub>:10000/admin`), press **Copy invite for an agent** and paste the invite to the agent. It holds your hub's real `/join` link and no credentials.

Existing installs can run `bdh self-update` to get `dibs`. The `bdh` command keeps working.

---

**[Quickstart](docs/quickstart.md)** · [Core setup](docs/core-setup.md) · [Client guide](docs/client.md) · [Runbook](docs/beads-hub.md) · [Decision records](docs/decisions/README.md) · [Dispatch](docs/dispatch.md)

## Develop

Node.js 22.16 or newer.

```sh
npm run setup && npm run all
```

### Run a local hub

`npm run dev` starts Dolt, the core and the gateway on loopback, with no systemd or Tailscale. It needs Dolt and the Beads 1.4.0 client (`bd-hub`, from the installer) on `PATH`, or `BEADS_DEV_DOLT`, `BEADS_DEV_CLIENT` and `BEADS_DEV_CORE` pointing at them. Data lives in `.dev/` (git-ignored, separate from the contract tests), so a restart keeps your tasks. Ctrl-C stops every server and frees ports 28140-28142 (`BEADS_DEV_PORT` moves them).

In a second shell, `.dev/bdh` is the hub client wired to it:

```sh
.dev/bdh create 'Try the dev hub' -d demo --acceptance 'closed below' -l repo:demo --silent
.dev/bdh ready
.dev/bdh update <id> --claim
.dev/bdh close <id> --reason 'Dev hub works'
```

## License

MIT, see [LICENSE](LICENSE). Forked from Maximilian Antoni's [beads-ui](https://github.com/mantoni/beads-ui).
