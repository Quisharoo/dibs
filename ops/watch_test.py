#!/usr/bin/env python3
"""watch.json owns what ops-sync watches; ops.json keeps credentials and hosts."""
import importlib.util
import json
import os
import sys
from contextlib import redirect_stderr
from io import StringIO
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("sync", Path(__file__).with_name("sync.py"))
sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync)

EXAMPLE = json.loads(Path(__file__).with_name("ops.json.example").read_text())
WATCH_EXAMPLE = json.loads(Path(__file__).with_name("watch.json.example").read_text())


def machine_only():
    return {key: value for key, value in EXAMPLE.items() if key not in sync.WATCH_KEYS}


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        self.ops = self.dir / "ops.json"

    def write(self, name, value):
        (self.dir / name).write_text(json.dumps(value))


class Layout(Base):
    def test_without_watch_file_ops_json_is_the_whole_config(self):
        self.write("ops.json", EXAMPLE)
        self.assertEqual(sync.load_config(self.ops), EXAMPLE)

    def test_watch_file_supplies_what_to_watch(self):
        self.write("ops.json", machine_only())
        self.write("watch.json", WATCH_EXAMPLE)
        config = sync.load_config(self.ops)
        self.assertEqual(config["pr_repos"], WATCH_EXAMPLE["pr_repos"])
        self.assertEqual(config["sentry"], EXAMPLE["sentry"])

    def test_the_two_examples_together_configure_ops_sync(self):
        self.write("ops.json", machine_only())
        self.write("watch.json", WATCH_EXAMPLE)
        sync.configure(sync.load_config(self.ops))
        self.assertEqual(sync.PR_REPOS, tuple(WATCH_EXAMPLE["pr_repos"]))
        sync.configure(EXAMPLE)

    def test_the_example_only_sets_keys_the_watch_file_may_set(self):
        self.assertLessEqual(set(WATCH_EXAMPLE), set(sync.WATCH_KEYS))

    def test_watch_file_wins_and_the_duplicate_is_named(self):
        self.write("ops.json", EXAMPLE)
        self.write("watch.json", {"pr_repos": ["example-owner/other"]})
        err = StringIO()
        with redirect_stderr(err):
            config = sync.load_config(self.ops)
        self.assertEqual(config["pr_repos"], ["example-owner/other"])
        self.assertIn("pr_repos is ignored", err.getvalue())
        self.assertIn("Remove it from ops.json", err.getvalue())

    def test_watch_file_cannot_carry_credentials_or_hosts(self):
        self.write("ops.json", machine_only())
        self.write("watch.json", {"heartbeat_url": "https://example.invalid/ping", "pr_repos": []})
        with self.assertRaisesRegex(ValueError, "move heartbeat_url to ops.json"):
            sync.load_config(self.ops)

    def test_ops_watch_names_another_location(self):
        self.write("ops.json", machine_only())
        elsewhere = self.dir / "checkout"
        elsewhere.mkdir()
        (elsewhere / "w.json").write_text(json.dumps(WATCH_EXAMPLE))
        with patch.dict(os.environ, {"OPS_WATCH": str(elsewhere / "w.json")}):
            self.assertEqual(sync.load_config(self.ops)["pr_repos"], WATCH_EXAMPLE["pr_repos"])


class Main(Base):
    def test_a_run_gives_the_collectors_the_loaded_config(self):
        # main() once dropped the loaded config, so host health raised NameError on every run.
        self.write("ops.json", machine_only())
        self.write("watch.json", WATCH_EXAMPLE)
        health, workflows = [], []
        nothing = lambda *args, **kwargs: []
        patches = [patch.object(sync, "CONFIG", self.ops), patch.object(sys, "argv", ["ops-sync"]),
                   patch.dict(os.environ, {"OPS_SYNC_LOCK": str(self.dir / "lock")}),
                   patch.object(sync, "command", nothing),
                   patch.object(sync, "host_health", lambda config, *rest: health.append(config) or []),
                   patch.object(sync, "github", lambda name, existing, apply=False: workflows.append(name) or []),
                   patch.object(sync, "finish", lambda errors, apply: errors),
                   *(patch.object(sync, name, nothing) for name in (
                       "hub_deploy_lag", "sentry", "betterstack", "testflight", "xcode_cloud",
                       "pulls", "late_pushes", "review_status", "auto_merge"))]
        for each in patches:
            each.start()
            self.addCleanup(each.stop)
        self.assertEqual(sync.main(), 0)
        self.assertEqual(workflows, WATCH_EXAMPLE["workflows"])
        workflows.clear()
        self.write("ops.json", dict(machine_only(), workflow_webhook=True))
        self.assertEqual(sync.main(), 0)
        self.assertEqual(workflows, [])
        self.assertEqual(health, [machine_only()["host_health"]] * 2)


if __name__ == "__main__":
    unittest.main()
