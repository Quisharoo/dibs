from datetime import datetime, timedelta, timezone
import unittest
from unittest.mock import patch

import digest

END = datetime(2026, 12, 20, 19, tzinfo=timezone.utc)
START = END - timedelta(days=1)
CONFIG = dict(pr_repos=["owner/app"], auto_merge_author="owner")


def pr(number, merged=None, **changes):
    row = dict(number=number, headRefName="dispatch/task", isCrossRepository=False,
               mergedAt=merged and merged.isoformat(), commits=[{}], isDraft=False,
               mergeable="MERGEABLE", reviewDecision="", updatedAt=START.isoformat(),
               statusCheckRollup=[])
    return {**row, **changes}


def row(ident, hours, **changes):
    at = (END - timedelta(hours=hours)).isoformat()
    return {**dict(id=ident, status="open", labels=["ops"], created_at=at), **changes}


class Stale(unittest.TestCase):
    def test_lists_old_unowned_ops_beads_and_gates(self):
        gates = [row("g1", 50, issue_type="gate", await_type="human"),
                 row("g2", 5, issue_type="gate", await_type="human")]
        beads = [row("b1", 30), row("b2", 80), row("fresh", 23), row("owned", 90, assignee="a"),
                 row("other", 90, labels=["app"]), row("closed", 90, status="closed"),
                 row("retry", 90, metadata=dict(pr="1")),
                 row("gated", 90, dependencies=[dict(depends_on_id="g1")])]
        self.assertEqual(digest.stale_line(beads, gates, END),
                         "Stale >24h: ops beads unowned 2  b2 3d, b1 1d · human gates unanswered 1  g1 2d")

    def test_cap_and_count(self):
        beads = [row(f"b{i}", 25 + i) for i in range(7)]
        line = digest.stale_line(beads, [], END)
        self.assertTrue(line.startswith("Stale >24h: ops beads unowned 7  b6 1d, b5 1d, b4"))
        self.assertTrue(line.endswith("…"))
        self.assertEqual(line.count(" 1d"), 5)

    def test_omitted_when_nothing_stale(self):
        self.assertEqual(digest.stale_line([row("b", 3)], [row("g", 3, await_type="human")], END), "")

    @patch("digest.stale_check", return_value="")
    @patch("digest.command", return_value=[])
    def test_summary_has_no_stale_line_when_quiet(self, command, check):
        self.assertNotIn("Stale", digest.summary(CONFIG, START, END))

    @patch("digest.command", side_effect=RuntimeError("down"))
    def test_hub_failure_is_reported(self, command):
        self.assertIn("check failed", digest.stale_check(END))


class Digest(unittest.TestCase):
    @patch("digest.stale_check", return_value="")
    @patch("digest.required_checks", return_value={"build"})
    @patch("digest.command")
    def test_scoped_counts_and_cutoffs(self, command, checks, _stale):
        command.side_effect = [
            [pr(1, statusCheckRollup=[dict(name="build", conclusion="FAILURE")]),
             pr(2, mergeable="CONFLICTING", updatedAt=END.isoformat()),
             pr(3, headRefName="other"), pr(4, isCrossRepository=True)],
            [pr(5, START, commits=[{}, {}]), pr(6, END), pr(7, START - timedelta(seconds=1))]]
        text = digest.summary(CONFIG, START, END)
        self.assertEqual(text.splitlines()[1:], [
            "Merged (1)  app#5", "Still open (2)  app#1, app#2",
            "Stuck (1)  app#1", "Needed rework (1)  app#5"])
        checks.assert_called_once_with("owner/app")
        for call in command.call_args_list:
            self.assertEqual(call.args[call.args.index("--author") + 1], "owner")

    @patch("digest.stale_check", return_value="")
    @patch("digest.command")
    def test_quiet_and_busy_days(self, command, _stale):
        command.return_value = []
        self.assertEqual(digest.summary(CONFIG, START, END).count("(0)"), 4)
        command.side_effect = [[], [pr(i, START) for i in range(900)]]
        text = digest.summary(CONFIG, START, END)
        self.assertIn("Merged (900)", text)
        self.assertLess(len(text), 4096)
