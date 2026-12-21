import json
import subprocess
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

    def test_agent_check_routes_to_an_agent_label_without_owner_gate(self):
        with patch.object(d, "call") as call:
            d.finish(task(), "org/app", ".", "abc", dict(action="blocked", needs="agent", summary="Fresh agent"))
            call.assert_called_once()
            self.assertIn("needs:agent", call.call_args.args)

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
        with patch.object(d, "LOG"), patch.object(d, "board", return_value=[held]), patch.object(d, "call") as call, \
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
            d.finish(row, "org/app", ".", "abc", dict(action="verified", summary="Local tests pass"))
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

    def test_publication_failure_records_step_and_keeps_work(self):
        report = dict(action="publish", summary="Evidence")
        with patch.object(d, "publish", side_effect=subprocess.CalledProcessError(1, ["git", "commit", "secret"])), \
                patch.object(d, "recover") as recovery:
            d.finish(task(), "org/app", "/tmp/work", "abc", report)
            reason = recovery.call_args.args[1]
            self.assertIn("git commit exited 1", reason)
            self.assertNotIn("secret", reason)
            self.assertEqual(report["action"], "blocked")

    def test_external_source_publication_reaches_owner_inbox(self):
        for labels, gated in ((["app", "sentry", "dispatch"], True), (["ci", "github-actions", "dispatch"], False)):
            with self.subTest(labels=labels), patch.object(d, "publish", return_value="42"), \
                    patch.object(d, "call", return_value="") as call:
                d.finish(dict(task(), labels=labels), "org/app", "/tmp/work", "abc",
                         dict(action="publish", summary="Fixed"))
                gates = [c.args for c in call.call_args_list if c.args[:2] == ("bdh", "gate")]
                self.assertEqual(len(gates), int(gated))
                if gated:
                    self.assertIn("hub-43", gates[0])
                    gate = json.loads(gates[0][-1])
                    self.assertEqual(gate["kind"], "task")
                    self.assertIn("https://github.com/org/app/pull/42", gate["details"])

    def test_a_failed_inbox_gate_is_recorded_with_the_wait(self):
        # beads-hub#132 review: the warning reached only an unread report field.
        def call(*args, **kwargs):
            if args[:2] == ("bdh", "gate"):
                raise subprocess.CalledProcessError(1, list(args))
            return ""
        with patch.object(d, "publish", return_value="42"), patch.object(d, "call", side_effect=call) as cmd:
            d.finish(dict(task(), labels=["app", "sentry", "dispatch"]), "org/app", "/tmp/work", "abc",
                     dict(action="publish", summary="Fixed"))
        notes = [c.args[c.args.index("--append-notes") + 1] for c in cmd.call_args_list if "--append-notes" in c.args]
        self.assertTrue(any("Inbox gate for draft #42 failed" in n for n in notes), notes)

    def test_monitor_must_not_close_held_or_blocked_work(self):
        ref = "vps-health:host"
        for row in (dict(task(), assignee="other"), dict(task(), status="blocked"), task(recovery="manual")):
            with patch.object(sync, "command", return_value=[row]) as cmd:
                sync.reconcile(sync.observation(ref, "t", "recovered", "", "green", ""), {ref: row}, True)
                cmd.assert_called_once()
