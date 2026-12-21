# 0002 Decisions reach the owner only through the inbox

Status: Accepted 2026-12-14 (owner, beads-hub#69, onemore#3215)

## Decision

- Anything only the owner can decide or do is a human gate on its bead.
  `hub/inbox.js` sends each open gate through a decision channel. Operators pick
  channels in `channels.json`; GitHub is the only one (`hub/channels.js`). The
  GitHub channel (`hub/inbox-github.js`) uses the Quisharoo Agents app to open
  one issue per gate in the private `Quisharoo/inbox` repo. GitHub notifies the
  named approvers assigned to the issue.
- Each channel has one operator-configured list of individual accounts. Roles
  and issue assignment confer no authority. The core checks who closed the gate
  and whose replies count. It logs unauthorized closures and reopens the gate on
  the channel. Every channel passes the same contract tests
  (`hub/inbox-contract.js`).
- Hubs with [named approvers](../beads-hub.md#named-approvers) count only the
  mapped closer's own answer and can require a second person to give the same
  answer on a fresh post. Both identities must still be authorized at
  resolution.
- By default any listed approver can close a decision. The last comment by a
  listed approver or a picked option on a channel with buttons answers it.
  Without either, closing as completed accepts the recommendation. An authorized
  answer resolves the gate, appends the decision to the blocked beads and labels
  them `dispatch`, so work resumes with no further message.
- A task with metadata `inbox_follow_up=external` already has an owner, such as
  a release train. Record only the issue link and closure time for that task.
  Its owner reads the current answer before acting, including comments added
  after closure. The hub resolves the gate without dispatching a second worker
  for that task.
- An option can carry `"close": "superseded"` or `"close": "wont_do"`. When the
  owner picks it with no comment (or accepts it as the recommendation), the hub
  closes each blocked bead with the decision link as the reason and does not
  label it `dispatch`. A comment or a decline still dispatches, so an agent
  reads what the owner wrote.
- Agents never ask the owner in chat about work that outlives the session.

## Why

- Questions in chat die with the session, and one per agent means the owner
  watches every pane. One queue, pushed to the phone, with a default answer,
  costs one tap.
- Closing with no comment matched what the owner did naturally on the first test
  issue.

## Consequences

- Each decision carries one recommendation. A task carries steps and a
  completion check. Closing a task queues an agent to verify the result.
- The app's private key lives only on hel (`~/.config/beads-hub/inbox-app.pem`,
  mode 600).

## Rejected

- A morning summary (inbox#5, closed: not until a decision is missed).
- Bridging Rex "waiting for you" sessions into the inbox (hub-segw.18): those
  were the owner's own conversations, and unattended work never runs in a pane.

## Revisit if

- A decision sat unseen for over a day, or the owner asks an agent "how's it
  going?" to learn something the inbox should have said.

## History

- 2026-12-19 (hub-3k5wg) Options gained a typed `close` outcome. Two dispatched
  runs had cost about 30k tokens each only to close their beads as superseded by
  a decision the owner had already made.

- 2026-12-18 (hub-r37x2, hub-vq4wo, hub-sfgdz) The inbox became a channel
  contract with GitHub as its first channel. The core checks who can answer
  across all channels.

- 2026-12-15 (hub-segw.26) Removed the phone alert fallback at the owner’s
  request. Missing inbox configuration now logs an error.
- 2026-12-18 (hub-8of83, inbox hub-ba8la) The owner accepted named approvers for
  teams. The original single recipient kept one person's queue simple. Teams
  keep one inbox and can share responsibility. Area routing is deferred.
- 2026-12-20 (hub-4nchz) Recorded that Telegram and Matrix channels shipped
  alongside GitHub, chosen in `channels.json`.
- 2026-12-21 (hub-42bo5) Removed the Telegram and Matrix channels, pairing and
  every pushed notice. The owner found the cards confusing and wants no pushed
  messages: gates are answered on the owner page and `dibs moved` shows how many
  wait. GitHub stays until page answers are proven.
