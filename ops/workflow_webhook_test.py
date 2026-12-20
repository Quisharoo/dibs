import hmac
from io import BytesIO
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from fake_commands import Hub
import workflow_webhook as hook

sync = hook.sync
CONFIG = json.loads(Path(__file__).with_name("ops.json.example").read_text())
REPO = CONFIG["workflow_repo"]


class Delivery(unittest.TestCase):
    def send(self, event="workflow_run", action="completed", branch="main", repo=CONFIG["workflow_repo"],
             file="nightly-ci.yml", tamper=False):
        body = json.dumps(dict(action=action, repository=dict(full_name=repo),
                               workflow_run=dict(head_branch=branch, path=".github/workflows/" + file))).encode()
        signature = "sha256=" + hmac.digest(b"fixture", body, "sha256").hex()
        return hook.delivery(event, signature, body + (b" " if tamper else b""), b"fixture", CONFIG)

    def test_only_signed_completions_for_watched_main_workflows_wake_sync(self):
        self.assertEqual(self.send(), 202)
        self.assertEqual(self.send(file="app-evals.yml"), 202)
        self.assertEqual(self.send(tamper=True), 403)
        for kwargs in (dict(event="push"), dict(action="requested"), dict(branch="feature"),
                       dict(repo="other/app"), dict(file="unwatched.yml")):
            self.assertEqual(self.send(**kwargs), 204)

    def test_http_wakes_worker_only_after_authentication(self):
        body = json.dumps({"action": "completed", "repository": {"full_name": REPO},
                           "workflow_run": {"head_branch": "main", "path": ".github/workflows/nightly-ci.yml"}}).encode()
        server = SimpleNamespace(secret=b"fixture", pending=hook.threading.Event())
        for key, status in [(b"wrong", 403), (server.secret, 202)]:
            signature = hmac.digest(key, body, "sha256").hex()
            headers = (f"POST /workflow-run HTTP/1.1\r\nContent-Length: {len(body)}\r\n"
                       f"X-GitHub-Event: workflow_run\r\nX-Hub-Signature-256: sha256={signature}\r\n\r\n")
            request = Mock()
            request.makefile.return_value = BytesIO(headers.encode() + body)
            with patch.object(sync, "load_config", return_value=CONFIG):
                hook.Handler(request, ("127.0.0.1", 1), server)
            self.assertIn(f"HTTP/1.0 {status}".encode(), request.sendall.call_args.args[0])
            self.assertEqual(server.pending.is_set(), status == 202)

    def test_ci_only_reuses_one_source_and_closes_with_green_link(self):
        hub = Hub()
        hub.reply("bdh", "list", value=lambda: list(hub.beads.values()))
        config = dict(CONFIG, workflows=["nightly-ci"], workflow_webhook=True)
        with tempfile.TemporaryDirectory() as root, patch.object(sync, "command", hub), \
                patch.object(sync, "CONFIG", Path(root)), patch.object(sync, "load_config", return_value=config), \
                patch.dict(os.environ, OPS_SYNC_LOCK=root + "/lock"), patch.object(sync, "finish") as heartbeat, \
                patch.object(sys, "argv", ["sync.py", "--ci-only", "--apply"]):
            for number, result in [(1, "failure"), (1, "failure"), (2, "failure"), (3, "success")]:
                url = f"https://example.org/runs/{number}"
                run = dict(databaseId=number, headSha=str(number), url=url, attempt=1,
                           conclusion=result, updatedAt=sync.CUTOFF + "T12:00:00Z")
                hub.reply("gh", "run", "list", value=[run])
                job = dict(id=number, name="Check", conclusion=result, steps=[], html_url=url + "/job")
                hub.reply("gh", "api", f"repos/{REPO}/actions/runs/{number}/jobs?per_page=100&filter=latest",
                          value=[dict(jobs=[job])])
                self.assertEqual(sync.main(), 0)
                if not hub.beads:
                    create, = hub.matching("bdh", "create")
                    ref = create[create.index("--external-ref") + 1]
                    self.assertEqual(ref, f"github:{REPO}:nightly-ci:check")
                    hub.beads["hub-new"] = dict(id="hub-new", external_ref=ref, status="open", revision=1,
                                                description=create[create.index("-d") + 1])
            heartbeat.assert_not_called()
            self.assertEqual(len(hub.matching("bdh", "create")), 1)
            self.assertEqual(len(hub.matching("bdh", "update")), 2)
            close, = hub.matching("bdh", "close", "hub-new")
            self.assertIn(url, close[close.index("--reason") + 1])
