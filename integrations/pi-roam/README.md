# Dibs

A [Pi Roam](https://pi.dev) plugin for owners who already have the `dibs` CLI
connected on the machine that runs Roam.

- **Task board.** Home → Dibs lists the queue from `dibs list --json`. Every Pi
  owner on that Roam server sees the queue as that machine's Dibs identity. The
  plugin stores no hub data, and shortens descriptions to 1,600 characters.
- **Start a session from a task.** Pick a task and a project. The new private
  session starts with a reference to the task, for context only. It does not
  claim the task.
- **One identity per conversation.** Roam runs every conversation of a session
  in one process. For Bash calls that mention `dibs` or `bdh`, the plugin sets
  `BEADS_CALLER=pi` and a `BEADS_CALLER_SESSION` for that conversation, so two
  conversations never share a claim. It leaves values you set yourself alone.

`dibs` renews claims itself while the session's process runs. Roam stops an idle
session, and its claims then lapse.

A script that calls `dibs` without the command mentioning it gets the session's
identity instead of the conversation's. Set both variables yourself, from the
first claim, when a script must share a claim with direct commands.

## Install

Pi Roam 1.10 is an alpha, so check the plugin again after each Roam upgrade.
From a checkout of this repository:

```sh
pi-roam plugin check integrations/pi-roam
pi-roam plugin install integrations/pi-roam
```

## Develop

`npm run test:roam` at the repository root runs the tests that need no Roam
packages, as does `npm run all`. `pi-roam plugin check` covers the rest. Files
here follow Roam's own formatting, so the repository's Prettier skips them.
