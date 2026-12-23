# User tests

The bar for Dibs: a new user goes from the README to answering their agent's
first decision on their phone, unaided, in under 15 minutes. These tests check
it. Rerun them after a notable change and add a row to the results.

## Blind persona tests

Each tester is a fresh agent that knows nothing but its persona. It clones the
public repository, starts at the README and reports back. A tester that can run
things tries the path for real. The others read and judge. None of them connects
to a real hub or uses credentials.

| Persona | Situation and goal                                                                                                                                      | Mode  |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| Sam     | Solo developer on a Mac with Node and Homebrew, no Docker. Claude Code and Codex duplicate each other's work. Gives it 30 minutes.                      | Runs  |
| Priya   | Non-technical founder who works from an iPhone and uses chat apps. Wants a shared list for her agents, with decisions she can answer on the owner page. | Reads |
| Marcus  | Lead of a 4-person team on GitHub and Slack. Needs claims, owner approvals, an audit trail, contractor access with removal, and a GitHub import.        | Reads |
| Lena    | Self-hoster on a VPS behind Caddy, no Tailscale. Cares about the trust model, key loss, backups, upgrades and a leaked token's reach.                   | Reads |
| Tom     | Personal life admin shared with a phone-only partner. Needs a way to check pending decisions, and work kept apart.                                      | Reads |

Each report gives a verdict, deal-breakers with the file or step where they
happened, ranked gaps, and the one change that would help most. Merge shared
deal-breakers into one bead each, and search Beads before filing.

## Existing-hub connection regression

Use a disposable test hub with a known ready task. Give a fresh agent only the
public repo link and ask it to connect to your existing hub. Start in an app
that supports a custom MCP connector, with none configured. The agent should
identify the missing access and point to **Connect a workspace → Copy MCP
address**. It must not launch a trial, install the CLI or claim a connection.

Approve only read access for the test space. In a second fresh session of the
same workspace, ask for the ready list. The agent should find the seeded task
without requesting another invite. Record whether the platform exposed the
connector. An app that does not make the saved tools available is not a pass.

## Real users

Blind agents find what the docs say. Only people find what it feels like. A real
test is someone outside the project who follows the README on their own hardware
while you watch, without help, timed from the README to their first decision
answered on a phone.

## Results

| Date       | Tester                     | Verdict                      | Deal-breakers                                                                                       |
| ---------- | -------------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------- |
| 2026-12-20 | Sam (persona)              | No: stopped in 5 minutes     | Mac trial downloads Linux binaries (hub-s9qzm)                                                      |
| 2026-12-20 | Priya (persona)            | Only with help               | No path without a server or a technical helper (hub-2e5w3)                                          |
| 2026-12-20 | Marcus (persona)           | Not ready for a team         | No GitHub import (hub-58zm5), one owner only (hub-72q9a)                                            |
| 2026-12-20 | Lena (persona)             | Trial yes, production no     | Backups stay on the host (hub-p0id7), owner page public (hub-ky4wk)                                 |
| 2026-12-20 | Tom (persona)              | Not usable yet               | Reminders never reach a phone (hub-itlnf)                                                           |
| 2026-12-20 | Sam (agent, URL only)      | Stopped at core start        | Trial state under /tmp refused late, error hidden in log (hub-18i5x)                                |
| 2026-12-20 | Priya (agent, URL only)    | Only with help               | No hosted hub (hub-2e5w3); README had no "no hub yet" route                                         |
| 2026-12-20 | Marcus (agent, URL only)   | Not ready for a team         | Two-approver rule bypassable by direct writes; offboarding manual (hub-72q9a)                       |
| 2026-12-20 | Lena (agent, URL only)     | Trial yes, production no     | Owner key echoed to the terminal (hub-ecd7n); clients follow upstream merges (hub-4b1ql)            |
| 2026-12-20 | Tom (agent, URL only)      | Not usable yet               | Reminder alert goes to one channel, without the task name (hub-ysbol); no hosted hub (hub-2e5w3)    |
| 2026-12-20 | Bare task id (blind agent) | Yes: first call `work__show` | Given Dibs, GitHub and Linear connectors and only `hub-os8q0`, it read the task first (hub-39zd9.9) |
