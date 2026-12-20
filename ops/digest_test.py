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


class Digest(unittest.TestCase):
    @patch("digest.required_checks", return_value={"build"})
    @patch("digest.command")
    def test_scoped_counts_and_cutoffs(self, command, checks):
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

    @patch("digest.command")
    def test_quiet_and_busy_days(self, command):
        command.return_value = []
        self.assertEqual(digest.summary(CONFIG, START, END).count("(0)"), 4)
        command.side_effect = [[], [pr(i, START) for i in range(900)]]
        text = digest.summary(CONFIG, START, END)
        self.assertIn("Merged (900)", text)
        self.assertLess(len(text), 4096)
