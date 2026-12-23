from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from fake_commands import Hub

import weekly

START = weekly.timestamp("2026-12-07T00:00:00Z")


def pr(number):
    return dict(number=number, mergedAt=START.isoformat(), mergeCommit=dict(oid="a"*39 + str(number)),
                mergedBy={"__typename": "User"}, autoMergeRequest=None if number == 1 else {"enabledAt": START.isoformat()})


def run(at, conclusion, event="schedule", branch="main", title="CI"):
    return dict(createdAt=at, conclusion=conclusion, event=event, headBranch=branch,
                displayTitle=title, databaseId=1 if conclusion == "failure" else 2, url="u", jobs=[dict(name="validation", conclusion=conclusion)])


class Evidence(unittest.TestCase):
    def test_follow_up_is_scoped_deduplicated_and_bounded(self):
        prs = [pr(1), pr(2), pr(3), pr(4)]
        commit = dict(committer=dict(date="2026-12-09T01:00:00Z"),
                      message="Revert fix (#1)\nThis reverts commit " + "a"*39 + "1.")
        bugs = [dict(created_at="2026-12-14T00:00:00Z", description=text)
                for text in ["https://github.com/o/r/pull/1", "o/r#1", "o/r#20", "other/r#2", "o/r#3"]]
        bugs.extend(dict(created_at=at, title="o/r#2") for at in
                    ["2026-12-14T00:00:01Z", "2026-12-06T23:59:59Z"])
        self.assertEqual(weekly.outcomes("o/r", prs, [commit], bugs),
                         dict(merged=4, reverted=1, linked_bug=2, either=2))

    def test_episodes_ignore_pull_requests_and_other_branches(self):
        runs = [run("2026-12-07T03:00:00Z", "failure"), run("2026-12-08T03:00:00Z", "failure"),
                run("2026-12-08T09:00:00Z", "success", event="pull_request"),
                run("2026-12-08T10:00:00Z", "success", event="workflow_dispatch", branch="fix"),
                run("2026-12-09T03:00:00Z", "failure"), run("2026-12-10T03:00:00Z", "success")]
        self.assertEqual([(e["start"].day, e["end"].day, e["runs"]) for e in weekly.episodes(runs)], [(7, 10, 3)])

    def test_skipped_job_keeps_alarm_open_until_it_passes(self):
        name = "validate / ios-batched-validation"
        red = run("2026-12-20T03:00:00Z", "failure")
        red["jobs"] = [dict(name=name, conclusion="failure")]
        skipped = run("2026-12-21T03:00:00Z", "success")
        skipped["jobs"].append(dict(name=name, conclusion="skipped"))
        passed = run("2026-12-23T03:00:00Z", "success")
        passed["jobs"].append(dict(name=name, conclusion="success"))
        eps = weekly.episodes([red, skipped])
        self.assertIsNone(eps[0]["end"])
        self.assertEqual(weekly.red_now(eps, weekly.timestamp("2026-12-22T03:00:00Z"))["hours"], 48)
        self.assertEqual(weekly.episodes([red, skipped, passed]),
                         [dict(start=weekly.timestamp(red["createdAt"]), runs=1,
                               end=weekly.timestamp(passed["createdAt"]))])

    def test_removed_job_needs_a_week_absent_and_a_green_run(self):
        red = run("2026-12-07T03:00:00Z", "failure")
        early = run("2026-12-08T03:00:00Z", "success")
        later = run("2026-12-14T03:00:00Z", "success")
        for green in (early, later):
            green["jobs"][0]["name"] = "replacement"
        self.assertIsNone(weekly.episodes([red, early])[0]["end"])
        self.assertEqual(weekly.episodes([red, early, later])[0]["end"], weekly.timestamp(later["createdAt"]))

    def test_latest_main_dispatch_determines_red_status(self):
        now = weekly.timestamp("2026-12-11T03:00:00Z")
        for scheduled, dispatched, expected in [
            ("failure", "success", None),
            ("success", "failure", dict(since="2026-12-08T03:00:00+00:00", runs=1, hours=72.0)),
        ]:
            with self.subTest(dispatched=dispatched):
                runs = [run("2026-12-08T03:00:00Z", dispatched, event="workflow_dispatch"),
                        run("2026-12-07T03:00:00Z", scheduled)]
                self.assertEqual(weekly.red_now(weekly.episodes(runs), now), expected)

    def test_budget_hold_is_neither_red_nor_green(self):
        mode = dict(titles=["Eval"], held_suffix="(held)", file="eval.yml")
        runs = [run("2026-12-07T03:00:00Z", "failure", event="workflow_dispatch", title="Eval"),
                run("2026-12-08T03:00:00Z", "success", event="workflow_dispatch", title="Eval (held)"),
                run("2026-12-09T03:00:00Z", "failure", event="workflow_dispatch", title="Eval"),
                run("2026-12-09T04:00:00Z", "failure", event="workflow_dispatch", title="Other")]
        self.assertEqual([(e["start"].day, e["end"], e["runs"]) for e in weekly.episodes(runs, mode)], [(7, None, 2)])

    def test_still_red_reports_streak(self):
        eps = weekly.episodes([run("2026-12-18T03:00:00Z", "failure"), run("2026-12-19T03:00:00Z", "timed_out")])
        self.assertEqual(weekly.red_now(eps, weekly.timestamp("2026-12-21T03:00:00Z")),
                         dict(since="2026-12-18T03:00:00+00:00", runs=2, hours=72.0))
        self.assertIsNone(weekly.red_now(weekly.episodes([run("2026-12-18T03:00:00Z", "success")]), START))

    def signal_week(self, unwatched=()):
        config = dict(workflow_repo="o/app", workflows=["ci", "train", "coach"],
                      workflow_modes=dict(coach=dict(titles=["coach"], file="coach.yml")), pr_repos=[])
        hub = Hub()
        for run_id, status in enumerate(("failure", "success"), 1):
            hub.reply("gh", "api",
                      f"repos/o/app/actions/runs/{run_id}/jobs?per_page=100&filter=latest",
                      value=[dict(jobs=[dict(name="validation", conclusion=status)])])
        hub.reply("gh", "run", "list", "-R", "o/app", "-w", "ci.yml", value=[        # 3-run streak, bead late
            run("2026-12-07T03:00:00Z", "failure"), run("2026-12-08T03:00:00Z", "failure"),
            run("2026-12-09T03:00:00Z", "failure"), run("2026-12-10T03:00:00Z", "success"),
            run("2026-12-12T03:00:00Z", "failure"), run("2026-12-13T03:00:00Z", "success")])
        hub.reply("gh", "run", "list", "-R", "o/app", "-w", "train.yml", value=[
            run("2026-12-07T03:00:00Z", "success")])
        hub.reply("gh", "run", "list", "-R", "o/app", "-w", "coach.yml", value=[
            run("2026-12-07T03:00:00Z", "failure", event="workflow_dispatch", title="Coach")])
        hub.reply("gh", "workflow", "list", value=[
            dict(name="CI", path=".github/workflows/ci.yml", state="active"),
            dict(name="App Store train", path=".github/workflows/release.yml", state="active"),
            dict(name="Old", path=".github/workflows/old.yml", state="disabled_manually")])
        ref = "github:o/app:ci:validation"
        rows = [dict(id="late", external_ref=ref, status="closed", created_at="2026-12-07T07:00:00Z",
                     closed_at="2026-12-10T05:00:00Z"),      # filed 4h late; closed, red again at 12-12
                dict(id="held", external_ref=ref, status="closed", created_at="2026-12-12T03:30:00Z",
                     closed_at="2026-12-13T05:00:00Z")]      # prompt; never recurred
        return config, hub, rows

    def test_signals_measure_red_time_coverage_and_fix_holds(self):
        config, hub, rows = self.signal_week()
        now = weekly.timestamp("2026-12-21T00:00:00Z")
        with patch.object(weekly, "command", hub), patch.object(weekly, "load_config", return_value=config), \
                patch.object(weekly, "beads", return_value=rows):
            week = weekly.signals(START, now)
        self.assertEqual(len(hub.matching("gh", "api")), 7, "five red runs and two recovery candidates")
        ci = week["workflows"]["ci"]
        self.assertEqual(ci["red_hours"], 72 + 24)
        self.assertEqual([(e["red_runs"], e["bead"]) for e in ci["episodes"]], [(3, False), (1, True)])
        self.assertEqual((ci["closed"], ci["held"]), (2, 1), "recurred 2 days after the first close")
        self.assertEqual((week["episodes"], week["detected"]), (3, 1), "coach red, never a bead")
        self.assertEqual(week["workflows"]["train"]["episodes"], [])
        self.assertEqual(week["unwatched"], ["App Store train"])

    def test_red_alarm_files_one_task_without_an_open_bead(self):
        config, hub, rows = self.signal_week()
        now = weekly.timestamp("2026-12-21T00:00:00Z")   # coach red since 12-07: 14 days
        with patch.object(weekly, "command", hub), patch.object(weekly, "load_config", return_value=config), \
                patch.object(weekly, "select", side_effect=[[]]) as select:
            weekly.file_red(now)
        self.assertEqual(hub.matching("bdh", "create")[0][2], "coach red for 333h (1 runs) with no open bead")
        self.assertIn("ops,dispatch,repo:dibs", hub.matching("bdh", "create")[0])
        self.assertIn("signal:red:o/app:coach", hub.matching("bdh", "create")[0])
        self.assertEqual(len(hub.matching("bdh", "create")), 1)
        hub.calls.clear()
        with patch.object(weekly, "command", hub), patch.object(weekly, "load_config", return_value=config), \
                patch.object(weekly, "select", return_value=[{"id": "hub-x"}]):
            weekly.file_red(now)
        self.assertEqual(hub.matching("bdh", "create"), [])
        hub.calls.clear()
        with patch.object(weekly, "command", hub), patch.object(weekly, "load_config", return_value=config), \
                patch.object(weekly, "select") as quiet:
            weekly.file_red(weekly.timestamp("2026-12-07T20:00:00Z"))    # under 48h
        quiet.assert_not_called()

    @patch.object(weekly, "file_attention")
    def test_run_records_then_checks(self, attention_check):
        with patch.object(weekly, "record") as record, patch.object(weekly, "file_red") as red, \
                patch.object(weekly.flow, "daily", side_effect=RuntimeError) as flow_run:
            with self.assertRaises(RuntimeError):  # a flow fault shows, after the rest has run
                weekly.run(START)
        record.assert_called_once()
        red.assert_called_once_with(START)
        attention_check.assert_called_once_with(START)
        flow_run.assert_called_once_with(START)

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
                    patch.object(weekly, "load_config", return_value={"hub_repository":"org/board"}), \
                    patch.object(weekly, "command") as command:
                weekly.file_attention(now)
            self.assertIn("ops,dispatch,repo:board", command.call_args.args)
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
            with patch.object(weekly, "hub", return_value=[]), patch.object(weekly, "signals", return_value={}), \
                    patch.object(weekly, "github", return_value=([pr(1)], [])):
                row = weekly.collect(START)
            self.assertNotIn("median_dispatch_seconds", row, "queue wait is flow()'s")
            self.assertEqual(row["repos"]["o/r"]["merged"], 1)

    def test_incomplete_search_fails_closed(self):
        with patch.object(weekly, "command", return_value=[
                {"data": {"search": {"nodes": [], "issueCount": 1}}}]):
            with self.assertRaises(ValueError):
                weekly.github("o/r", START)
