# 0002 Decisions reach the owner only through the owner page

Status: Accepted 2026-12-14 (owner, beads-hub#69, onemore#3215)

## Decision

- Anything only the owner can decide or do is a human gate on its bead. The
  owner page lists open gates and is the only place to answer them
  ([how it works](../beads-hub.md#human-gates)). Nothing is pushed.
- An answer resolves the gate, appends the decision to the blocked beads and
  labels them `dispatch`, so work resumes with no further message.
- The page signs each answer in the gate's close reason. The gateways refuse
  that signature from clients. A job that needs the owner's word, such as a
  release train, requires it.
- A task with metadata `inbox_follow_up=external` already has an owner, such as
  a release train. It gets the answer and no second worker.
- An option can carry `"close": "superseded"` or `"close": "wont_do"`. When the
  owner picks it, the hub closes each blocked bead and does not label it
  `dispatch`. A comment still dispatches, so an agent reads what the owner
  wrote.
- Agents never ask the owner in chat about work that outlives the session.

## Why

- Questions in chat die with the session, and one per agent means the owner
  watches every pane. One queue with a default answer costs one tap.
- GitHub issues were a second surface for the same decision, with their own app,
  key, approver list and polling timer.

## Consequences

- Each decision carries one recommendation. A task carries steps and a
  completion check. Finishing a task queues an agent to verify the result.
- An answer is final once given. To change it, tell an agent or raise a new
  gate.

## Rejected

- A morning summary (inbox#5, closed: not until a decision is missed).
- Bridging Rex "waiting for you" sessions into the inbox (hub-segw.18): those
  were the owner's own conversations, and unattended work never runs in a pane.

## Revisit if

- A decision sat unseen for over a day, or the owner asks an agent "how's it
  going?" to learn something the page should have said.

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
- 2026-12-22 (hub-flm87) Removed the GitHub channel, its timer, named approvers
  for gates and the two-person rule for gates. The owner answered hub-3j0aq on
  the page from a phone, which was the proof this waited for. No hub used the
  two-person rule.
