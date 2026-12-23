import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import dispatch as d
import sync
from dispatch_test import task


class Routing(unittest.TestCase):
    def test_checkout_never_takes_specialist_work(self):
        for label in ("needs:host", "needs:media", "needs:metrics", "needs:future", "vps-health"):
            self.assertFalse(d.eligible(dict(task(), labels=["dispatch", label])))
        for ref in ("vps-health:hel", "beads-hub:deploy-lag:abc"):
            self.assertFalse(d.eligible(dict(task(), external_ref=ref)))
        self.assertTrue(d.eligible(dict(task(), labels=["dispatch", "needs:repo"])))

    def test_only_a_host_worker_with_its_own_account_takes_host_work(self):
        host = dict(task(), labels=["dispatch", "needs:host"])
        account = dict(name="_dibsworker", home="/h", work_root="/w")
        for worker, user, expected in ((["codex"], account, True), (["codex"], None, False), (None, account, False)):
            with self.subTest(worker=worker, user=user), patch.object(d, "HOST_WORKER", worker), \
                    patch.object(d, "WORKER_USER", user):
                self.assertEqual(d.eligible(host), expected)
        with patch.object(d, "HOST_WORKER", ["codex"]), patch.object(d, "WORKER_USER", account):
            for name, held in dict(
                    gave_up=dict(host, labels=host["labels"] + ["github-actions"], external_ref="github:o/r:ci:job"),
                    merged=dict(host, metadata={d.LIVE_CHECK: "true"}),
                    media=dict(host, labels=host["labels"] + ["needs:media"]),
                    health=dict(host, external_ref="vps-health:hel")).items():
                with self.subTest(name):
                    self.assertFalse(d.eligible(held))

    def test_settled_source_skips_checkout_attempt_and_model(self):
        row = dict(task(), labels=["github-pr", "dispatch", "repo:app"], external_ref="github:org/app:pr:7")
        held = dict(row, status="in_progress", assignee="worker")
        with patch.object(d, "board", return_value=[held]), patch.object(d, "checkout") as checkout, \
                patch.object(d, "call", return_value=json.dumps({"state": "MERGED"})) as call:
            d.dispatch(row, "org/app")
            checkout.assert_not_called()
            self.assertEqual([x.args[:2] for x in call.call_args_list], [("gh", "pr"), ("bdh", "unclaim")])

    def test_failed_preflight_cannot_loop_forever(self):
        held = dict(task(dispatch_attempts=1), status="in_progress", assignee="worker")
        with tempfile.TemporaryDirectory() as temp, patch.object(d, "LOG", Path(temp)), \
                patch.object(d, "board", return_value=[held]), patch.object(d, "call") as call, \
                patch.object(d, "repair_target", side_effect=ValueError("not safe")), \
                self.assertRaises(ValueError):
            d.dispatch(task(), "org/app")
        self.assertIn("dispatch_attempts=2", call.call_args_list[0].args)
        self.assertIn("dispatch_cycles=2", call.call_args_list[0].args)
        self.assertEqual(call.call_args.args[1], "unclaim")

    def test_worker_report_needs_independent_observation(self):
        ref = "github:org/app:nightly:job"
        row = dict(task(), labels=["github-actions"], external_ref=ref)
        with patch.object(d, "call", return_value="") as call:
            d.finish(row, "org/app", ".", "abc", dict(result="done", summary="Local tests pass"))
            self.assertIn("awaiting_source=true", call.call_args.args)
            self.assertIn("blocked", call.call_args.args)
        row.update(status="blocked", labels=["github-actions", "parked"], metadata={"awaiting_source": True})
        self.assertFalse(d.eligible(row))
        for state, expected in (("failed", "update"), ("recovered", "close")):
            with patch.object(sync, "command", return_value=[row]) as cmd:
                sync.reconcile(sync.observation(ref, "title", state, "link", "fact", "pass"), {ref: row}, True)
                self.assertEqual(cmd.call_args.args[:2], ("bdh", expected))
                self.assertIn("--if-revision", cmd.call_args.args)
                if state == "failed":
                    self.assertIn("awaiting_source", cmd.call_args.args)
                    self.assertIn("open", cmd.call_args.args)
                    self.assertNotIn("dispatch_attempts=0", cmd.call_args.args)

    def test_failure_note_names_the_git_step_without_its_arguments(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(d, "LOG", Path(tmp)):
            note = d.failure_note("hub-1", 1, subprocess.CalledProcessError(1, ["git", "commit", "secret"]))
        self.assertIn("(git commit exit 1)", note)
        self.assertNotIn("secret", note)

    def test_monitor_must_not_close_held_or_blocked_work(self):
        ref = "vps-health:host"
        for row in (dict(task(), assignee="other"), dict(task(), status="blocked"), task(pr="7")):
            with patch.object(sync, "command", return_value=[row]) as cmd:
                sync.reconcile(sync.observation(ref, "t", "recovered", "", "green", ""), {ref: row}, True)
                cmd.assert_called_once()
