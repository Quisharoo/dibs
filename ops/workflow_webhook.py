"""Loopback receiver for GitHub webhook wakeups. Only gh supplies evidence.

A watched main workflow's completion wakes the CI pass (sync.py --ci-only).
A pull request event in a pr_repos repository wakes the landing pass
(sync.py --pr-only), so a green PR gets its review status and auto-merge
within a minute instead of at the next ten-minute timer run. A delivery is only
a wakeup: each pass reads the current state from GitHub itself."""
import hmac
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
from pathlib import Path
import subprocess
import sys
import threading
import time

import sync

# hub/ports.js owns this number; hub/ports.spec.js fails if they differ.
PORT = 18139


# Events that can change whether an open PR may land: a push to it, Codex's
# review or receipt comment, a finished check suite, or main moving under it.
PR_ACTIONS = {
    "pull_request": {"opened", "reopened", "synchronize", "ready_for_review"},
    "pull_request_review": {"submitted"},
    "issue_comment": {"created", "edited"},
    "check_suite": {"completed"},
}


def route(event, payload, config):
    """Which pass a verified delivery wakes: "ci", "pr" or None."""
    repo = payload["repository"]["full_name"]
    if event == "workflow_run":
        run = payload["workflow_run"]
        if (payload["action"] != "completed" or run["head_branch"] != "main"
                or repo != config["workflow_repo"]):
            return None
        modes = config.get("workflow_modes", {})
        paths = {".github/workflows/" + sync.workflow_file(name, modes)
                 for name in config["workflows"]}
        return "ci" if run["path"] in paths else None
    if repo.casefold() not in {name.casefold() for name in config.get("pr_repos", ())}:
        return None
    if event == "push":
        # Armed PRs fall behind when main moves; the pass updates their branches.
        return "pr" if payload.get("ref") == "refs/heads/main" else None
    if payload.get("action") not in PR_ACTIONS.get(event, ()):
        return None
    if event == "issue_comment" and not payload["issue"].get("pull_request"):
        return None
    return "pr"


def delivery(event, signature, body, secret, config):
    """(HTTP status, pass to wake or None) for one delivery."""
    expected = b"sha256=" + hmac.digest(secret, body, "sha256").hex().encode()
    if not secret or not hmac.compare_digest(signature.encode("latin1"), expected):
        return 403, None
    try:
        payload = json.loads(body)
        wake = route(event, payload, config)
    except (ValueError, KeyError, TypeError, AttributeError, RecursionError):
        return 400, None
    return (202, wake) if wake else (204, None)


class Handler(BaseHTTPRequestHandler):
    timeout = 5

    def do_POST(self):
        if self.path not in ("/workflow-run", "/github"):
            return self.send_error(404)
        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            return self.send_error(400)
        if not 0 < length <= 2 ** 20 or "Transfer-Encoding" in self.headers:
            return self.send_error(413)
        body = self.rfile.read(length)
        if len(body) != length:
            return self.send_error(400)
        status, wake = delivery(self.headers.get("X-GitHub-Event"), self.headers.get("X-Hub-Signature-256", ""),
                                body, self.server.secret, sync.load_config())
        if wake:
            self.server.passes[wake].set()
        self.send_response(status)
        self.send_header("Content-Length", "0")
        self.end_headers()


def reconcile(pending, mode):
    # Coalesce bursts. Clearing before starting preserves arrivals during a scan.
    while pending.wait():
        pending.clear()
        result = subprocess.run([sys.executable, str(Path(__file__).with_name("sync.py")), f"--{mode}-only", "--apply"])
        if result.returncode:
            print(f"{mode} sync failed, retrying in one minute", file=sys.stderr)
            pending.set()
            time.sleep(60)


def main():
    secret = sync.CONFIG.with_name("workflow-webhook.secret").read_bytes().strip()
    if not secret:
        raise ValueError("Empty workflow webhook secret")
    with HTTPServer(("127.0.0.1", PORT), Handler) as server:
        server.secret = secret
        server.passes = {"ci": threading.Event(), "pr": threading.Event()}
        for mode, pending in server.passes.items():
            # Catch up after a restart, including interrupted deliveries.
            pending.set()
            threading.Thread(target=reconcile, args=(pending, mode), daemon=True).start()
        server.serve_forever()


if __name__ == "__main__":
    main()
