from pathlib import Path
import json
import tempfile
import unittest
from unittest.mock import patch

import flow

NOW = flow.timestamp("2026-12-20T00:00:00Z")


def event(kind, at, value="", bead="hub-a"):
    return dict(issue_id=bead, event_type=kind, created_at=f"2026-12-{at}:00Z", new_value=value)


def issue(status, at="10T00:00", bead="hub-a", kind="task", priority=2):
    return dict(id=bead, issue_type=kind, priority=priority, status=status, created_at=f"2026-12-{at}:00Z")


def build(status, events, known=None):
    known = {("hub-a", f"2026-12-{at}:00Z"): s for at, s in (known or {}).items()}
    return flow.record(issue(status), events, ["ops"], known, NOW)


class Record(unittest.TestCase):
    def test_each_stage_is_timed_and_the_stages_add_up(self):
        row = build("closed", [
            event("created", "10T00:00"), event("claimed", "10T02:00"), event("status_changed", "10T05:00"),
            event("status_changed", "10T09:00"), event("status_changed", "10T10:00"),
            event("claimed", "10T16:00"), event("closed", "10T17:00"),
        ], {"10T05:00": "blocked", "10T09:00": "open", "10T10:00": "deferred"})
        # A deferred bead cannot be claimed, but the record must follow whatever the hub allowed.
        self.assertTrue(row["ok"])
        self.assertEqual(row["hours"], dict(waiting=3, claimed=4, blocked=4, deferred=6, closed=0))
        self.assertEqual(sum(row["hours"].values()), 17)

    def test_a_reclaimed_bead_goes_back_to_waiting(self):
        row = build("closed", [event("created", "10T00:00"), event("claimed", "10T01:00"),
                               event("lease_reclaimed", "10T04:00"), event("claimed", "10T09:00"),
                               event("closed", "10T10:00")])
        self.assertEqual((row["hours"]["waiting"], row["hours"]["claimed"]), (6, 4))
        self.assertEqual((row["claims"], row["reclaims"]), (2, 1))

    def test_time_between_a_close_and_a_reopen_is_no_stage(self):
        row = build("closed", [event("created", "10T00:00"), event("claimed", "10T01:00"),
                               event("closed", "10T02:00"), event("reopened", "12T02:00"),
                               event("closed", "12T03:00")])
        self.assertEqual(row["hours"], dict(waiting=2, claimed=1, blocked=0, deferred=0, closed=48))
        self.assertEqual((row["closed"], row["reopens"]), ("2026-12-12T03:00:00Z", 1))

    def test_an_open_bead_is_timed_until_now_and_can_start_deferred(self):
        row = build("deferred", [event("created", "10T00:00")], {"10T00:00": "deferred"})
        self.assertEqual((row["closed"], row["hours"]["deferred"]), (None, 240))

    def test_a_record_that_disagrees_with_the_hub_is_not_timed(self):
        for name, status, events, known in [
            ("ends elsewhere", "blocked", [event("created", "10T00:00"), event("claimed", "10T01:00")], {}),
            ("history silent", "open", [event("created", "10T00:00"), event("status_changed", "10T01:00")],
             {"10T00:00": "open"}),
            ("start missing", "in_progress", [event("claimed", "12T01:00")], {}),
            ("no events", "open", [], {}),
        ]:
            with self.subTest(name):
                row = build(status, events, known)
                self.assertFalse(row["ok"])
                self.assertIsNone(row["hours"])


class Moments(unittest.TestCase):
    def test_a_slow_write_is_waited_for_but_never_past_the_next_event(self):
        base = "2026-12-10T01:00:"
        rows = [event("created", "10T00:00"), event("claimed", "10T00:30")] + [
            dict(event("status_changed", "10T01:00"), created_at=base + s) for s in ("00Z", "02Z", "02Z", "30Z")]
        asked = flow.unknown(issue("open"), rows)
        self.assertEqual({at[-3:]: when.second for (_, at), when in asked.items()}, {"00Z": 2, "02Z": 7, "30Z": 35})


class Collect(unittest.TestCase):
    def test_history_is_read_once_and_only_where_events_are_silent(self):
        beads = [issue("open"), issue("open", bead="hub-b"), issue("in_progress", bead="hub-c"),
                 issue("deferred", bead="hub-d")]
        events = [event("created", "10T00:00"), event("status_changed", "10T01:00"), event("status_changed", "10T02:00"),
                  event("created", "10T00:00", bead="hub-b"),
                  event("created", "10T00:00", bead="hub-c"), event("claimed", "10T03:00", bead="hub-c"),
                  event("created", "10T00:00", bead="hub-d"), event("status_changed", "10T04:00", "deferred", "hub-d")]
        history = {("hub-a", "2026-12-10T00:00:00Z"): "open", ("hub-a", "2026-12-10T01:00:00Z"): "blocked",
                   ("hub-a", "2026-12-10T02:00:00Z"): "open", ("hub-d", "2026-12-10T00:00:00Z"): "open"}
        asked = []

        def select(query):
            if " AS OF " in query:
                hits = [k for k in history if f"'{k[1]}' AS at" in query and f"id = '{k[0]}'" in query]
                asked.append(len(hits))
                return [dict(id=b, at=at, status=history[b, at]) for b, at in hits]
            return events if "FROM events" in query else [dict(issue_id="hub-a", label="ops")] \
                if "FROM labels" in query else beads
        with tempfile.TemporaryDirectory() as folder, patch.object(flow, "select", select):
            path = Path(folder) / "flow.jsonl"
            with patch.object(flow, "audit"):
                first = flow.run(NOW, path)[0]
                self.assertEqual(asked, [4])
                self.assertEqual(flow.run(NOW, path)[0], first)
            self.assertEqual(asked, [4])
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertEqual([p.name for p in Path(folder).iterdir()], ["flow.jsonl"])
            self.assertEqual(flow.load(path), json.loads(json.dumps(first)))
        self.assertTrue(all(r["ok"] for r in first))
        self.assertEqual(first[0]["labels"], ["ops"])

    def test_a_change_too_fresh_to_have_settled_waits_for_the_next_run(self):
        def select(query):
            self.assertNotIn(" AS OF ", query)
            return [event("created", "10T00:00")] if "FROM events" in query else [] \
                if "FROM labels" in query else [issue("deferred")]
        with patch.object(flow, "select", select):
            row, = flow.collect(flow.timestamp("2026-12-10T00:00:03Z"))
        self.assertFalse(row["ok"])

    def test_a_lone_lookup_is_not_bracketed(self):
        with patch.object(flow, "select", return_value=[]) as select:
            flow.states_at({("hub-a", "2026-12-10T00:00:00Z"): NOW})
        self.assertTrue(select.call_args[0][0].startswith("SELECT "))

    def test_an_interrupted_read_keeps_its_progress(self):
        beads = [issue("deferred", f"10T0{i}:00", f"hub-{i}") for i in range(3)]
        events = [event("created", f"10T0{i}:00", bead=f"hub-{i}") for i in range(3)]
        asked, broken = [], [True]

        def select(query):
            if " AS OF " not in query:
                return events if "FROM events" in query else [] if "FROM labels" in query else beads
            bead = query.split("WHERE id = '")[1].split("'")[0]
            if broken[0] and bead == "hub-1":
                raise RuntimeError("timed out")
            asked.append(bead)
            return [dict(id=bead, at=query.split("SELECT id, '")[1].split("'")[0], status="deferred")]
        with tempfile.TemporaryDirectory() as folder, patch.object(flow, "select", select), \
                patch.object(flow, "BATCH", 1), patch.object(flow, "audit"), patch("sys.stderr"):
            path = Path(folder) / "flow.jsonl"
            self.assertEqual([r["ok"] for r in flow.run(NOW, path)[0]], [True, False, False])
            broken[0] = False
            self.assertEqual([r["ok"] for r in flow.run(NOW, path)[0]], [True, True, True])
            self.assertEqual(asked, ["hub-0", "hub-1", "hub-2"])
            broken[0] = True
            with self.assertRaises(RuntimeError):  # nothing read at all is a failure, not progress
                flow.states_at({("hub-1", "2026-12-10T01:00:00Z"): NOW})


class Audit(unittest.TestCase):
    def rows(self):
        return [build("blocked", [event("created", "10T00:00"), event("status_changed", "11T00:00")],
                      {"10T00:00": "open", "11T00:00": "blocked"})]

    def check(self, truth):
        rows = self.rows()
        with patch.object(flow, "states_at", lambda asked: {k: truth(flow.timestamp(k[1])) for k in asked}):
            return rows, flow.audit(rows, NOW)

    def test_a_right_record_passes_and_a_wrong_one_is_named_and_dropped(self):
        turn = flow.timestamp("2026-12-11T00:00:00Z")
        rows, checked = self.check(lambda at: "blocked" if at >= turn else "open")
        self.assertEqual((checked["wrong"], rows[0]["ok"]), ([], True))
        self.assertEqual(checked["asked"], checked["answered"])
        rows, checked = self.check(lambda at: "open")
        self.assertEqual((checked["wrong"], rows[0]["ok"], rows[0]["hours"]), (["hub-a"], False, None))
        page = flow.text(dict(flow.report(rows, NOW), audit=checked))
        self.assertTrue(page.startswith("DO NOT RELY"))

    def test_the_daily_job_and_the_command_fail_when_the_audit_does(self):
        for checked, code in ((dict(asked=5, answered=5, wrong=[]), 0), (dict(asked=5, answered=4, wrong=[]), 1),
                              (dict(asked=5, answered=5, wrong=["hub-a"]), 1)):
            with patch.object(flow, "run", return_value=(self.rows(), checked)), patch("builtins.print"):
                self.assertEqual(flow.main([]), code)
                if code:
                    self.assertRaises(RuntimeError, flow.daily, NOW)
                else:
                    flow.daily(NOW)

    def test_a_close_time_the_hub_disputes_is_not_reported(self):
        events = [event("created", "10T00:00"), event("claimed", "10T01:00"), event("closed", "10T02:00")]
        for at, ok in (("10T02:00", True), ("10T09:00", False)):
            row = flow.record(dict(issue("closed"), closed_at=f"2026-12-{at}:00Z"), events, [], {}, NOW)
            self.assertEqual(row["ok"], ok)


class Report(unittest.TestCase):
    def closed(self, n, day="15", kind="task"):
        return [flow.record(issue("closed", f"{day}T00:00", f"hub-{kind}{day}{i}", kind),
                            [event("created", f"{day}T00:00", bead="x"), event("claimed", f"{day}T01:00", bead="x"),
                             event("closed", f"{day}T{2 + i:02}:00", bead="x")], ["ops"], {}, NOW) for i in range(n)]

    def test_percentiles_wait_for_enough_beads(self):
        self.assertNotIn("p50", flow.spread(self.closed(9)))
        row = flow.spread(self.closed(11))
        self.assertEqual(row["p50"], dict(total=7, waiting=1, claimed=6))
        self.assertNotIn("p90", row)
        self.assertIn("p90", flow.spread(self.closed(11) + self.closed(11, "16") + self.closed(8, "17")))

    def test_a_batch_and_unstarted_closes_are_visible(self):
        batch = [flow.record(issue("closed", bead=f"hub-{i}"), [event("created", "10T00:00"), event("closed", "15T09:30")],
                             [], {("hub-%d" % i, "2026-12-10T00:00:00Z"): "open"}, NOW) for i in range(12)]
        row = flow.spread(batch)
        self.assertEqual((row["n"], row["unstarted"], row["burst"]), (12, 12, 12))
        self.assertEqual(flow.spread(self.closed(5))["burst"], 1)
        # Set in progress without a claim event: it was started all the same.
        row = build("closed", [event("created", "10T00:00"), event("status_changed", "10T01:00"),
                               event("closed", "10T02:00")], {"10T00:00": "open", "10T01:00": "in_progress"})
        self.assertEqual((row["claims"], flow.spread([row])["unstarted"]), (0, 0))

    def test_a_cohort_counts_unfinished_work_and_waits_until_it_is_old_enough(self):
        rows = self.closed(3) + [build("open", [event("created", "15T00:00")] )]
        rows[-1] = flow.record(issue("open", "15T00:00"), [event("created", "15T00:00")], [], {}, NOW)
        self.assertEqual(flow.cohort(rows, NOW), dict(created=4, open=1, within_1d=75))

    def test_the_report_names_what_it_leaves_out(self):
        rows = [build("open", [event("created", "10T00:00")]), build("blocked", [event("created", "10T00:00")])]
        rows += self.closed(2, kind="gate") + self.closed(3)
        data = flow.report(rows, NOW)
        self.assertEqual(data["unreconciled"], ["hub-a"])
        self.assertEqual(data["open_priority"], dict(P2=dict(n=1, oldest=10, waiting=1)))
        self.assertEqual(data["partial_weeks"], ["2026-12-07", "2026-12-14"])
        # Gates are the owner's questions: counted under their type, never as work.
        self.assertEqual({k: v["n"] for k, v in data["closed"].items()}, {"2026-12-14": 3})
        self.assertEqual({k: v["n"] for k, v in data["type"].items()}, dict(task=3, gate=2))
        self.assertIn("1 could not be rebuilt", flow.text(data))
        self.assertEqual(flow.report(rows, NOW, label="repo:none")["beads"], 0)
        flow.text(flow.report([], NOW))


if __name__ == "__main__":
    unittest.main()
