#!/usr/bin/env python3
"""Restart a self-hosted GitHub Actions runner that has been offline too long
(hub-d4vij; the 2026-12-20 Pro outage left five workflows red for about 8h).

GitHub reports only online/offline, so the first time a runner is seen offline
is kept in a state file. Past the limit the runner's launchd job is restarted
once per limit. Configuration, JSON at $RUNNER_WATCHDOG_CONFIG (default
~/.config/beads-hub/runner-watchdog.json):
  {"repo": "owner/name", "runners": {"<runner name>": "<launchd label>"}}
Needs `gh` signed in with permission to list the repo's runners. Prints one line per action."""
import json
import os
import subprocess
import sys
import time
from pathlib import Path

HOME = Path.home()
CONFIG = Path(os.environ.get("RUNNER_WATCHDOG_CONFIG") or HOME / ".config/beads-hub/runner-watchdog.json")
STATE = Path(os.environ.get("RUNNER_WATCHDOG_STATE") or HOME / ".local/state/beads-hub/runner-watchdog.json")
LIMIT = 15 * 60


def plan(runners, state, now, limit=LIMIT):
    """(new state, runner names to restart). state maps a runner to when it was
    first seen offline, or when it was last restarted."""
    offline = {runner["name"] for runner in runners if runner["status"] != "online"}
    new, restart = {}, []
    for name in sorted(offline):
        since = state.get(name, now)
        if now - since >= limit:
            restart.append(name)
            since = now
        new[name] = since
    return new, restart


def main():
    config = json.loads(CONFIG.read_text())
    listing = subprocess.run(["gh", "api", "--paginate", "--slurp", f"repos/{config['repo']}/actions/runners?per_page=100"],
                             capture_output=True, text=True, timeout=55, check=True).stdout
    runners = [runner for page in json.loads(listing) for runner in page["runners"] if runner["name"] in config["runners"]]
    state = json.loads(STATE.read_text()) if STATE.exists() else {}
    state, restart = plan(runners, state, time.time())
    for name in restart:
        label = f"gui/{os.getuid()}/{config['runners'][name]}"
        done = subprocess.run(["launchctl", "kickstart", "-k", label], capture_output=True, text=True, timeout=30)
        print(f"restart {name} ({label}): exit {done.returncode}")
    STATE.parent.mkdir(parents=True, exist_ok=True)
    STATE.write_text(json.dumps(state))
    return 0


if __name__ == "__main__":
    sys.exit(main())
