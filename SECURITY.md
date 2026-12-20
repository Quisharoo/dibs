# security

## reporting a vulnerability

Report suspected vulnerabilities privately through GitHub's private
vulnerability reporting: open this repository's **Security** tab and choose
**Report a vulnerability** under _Security advisories_. Please do not open a
public issue, pull request or discussion for a suspected vulnerability first.

Include the affected version or commit, the steps to reproduce, and the impact
you observed. We acknowledge reports as soon as we can and will keep you updated
while we investigate and fix. The scope is this repository: the hub gateway
(`hub/`), the client and install scripts (`scripts/`), and the ops automation
(`ops/`). The pinned Beads core and Dolt are upstream projects; report issues in
their behaviour to them.

## what the hub protects

The runbook describes the [trust boundaries](docs/beads-hub.md) in full. In
short: the Beads core and Dolt listen only on loopback; machines reach the hub
through a per-client bearer, or through an opt-in public OAuth listener; and the
admin and approval pages require the owner's identity on a trusted network. The
gateway, not the core, is where a client's permissions and attribution are
enforced, so these are the invariants it keeps:

- **Attribution is assigned, not accepted.** The gateway sets the actor, owner,
  author and session from the authenticated credential; a client cannot forge
  them, in single or batch envelopes ([`cli.spec.js`](hub/cli.spec.js)).
- **Claims belong to one session.** A client cannot release, transfer or steal
  another session's claim ([`cli.spec.js`](hub/cli.spec.js)).
- **Gated work stays gated.** Only `dispatch_actors` may add the labels that
  hand work to an agent holding the operator's keys; acceptance-criteria and
  project policies hold across every create envelope; memory writes are limited
  to `memory_actors` ([`policy.spec.js`](hub/policy.spec.js)).
- **Public tokens are bound to one resource.** OAuth verification fails closed,
  binds each token to a single resource (audience), and checks the owner or
  saved grant on every request. Dibs exposes only tools selected for each space
  ([`gateway.spec.js`](hub/gateway.spec.js)).
- **Destructive routes are off.** Delete and sweep are not exposed through the
  gateway.

## how it is tested

Confidence here comes from checks anyone can rerun, not from a claim. All of
these run on every pull request through `npm run all`, except the contract test,
which runs as its own CI job:

- **Unit specs** (`npm run test:hub`) assert the invariants above against a fake
  core, including the abuse cases a hostile client would try: forged identity,
  claim theft, reserved labels, disabled routes and the OAuth boundaries.
- **Contract test** (`scripts/contract/run.sh`) drives the pinned, real Beads
  core and Dolt through the gateway. It ends with a **security abuse cases**
  block that asserts the gateway refuses forged identity, claim theft, reserved
  dispatch labels, a project mismatch, a path-traversal id and disabled routes
  against the live core — so a refusal is the gateway's, not the core rejecting
  an unknown shape. Reproduce it on Linux x86_64:

  ```sh
  scripts/contract/fetch.sh "$PWD/contract-bin"
  b=$PWD/contract-bin
  scripts/contract/run.sh "$b/core/bd" "$b/bd" "$b/dolt"
  ```

- **Supply chain.** CI actions are pinned by commit SHA; the client installer
  pins the `bd` binary and every client asset by SHA-256; a secret and host scan
  (`scripts/scan-secrets.js`) plus the shared organisation standard gate every
  pull request, on files, history, and the PR text.
- **Required review.** Merges to `main` require the build, the contract test and
  an independent automated code review to pass first. Work dispatched from
  external input opens a draft pull request, which is never armed for
  auto-merge, so a person reads the diff before it can land.

## assurance and provenance

Be plain about what this is: the checks above are the project's own automated
and internal review. **The repository has not had an independent third-party
security audit.** The most recent internal review (2026-12) covered the hub
gateway, the public OAuth listener, the dispatch automation and the installers,
statically and against a live local instance, as of commit `69d1db7`; it found
no authentication bypass, attribution forgery, injection, path traversal, policy
evasion, or owner-approval bypass. A point-in-time review ages with the code, so
trust the per-commit checks over this paragraph. If you run an audit, we will
link your report here.

## known behaviours, not vulnerabilities

- **Claim ownership.** CLI and MCP issue edits check the in-progress holder and
  pass revision guards to core. Use a fresh session per run and keep the
  revision you read. A new request with the same credential and no prior
  revision is indistinguishable from the current holder. Comments and dependency
  links remain collaborative. Metadata CAS checks ownership before forwarding,
  but core compares only the metadata value in that transaction.
- **Force-close.** A machine with close access can explicitly close another
  session's claim with `bd close --force --if-revision <revision> <id>`. Merge
  reconciliation uses this after verifying the PR. Unconditional bulk
  force-close is refused. Releasing another holder requires a coordinator grant.
- **Rate-limit keys trust the proxy.** The public listener keys its rate limits
  on the `X-Forwarded-For` header from the loopback proxy in front of it. Run it
  only behind a proxy that sets or overwrites that header (Tailscale Serve or
  Funnel), never one that passes a client-supplied value through.

## supported versions

Fixes land on `main`; run the latest. There are no long-term support branches.
