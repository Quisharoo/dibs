# 0001 Owner PRs merge and deploy themselves

Status: Accepted 2026-12-14 (owner, hub-segw.7, onemore#3210, beads-hub#61)

## Decision

- A ready PR authored by the owner's account merges itself once its repo's
  required checks pass: ops-sync on hel arms squash auto-merge. In repos Codex
  reviews, one required check is `codex-review`, which ops-sync posts on each
  PR's head: pending until the review finishes, failing while a Codex thread is
  unresolved. Ops-sync refuses to arm a PR in a configured review repo if
  `codex-review` is missing from the required checks. GitHub applies the
  repository's current rules and bypass permissions at merge time.
- For Dibs, enable “Require branches to be up to date before merging” on main's
  required checks before rolling out ops-sync. Apply it to all merge paths,
  including already armed PRs. GitHub blocks stale heads even if main advances
  after arming. Ops-sync refuses to arm without strict protection and handles
  one ready owner PR at a time: the most urgent bead named in a PR's `Bead:`
  lines, title or branch first (P1 before P2), then lowest PR number. It updates
  a behind branch only once its existing required checks pass, even when already
  armed. Conflicts, requested changes and failed, pending or missing checks on a
  behind head let the next ready PR proceed. A failed head needs a repair or a
  targeted rerun before another automatic refresh. Verify that a stale PR stays
  blocked until checks pass again on the updated head.
- A clean review carries over a rebase or a merge of the base branch when the
  PR's net diff from its merge base stays the same. When the diff changes,
  ops-sync requests another review once per head only for PRs authored by the
  configured owner (`auto_merge_author`). Other authors wait for review. A
  missing first review leaves auto-merge pending. The owner can instead use the
  manual path below (hub-15tj4).
- A Dibs cloud hook refresh can land without a second review when ops-sync
  verifies the exact output from the prepared main release. It checks the owner,
  repository, branch, single parent and complete file trees. Only
  `.claude/hooks/beads-cloud.py` may change, as a regular non-executable file.
  Missing evidence requires review. Open Codex findings still block the PR.
- When Codex's review of the head (or its unchanged diff) finds nothing,
  ops-sync resolves the open Codex threads raised on earlier commits: Codex did
  not raise them again. A thread raised on the reviewed commit itself stays
  open. Dispatch workers fix findings but cannot resolve threads (2026-12-16).
- Only repos with at least one required check are armed. A repo without one
  fails the org standard check instead (hub-segw.23).
- beads-hub deploys itself from `main` every 5 minutes. A failed deploy files a
  bead with the log; a deploy deferred over an hour files one too.
- Unattended work runs headless through ops-dispatch (the dispatch labels in
  `policy.json`), highest priority first, two tries per bead, in the bead's
  `repo:` checkout. The [dispatcher](../dispatch.md) owns the claim. It hands
  waits to ops-sync, which returns verification to the queue. The merge closer
  closes any open bead named on a `Bead:` line of a PR merged in the last 7 days
  ([dispatch](../dispatch.md)).
- A repo can list the paths whose changes need Codex in
  `.github/codex-review.json` (`{"paths": [glob, ...]}`, read from the base
  commit, matched case-insensitively). A PR touching none of them can pass
  `codex-review` without a new review if it has no open Codex findings. Changes
  to the list itself always need review. A missing, empty or invalid list, or an
  incomplete file comparison, also requires review. Beads-hub has no list.
- Codex is the only automated reviewer, including for Codex-written PRs in
  review scope. Same-vendor review is accepted; there is no second-vendor status
  (hub-3igp9).
- Exception: work dispatched from text outsiders can write (Sentry, Better
  Stack), or by a machine in the policy's `dispatch_review_actors`, opens a
  draft PR, which never merges itself, so the owner reads it before it lands.
  Dispatch files no human gates (owner, 2026-12-22, hub-e28k6). Stuck-PR beads
  keep a PR's title and branch fenced in the description.

## Owner merge when review is unavailable

If the reviewer never starts or runs out of credits, leave auto-merge pending.
The owner can review the current diff and merge manually in GitHub once all
required CI passes. Resolve any open findings first. Use the pull request
override only for the unavailable review. Agents never use the override.

Keep CI and branch freshness in a separate active ruleset with no bypass actors.
The owner-only PR override belongs on the review rule. To add the independent CI
protection to a repository with the existing combined rule, run this once from
the Dibs checkout with repository administration access. The command copies the
current checks and their source restrictions, leaves the original rule in place,
and enforces freshness even on manual merges.

```sh
gh api 'repos/{owner}/{repo}/rules/branches/main' |
  jq -e '[
    .[] | select(.type == "required_status_checks")
    | .parameters.required_status_checks[]
    | select(.context != "codex-review")
  ] | unique_by([.context, .integration_id]) |
  if (map(.context) | contains(["standard / check", "contract", "build (22.x)", "build (24.x)"]))
  then {name:"Dibs CI for all merges", target:"branch", enforcement:"active",
    bypass_actors:[], conditions:{ref_name:{include:["~DEFAULT_BRANCH"],exclude:[]}},
    rules:[{type:"required_status_checks",parameters:{
      strict_required_status_checks_policy:true, required_status_checks:.
    }}]}
  else error("Missing required Dibs checks") end' |
  gh api --method POST 'repos/{owner}/{repo}/rulesets' --input -
```

## Trust boundaries (hub-t80jz)

Ops-sync checks required status names before arming auto-merge. A PR that edits
the workflow producing a required status can change what counts as a pass. An
agent using a token with repository administration rights can also change the
rules themselves. The owner's account provides no isolation between the author
and the administrator when both use that token.

The hub verifies the commit against operator-configured signers. Trusting
GitHub's web-flow key accepts GitHub-signed merges without independent evidence
that checks passed. The macOS launcher (`ops/run-latest.sh`) runs the fetched
script without checking a signature.

Independent enforcement requires all of the following. These are rollout
requirements, not guarantees of the current automation.

- Give agents no administration or ruleset bypass rights. Require a workflow
  pinned by SHA in the shared workflow repository through the ruleset.
- Run the comparison from trusted main against test and coverage reports. Reject
  fewer tests, more skips, lower coverage or lower effective thresholds.
  Identify the regression and how to restore the baseline.
- Restrict the release key to a trusted main job that signs the exact revision
  after required checks pass. Both consumers must verify that authorization for
  the intended repository and revision before executing its code.

## Why

- Asking a person to merge or deploy turned every finished change into an
  interruption, and the merges were never judgement calls: the required checks
  decided.
- Evidence it works: hub-4wpm, hub-1pw2 and hub-segw.10 were dispatched and
  merged with nobody watching (onemore#3218, #3221, #3224); six more beads
  followed the same evening.

## Consequences

- The required checks and Codex's review are the only gates, so their strength
  is the system's quality. A judgement the pipeline asks for is read by code, or
  it gates nothing: beads-hub#96 merged with two open Codex P1s before ops-sync
  read the review (beads-hub#98). Weakening one is never a way to land
  something.
- A push to an armed PR after it merges is orphaned. Push the whole change
  before marking ready, or reopen as a new PR.
- Stacked PRs conflict after a squash merge; CI fails a stacked PR
  (hub-segw.12).

## Revisit if

- A merged change is reverted, or causes a bug bead within 7 days, more than
  once a week (measured weekly by hub-segw.22).
- A person had to step in on landing more than once a week.
- More than a quarter of Codex threads are resolved with no later commit on the
  PR: the review is noise, and resolving has become a ritual. Narrow the repo's
  review guidelines to P0/P1 rather than loosening the gate.

## History

- 2026-12-16: the repo, not ops-sync, owns which paths need Codex. onemore's
  rules said only sensitive changes, but every PR waited on `codex-review`.
- 2026-12-16: ops-sync asks Codex to re-review a changed diff and carries the
  review over diff-identical rebases, after three PRs sat green overnight
  waiting on a review nobody requested (hub-15tj4).

- 2026-12-14: replaced "agents review and land PRs" in the owner's agent
  instructions.
- 2026-12-14: Codex's verdict gates merging (beads-hub#98), after #96 merged
  with two open P1s; #98 itself merged with an open P1 because it gated only
  ops-sync's arming. The decision called for requiring `codex-review`
  (hub-rb6k4).
- 2026-12-15: dispatched PRs from Sentry and Better Stack beads open as drafts.
  A security review found a forged `fatal` Sentry event could brief an
  unattended worker whose PR then merged itself, guarded only by the model's
  judgement and Codex's review.
- 2026-12-18: the owner scrapped the Pro-run `claude-review` status a day after
  it landed (beads-hub#169, reverted in #175). It became required before its job
  posted statuses, so #173 sat on Expected until a manual ruleset edit.
  Same-vendor Codex review stays.
- 2026-12-16: a clean re-review resolves the Codex threads it did not raise
  again, after beads-hub#137 and #139 sat red with their P1s fixed.
- 2026-12-19: restricted automatic re-review requests to the owner's PRs.
  Previously, updates to any reviewed PR could trigger a request.
- 2026-12-23: a PR with an open Codex finding needs Codex's re-review even when
  its diff no longer touches the review paths. onemore#3450's fix moved it out
  of scope, so Codex was never asked again and its thread blocked for a day.
