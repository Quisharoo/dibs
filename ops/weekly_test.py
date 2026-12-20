from pathlib import Path
import json
import tempfile
import unittest
from unittest.mock import patch

import weekly

START = weekly.timestamp("2026-12-07T00:00:00Z")


def pr(number, author="Bot"):
    return dict(number=number, mergedAt=START.isoformat(), mergeCommit=dict(oid="a"*39 + str(number)),
                mergedBy={"__typename": "User"}, autoMergeRequest=None if number == 1 else {"enabledAt": START.isoformat()},
                reviews=dict(nodes=[dict(submittedAt=START.isoformat(),
                                         author={"__typename": author} if author else None)]))


class Evidence(unittest.TestCase):
    def test_follow_up_is_scoped_deduplicated_and_bounded(self):
        prs = [pr(1), pr(2), pr(3, "User"), pr(4, None)]
        prs[1]["reviews"]["nodes"] = [dict(submittedAt="2026-12-08T00:00:00Z",
                                            author={"__typename": "User"})]
        commit = dict(committer=dict(date="2026-12-09T01:00:00Z"),
                      message="Revert fix (#1)\nThis reverts commit " + "a"*39 + "1.")
        bugs = [dict(created_at="2026-12-14T00:00:00Z", description=text)
                for text in ["https://github.com/o/r/pull/1", "o/r#1", "o/r#20", "other/r#2", "o/r#3"]]
        bugs.extend(dict(created_at=at, title="o/r#2") for at in
                    ["2026-12-14T00:00:01Z", "2026-12-06T23:59:59Z"])
        self.assertEqual(weekly.outcomes("o/r", prs, [commit], bugs),
                         dict(merged=4, direct_user_merges=1, no_human_review=2,
                              unknown_review=1, reverted=1, linked_bug=1, either=1))

    def test_close_actors_are_classified(self):
        def event(key, kind, seconds, actor="host/codex/session"):
            return dict(issue_id=key, event_type=kind, actor=actor, label="",
                        created_at=f"2026-12-07T00:00:{seconds:02}Z")
        events = [event(1, "claimed", 1), event(2, "closed", 10),
                  event(1, "closed", 11, "host/shell/s"), event(3, "closed", 12, "legacy")]
        self.assertEqual(weekly.closes(events, START),
                         dict(shell_closes=1, unclassified_closes=1))

    def test_flow_files_a_task_only_for_a_real_slowdown(self):
        now = weekly.timestamp("2026-12-20T00:00:00Z")
        def row(n, label, closed_days_ago, wait_h, total_h, kind="task"):
            closed = now - weekly.timedelta(days=closed_days_ago)
            created = closed - weekly.timedelta(hours=total_h)
            return dict(id=f"{label}-{n}-{closed_days_ago}", issue_type=kind, label=label,
                        created_at=created.isoformat(), closed_at=closed.isoformat(),
                        started_at=(created + weekly.timedelta(hours=wait_h)).isoformat() if wait_h is not None else None)
        rows = []
        for n in range(10):
            rows += [row(n, "dispatch", 1, 3, 4), row(n, "dispatch", 10, 0.5, 1)]   # wait 6x, +2.5h
            rows += [row(n, "ci", 1, 0.2, 0.4), row(n, "ci", 10, 0.05, 0.1)]       # 4x, but under 1h
            rows += [row(n, "repo:x", 1, 9, 9), row(n, "repo:x", 10, 0.1, 0.1)]    # where, not what
        rows += [row(n, "app", 1, 9, 9) for n in range(9)] + [row(n, "app", 10, 0.1, 0.1) for n in range(10)]
        rows.append(row(0, "dispatch", 40, 0.1, 0.1))                             # outside the baseline
        stats = weekly.flow(rows, now)
        self.assertEqual(stats["dispatch"]["week"], dict(done=10, wait=3, work=1, total=4))
        self.assertEqual(stats["dispatch"]["before"]["done"], 10)
        self.assertNotIn("repo:x", stats)
        hits = weekly.slowdowns(stats)
        self.assertEqual([(h["label"], h["metric"]) for h in hits],
                         [("dispatch", "wait"), ("dispatch", "total")])
        self.assertEqual(weekly.bottleneck(stats)[0], "dispatch", "waits 3h for 1h of work")
        with patch.object(weekly, "select", side_effect=[rows, [], [{"id": "hub-x"}], []]), \
                patch.object(weekly, "command") as command:
            weekly.file_slowdowns(now)
        self.assertEqual(command.call_count, 2, "an open task for the same slowdown is not repeated")
        self.assertIn("flow:bottleneck:dispatch", command.call_args.args)
        with patch.object(weekly, "select", side_effect=[rows, [], [], [{"id": "hub-y"}]]), \
                patch.object(weekly, "command") as again:
            weekly.file_slowdowns(now)
        self.assertEqual(again.call_count, 2, "one bottleneck task open at a time")
        args = command.call_args_list[0].args
        self.assertIn("flow:dispatch:wait", args)
        self.assertIn("ops,dispatch,repo:beads-hub", args)
        self.assertEqual(args[2], "Flow: dispatch wait rose to 3.0h from 0.5h")

    @patch.object(weekly, "file_attention")
    def test_flow_mode(self, attention_check):
        with tempfile.TemporaryDirectory() as folder, patch.object(weekly, "STATE", Path(folder)), \
                patch.object(weekly, "load_config", return_value={}) as config, \
                patch.object(weekly, "record") as record, patch.object(weekly, "file_slowdowns") as dispatch, \
                patch.object(weekly, "select", return_value=[dict(id="a", issue_type="task", label="small",
                    created_at="2026-12-06T00:00:00Z", started_at=None, closed_at="2026-12-06T04:00:00Z")]):
            weekly.run(START)
            dispatch.assert_called_once_with(START)
            config.return_value = {"flow_mode": "measure"}
            weekly.run(START)
            report = json.loads((Path(folder) / "flow.json").read_text())
            self.assertEqual(report["labels"]["small"]["week"], dict(done=1, total=4, wait=None, work=None))
            self.assertEqual(record.call_count, 2)
            self.assertEqual(attention_check.call_count, 2)
            config.return_value = {"flow_mode": "typo"}
            with self.assertRaises(ValueError):
                weekly.run(START)
            dispatch.assert_called_once()

    def test_only_mature_weeks_once_and_catch_up_after_failure(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(weekly, "collect") as collect:
            path = Path(tmp) / "weeks"
            collect.side_effect = [{}, RuntimeError(), {}, {}]
            weekly.record(path, START)
            weekly.record(path, START)
            later = START + 2 * weekly.WEEK
            with self.assertRaises(RuntimeError):
                weekly.record(path, later)
            weekly.record(path, later)
            self.assertEqual(path.read_text().splitlines(), [
                '{"week": "2026-11-23"}', '{"week": "2026-11-30"}', '{"week": "2026-12-07"}'])

    def test_attention_flags_a_rise_once(self):
        now = weekly.timestamp("2026-12-21T00:00:00Z")
        day = lambda n: (now - weekly.timedelta(days=n)).strftime("%Y-%m-%d")
        rows = [dict(day=day(n), machine="pro", active_hours=10, prompts=200) for n in range(1, 8)]
        rows += [dict(day=day(n), machine="air", active_hours=4, prompts=20) for n in range(1, 8)]
        rows += [dict(day=day(n), machine="pro", active_hours=6, prompts=80) for n in range(8, 36)]
        rows.append(dict(day=day(1), machine="pro", active_hours=12, prompts=250))  # resent day wins
        stats = weekly.attention(rows, [dict(day=day(1), n=7)], now)
        self.assertEqual(stats["week"]["days"], 7)
        self.assertAlmostEqual(stats["week"]["hours"], (12 + 6 * 10) / 7, msg="busiest machine, not the sum")
        self.assertAlmostEqual(stats["week"]["hub"], 1)
        self.assertEqual(stats["before"]["hours"], 6)
        with tempfile.TemporaryDirectory() as tmp, patch.object(weekly, "STATE", Path(tmp)):
            (Path(tmp) / "attention.jsonl").write_text("".join(weekly.json.dumps(r) + "\n" for r in rows))
            with patch.object(weekly, "select", side_effect=[[dict(day=day(1), n=7)], []]), \
                    patch.object(weekly, "command") as command:
                weekly.file_attention(now)
            self.assertEqual(command.call_args.args[2], "Owner attention rose to 10.3h a day from 6.0h")
            self.assertIn("attention:owner", command.call_args.args)
            with patch.object(weekly, "select", side_effect=[[], [{"id": "hub-z"}]]), \
                    patch.object(weekly, "command") as again:
                weekly.file_attention(now)
            again.assert_not_called()
            quiet = [r for r in rows if r["day"] > day(8)]
            (Path(tmp) / "attention.jsonl").write_text("".join(weekly.json.dumps(r) + "\n" for r in quiet))
            with patch.object(weekly, "select", side_effect=[[]]), patch.object(weekly, "command") as none:
                weekly.file_attention(now)
            none.assert_not_called()  # no baseline yet: no alarm

    def test_collect_records_merge_evidence(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(weekly, "CONFIG", Path(tmp) / "ops.json"):
            weekly.CONFIG.write_text('{"pr_repos":["o/r"]}')
            with patch.object(weekly, "hub", return_value=([], [])), patch.object(
                    weekly, "github", return_value=([pr(1)], [])):
                row = weekly.collect(START)
            self.assertNotIn("median_dispatch_seconds", row, "queue wait is flow()'s")
            self.assertEqual(row["repos"]["o/r"]["merged"], 1)

    def test_incomplete_search_fails_closed(self):
        with patch.object(weekly, "command", return_value=[
                {"data": {"search": {"nodes": [], "issueCount": 1}}}]):
            with self.assertRaises(ValueError):
                weekly.github("o/r", START)
