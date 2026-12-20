"""Behavior of the merge-only closer and its boundary with dispatch waits."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import call, patch

import sync


def task(**metadata):
    return dict(id="hub-1", status="open", revision="123", metadata=metadata)


class Retirement(unittest.TestCase):
    def setUp(self):
        config = json.loads(Path(__file__).with_name("ops.json.example").read_text())
        config.update(workflow_repo="org/app", pr_repos=["org/lib", "org/app"])
        self.enterContext(patch.dict(vars(sync)))
        sync.configure(config)
        self.command = self.enterContext(patch.object(sync, "command"))
        self.command.return_value = {"state": "MERGED"}

    def resume(self, row, apply=True):
        sync.resume_wait(row, sync.PR_REPOS, apply)

    def test_all_links_must_merge_in_the_configured_default_repo(self):
        row = task(pr="12,13")
        del row["revision"]
        self.command.side_effect = [[dict(row, revision=-456)], {"state": "MERGED"}, {"state": "MERGED"}, ""]
        self.resume(row)
        self.assertEqual(self.command.call_args_list, [
            call("bdh", "show", "hub-1", "--json"),
            call("gh", "pr", "view", "-R", "org/app", "--json", "state", "--", "12"),
            call("gh", "pr", "view", "-R", "org/app", "--json", "state", "--", "13"),
            call("bdh", "close", "--if-revision", "-456", "--reason",
                 "Linked PRs merged: 12,13 (org/app)", "--", "hub-1", parse=False),
        ])

    def test_dispatch_duration_uses_merge_time_for_close_and_verify(self):
        for key in ("pr", "verify_pr"):
            with tempfile.TemporaryDirectory() as home, patch.object(sync, "HOME", Path(home)):
                config = Path(home) / ".config/beads-hub/flow-metrics.json"
                config.parent.mkdir(parents=True)
                config.write_text("{}")
                self.command.return_value = dict(state="MERGED", mergedAt="2026-12-01T10:02:00Z")
                self.resume(task(**{key: 7}, repo="org/app", dispatch_cycles="2", claimed_via={"at": "2026-12-01T10:00:00Z"}))
                self.assertIn("mergedAt", self.command.call_args_list[-2].args[-3])
                event, = (Path(home) / ".local/state/beads-hub/flow").glob("*.json")
                self.assertEqual(json.loads(event.read_text()), dict(stage="dispatch_to_merge",
                                 dt="2026-12-01T10:02:00+00:00", dispatch_cycles=2, duration_seconds=120))

    def test_single_merge_only_closes_without_dispatch(self):
        self.resume(task(pr=7, repo="org/lib", dispatch_owner="supervisor"))
        view, close = self.command.call_args_list
        self.assertIn("org/lib", view.args)
        self.assertEqual(view.args[-2:], ("--", "7"))
        self.assertEqual(close.args, ("bdh", "close", "--if-revision", "123", "--reason",
                                      "Linked PRs merged: 7 (org/lib)", "--", "hub-1"))

    def test_dry_run_only_reads_github(self):
        row = task(pr="7,8")
        del row["revision"]
        with patch("builtins.print") as output:
            self.resume(row, apply=False)
        self.assertEqual([(c.args[0], c.args[-1]) for c in self.command.call_args_list],
                         [("gh", "7"), ("gh", "8")])
        self.assertIn("close hub-1", output.call_args.args[0])

    def test_partial_merge_neither_closes_nor_drops_links_for_repair(self):
        for state in ("OPEN", "CLOSED", "UNKNOWN"):
            with self.subTest(state=state):
                self.command.reset_mock()
                self.command.side_effect = [{"state": "MERGED"}, {"state": state}]
                self.resume(task(pr="7,8,9", dispatch_owner="supervisor"))
                self.assertEqual([c.args[-1] for c in self.command.call_args_list], ["7", "8"])

    def test_failed_lookup_never_counts_as_merged(self):
        self.command.side_effect = [{"state": "MERGED"}, RuntimeError("unavailable")]
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            self.resume(task(pr="7,8"))
        self.assertEqual([c.args[0] for c in self.command.call_args_list], ["gh", "gh"])

    def test_ineligible_or_unsafe_input_never_reaches_a_command(self):
        row = task(pr=7)
        for changes in (dict(id="--help"), dict(id="hub-1 extra"), dict(status="blocked"),
                        dict(status="in_progress"), dict(status="closed"), dict(issue_type="gate"),
                        dict(assignee="owner"), dict(revision="--help"), dict(revision="1.2")):
            self.resume(dict(row, **changes))
        for value in ("--web", "7 --web", "7,", ",7", "7,,8", "7, 8", "7,0", "7,８", "7\n", [7]):
            self.resume(task(pr=value))
        for extra in (dict(verify_pr=8), dict(dispatch_run=9), dict(recovery="hold"),
                      dict(verify_pr=""), dict(recovery=""), dict(repo="other/app"), dict(repo="")):
            self.resume(task(pr=7, **extra))
        for repo in ("--repo=evil/app", "org/app extra", "org", "org/-app"):
            sync.resume_wait(task(pr=7, repo=repo), [repo], True)
        sync.resume_wait(row, ["org/lib"], True)
        for key in ("verify_pr", "dispatch_run"):
            self.resume(task(**{key: "7,8"}, repo="org/app"))
            self.resume(task(**{key: 7}))
        self.command.assert_not_called()

    def test_refresh_rechecks_ownership_links_and_revision(self):
        row = task(pr="7,8", repo="org/app")
        snapshot = dict(row)
        del snapshot["revision"]
        for changes in (dict(id="hub-2"), dict(status="blocked"), dict(status="closed"),
                        dict(assignee="owner"), dict(issue_type="gate"), dict(revision=None),
                        dict(revision="bad"), dict(metadata=dict(pr="7,9", repo="org/app")),
                        dict(metadata=dict(pr="7,8", repo="org/lib")),
                        *(dict(metadata=dict(row["metadata"], **{key: "9"}))
                          for key in ("recovery", "verify_pr", "dispatch_run"))):
            with self.subTest(changes=changes):
                self.command.reset_mock()
                self.command.return_value = [dict(row, **changes)]
                self.resume(snapshot)
                self.command.assert_called_once_with("bdh", "show", "hub-1", "--json")

    def test_claim_during_lookup_rejects_close_without_retry(self):
        row = task(pr=7)
        self.command.side_effect = [[dict(row, revision="456")], {"state": "MERGED"},
                                    RuntimeError("revision changed")]
        del row["revision"]
        with self.assertRaisesRegex(RuntimeError, "revision changed"):
            self.resume(row)
        self.assertEqual(self.command.call_count, 3)
        self.assertEqual(self.command.call_args.args[:4], ("bdh", "close", "--if-revision", "456"))

    def test_verified_merge_wakes_dispatch_and_resets_attempts_only_once(self):
        for previous in (None, "7"):
            self.command.reset_mock()
            self.resume(task(verify_pr=7, repo="org/lib", last_merge=previous))
            _, update = self.command.call_args_list
            self.assertEqual(update.args[:7], ("bdh", "update", "hub-1", "--if-revision", "123",
                                               "--unset-metadata", "verify_pr"))
            self.assertIn("dispatch", update.args)
            self.assertEqual("dispatch_attempts=0" in update.args, previous is None)
            self.assertEqual("last_merge=7" in update.args, previous is None)

    @patch.object(sync, "required_checks", return_value={"validation"})
    def test_healthy_or_unsupervised_open_pr_stays_linked(self, required):
        for owner, mergeability in (("supervisor", "MERGEABLE"), (None, "CONFLICTING")):
            self.command.reset_mock()
            self.command.return_value = dict(
                state="OPEN", isDraft=False, updatedAt="2020-01-01T00:00:00Z",
                mergeable=mergeability, reviewDecision="", statusCheckRollup=[])
            self.resume(task(pr=7, dispatch_owner=owner))
            self.command.assert_called_once()
            self.assertEqual(self.command.call_args.args[:3], ("gh", "pr", "view"))
        required.assert_called_once_with("org/app")

    @patch.object(sync, "required_checks", return_value={"validation"})
    def test_single_pr_repair_survives_for_both_wait_types(self, required):
        for key in ("pr", "verify_pr"):
            for state in ("OPEN", "CLOSED"):
                with self.subTest(key=key, state=state):
                    self.command.reset_mock()
                    self.command.return_value = dict(
                        state=state, isDraft=False, updatedAt="2020-01-01T00:00:00Z",
                        mergeable="MERGEABLE", reviewDecision="",
                        statusCheckRollup=[dict(name="validation", conclusion="FAILURE")])
                    self.resume(task(repo="org/app", dispatch_owner="supervisor", **{key: 7}))
                    _, update = self.command.call_args_list
                    self.assertEqual(update.args[:7], ("bdh", "update", "hub-1", "--if-revision",
                                                       "123", "--unset-metadata", key))
                    self.assertEqual("repair_pr=7" in update.args, state == "OPEN")
                    self.assertIn("dispatch", update.args)
                    self.assertNotIn("dispatch_attempts=0", update.args)
