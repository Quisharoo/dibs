# Releasing

## What is public

These are the interface a release promises to keep, or to list under **Changed**
in the [changelog](../CHANGELOG.md):

- the hub's HTTP API and MCP tools;
- `dibs` commands and flags (`bdh` stays as an alias);
- configuration files under `~/.config/beads-hub` (`deploy.env`,
  `channels.json`, `policy.json` and the channel files);
- the installer at `/install` and the `/join` flow.

Everything else, including `ops/`, the scripts' internals and test helpers, can
change in any release.

## Versions

While the hub is at 0.x, a minor release (0.2.0) may break the public interface
and a patch release (0.1.1) does not. From 1.0.0, only a major release breaks
it.

The hub deploys itself from `main`, and `deploy.sh deploy` accepts only the
current `origin/main`, so a release tags a commit that hubs already ran. To go
back to a release, roll back to its commit (see [the runbook](beads-hub.md) on
migrations first):

```bash
cd ~/code/beads-hub && git switch main && git fetch origin main --tags
bash ~/services/beads-hub/current/hub/deploy.sh rollback "$(git rev-parse 'v0.1.0^{commit}')"
```

Add `--enable-public` if the hub serves the public listener; without it the
rollback stops it.

## Cutting a release

1. Move the **Unreleased** entries in `CHANGELOG.md` under a new version heading
   with today's date, and set `version` in `package.json` and `hub/package.json`
   to match.
2. Merge that PR.
3. Tag the merge commit and publish the changelog section as the release notes:

```bash
gh release create v0.2.0 --target "$(git rev-parse origin/main)" --title v0.2.0 --notes-file notes.md
```
