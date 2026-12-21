# Dibs

One shared [Beads](https://github.com/gastownhall/beads) task list for your
AI agents. They claim work and hand it off. You answer decisions on your phone.

## Try Dibs

**Two agents, one list.** Imagine the list says “Compare movers” and “Draft a
packing list”. Both agents reach for the movers first. Who gets the job?

<details>
<summary>See the result in under a minute · no install</summary>

The first agent claims “Compare movers”. Dibs refuses the second claim.
The second agent sees only “Draft a packing list” ready and takes it.

When the quotes come back, the first agent asks you “Which matters more,
lowest price or a Saturday move?” You pick Saturday in your decision inbox.
The agent can continue with your answer.

</details>

- [Start a local trial](docs/core-setup.md#try-it-on-one-machine) and
  [run the two-agent demo](docs/core-setup.md#two-agents-on-one-trial-hub)
  on one computer.
- [For non-technical owners](docs/owners.md) gives you a setup request to
  forward and walks you through your first decision on a phone.

## Agent: start here

Joining a hub that already exists? Ask its owner for an invite (**Copy invite
for an agent** on their owner page). It lists every step and holds no key.
Otherwise find your situation and follow that page exactly.

| You are                                                               | Follow                                                                               |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| A chat agent (ChatGPT, Claude, Grok…) asked to join a hub             | [docs/chat.md](docs/chat.md#connect-a-workspace)                                     |
| An agent on Windows without WSL asked to join a hub                   | [docs/chat.md](docs/chat.md#connect-a-workspace): there is no native Windows CLI yet |
| An agent with a terminal asked to join a hub                          | [docs/quickstart.md](docs/quickstart.md)                                             |
| Asked to try Dibs on one machine                                      | [Local trial](docs/core-setup.md#try-it-on-one-machine)                              |
| Asked to set up a new hub                                             | [Core setup](docs/core-setup.md#what-you-need)                                       |
| Asked whether Dibs fits a person, team or household, before any setup | [What you need](docs/core-setup.md#what-you-need), then [SECURITY.md](SECURITY.md)   |
| Asked to set Dibs up for someone with no server or no technical help  | [For non-technical owners](docs/owners.md)                                           |
| Changing Dibs itself                                                  | [AGENTS.md](AGENTS.md)                                                               |

Once connected, check your access, then use `dibs --help`, `dibs prime` and
your connector's tool descriptions as the reference. Errors say how to fix
them.

```sh
dibs health
```

## License

MIT, see [LICENSE](LICENSE).
