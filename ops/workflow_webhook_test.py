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
        return hook.delivery(event, signature, body + (b" " if tamper else b""), b"fixture", CONFIG)[0]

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
        server = SimpleNamespace(secret=b"fixture",
                                 passes={"ci": hook.threading.Event(), "pr": hook.threading.Event()})
        for key, status in [(b"wrong", 403), (server.secret, 202)]:
            signature = hmac.digest(key, body, "sha256").hex()
            headers = (f"POST /workflow-run HTTP/1.1\r\nContent-Length: {len(body)}\r\n"
                       f"X-GitHub-Event: workflow_run\r\nX-Hub-Signature-256: sha256={signature}\r\n\r\n")
            request = Mock()
            request.makefile.return_value = BytesIO(headers.encode() + body)
            with patch.object(sync, "load_config", return_value=CONFIG):
                hook.Handler(request, ("127.0.0.1", 1), server)
            self.assertIn(f"HTTP/1.0 {status}".encode(), request.sendall.call_args.args[0])
            self.assertEqual(server.passes["ci"].is_set(), status == 202)
            self.assertFalse(server.passes["pr"].is_set())

    def pr_event(self, event, payload, repo=None):
        body = json.dumps(dict(payload, repository=dict(full_name=repo or CONFIG["pr_repos"][0]))).encode()
        signature = "sha256=" + hmac.digest(b"fixture", body, "sha256").hex()
        return hook.delivery(event, signature, body, b"fixture", CONFIG)

    def test_pr_events_in_watched_repos_wake_the_landing_pass(self):
        # hub-39zd9.1: a green PR waited up to ten minutes for the timer.
        wakes = [("pull_request", dict(action="synchronize")),
                 ("pull_request", dict(action="opened")),
                 ("pull_request_review", dict(action="submitted")),
                 ("issue_comment", dict(action="created", issue=dict(pull_request=dict(url="x")))),
                 ("check_suite", dict(action="completed")),
                 ("push", dict(ref="refs/heads/main"))]
        for event, payload in wakes:
            self.assertEqual(self.pr_event(event, payload), (202, "pr"), event)
        ignored = [("pull_request", dict(action="labeled")),
                   ("issue_comment", dict(action="created", issue=dict())),
                   ("check_suite", dict(action="requested")),
                   ("push", dict(ref="refs/heads/feature")),
                   ("star", dict(action="created"))]
        for event, payload in ignored:
            self.assertEqual(self.pr_event(event, payload), (204, None), event)
        self.assertEqual(self.pr_event("pull_request", dict(action="opened"), repo="someone/else"), (204, None))
        self.assertEqual(self.pr_event("pull_request", dict(action="opened"),
                                       repo=CONFIG["pr_repos"][0].upper()), (202, "pr"))
        self.assertEqual(self.pr_event("pull_request", dict(nothing=True)), (204, None))
        self.assertEqual(hook.delivery("check_suite", "sha256=00", b"{}", b"fixture", CONFIG), (403, None))

    def test_pr_only_runs_just_the_landing_path_without_the_heartbeat(self):
        with tempfile.TemporaryDirectory() as root, patch.object(sync, "CONFIG", Path(root)), \
                patch.object(sync, "load_config", return_value=CONFIG), \
                patch.dict(os.environ, OPS_SYNC_LOCK=root + "/lock"), \
                patch.object(sync, "command") as command, patch.object(sync, "finish") as heartbeat, \
                patch.object(sync, "review_status") as review, patch.object(sync, "auto_merge") as merge, \
                patch.object(sys, "argv", ["sync.py", "--pr-only", "--apply"]):
            self.assertEqual(sync.main(), False)
            command.assert_not_called()  # no Beads listing, no other sources
            heartbeat.assert_not_called()
            self.assertEqual([c.args for c in review.call_args_list],
                             [(repo, True) for repo in CONFIG.get("reviewed_repos", [])])
            self.assertEqual([c.args for c in merge.call_args_list], [(repo, True) for repo in CONFIG["pr_repos"]])
            merge.side_effect = RuntimeError("boom")
            self.assertEqual(sync.main(), True)

    def test_timer_waits_behind_a_webhook_pass_but_not_forever(self):
        # hub-j6gzc: back-to-back --pr-only passes starved the non-blocking timer run.
        import fcntl
        import threading
        with tempfile.TemporaryDirectory() as root, open(root + "/lock", "a") as holder, \
                open(root + "/lock", "a") as waiter:
            fcntl.flock(holder, fcntl.LOCK_EX)
            self.assertFalse(sync.take_lock(waiter, 1))
            threading.Timer(0.5, fcntl.flock, (holder, fcntl.LOCK_UN)).start()
            self.assertTrue(sync.take_lock(waiter, 5))

    def test_timer_run_skips_with_a_reason_when_the_lock_stays_held(self):
        import fcntl
        with tempfile.TemporaryDirectory() as root, open(root + "/lock", "a") as holder, \
                patch.object(sync, "CONFIG", Path(root)), patch.object(sync, "load_config", return_value=CONFIG), \
                patch.dict(os.environ, OPS_SYNC_LOCK=root + "/lock"), patch.object(sync, "TIMER_LOCK_WAIT", 1), \
                patch.object(sync, "command") as command, patch.object(sys, "argv", ["sync.py", "--apply"]):
            fcntl.flock(holder, fcntl.LOCK_EX)
            self.assertEqual(sync.main(), 1)
            command.assert_not_called()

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
                job = dict(id=number, name="Check", conclusion=result, steps=[dict(name="Test", conclusion=result)], html_url=url + "/job")
                hub.reply("gh", "api", f"repos/{REPO}/actions/runs/{number}/jobs?per_page=100&filter=latest",
                          value=[dict(jobs=[job])])
                hub.reply("gh", "api", f"repos/{REPO}/actions/jobs/{number}/logs", value="")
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
