import importlib.util
import ipaddress
import json
import socket
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

import dispatch as d

spec = importlib.util.spec_from_file_location("proxy", Path(__file__).parent / "sandbox/sandbox-proxy.py")
proxy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proxy)

CONFIG = {"image": "dibs-worker:1", "codex_home": "/Users/x/.config/dibs-worker/codex"}


class Proxy(unittest.TestCase):
    def test_only_allowed_hosts_on_443(self):
        with patch.object(proxy, "ALLOWED", {"api.openai.com"}):
            self.assertEqual(proxy.target("CONNECT api.openai.com:443 HTTP/1.1"), ("api.openai.com", 443))
            self.assertEqual(proxy.target("CONNECT API.openai.com.:443 HTTP/1.1"), ("api.openai.com", 443))
            for line in ("CONNECT evil.example:443 HTTP/1.1", "CONNECT api.openai.com:80 HTTP/1.1",
                         "GET http://api.openai.com/ HTTP/1.1", "CONNECT localhost:443 HTTP/1.1", ""):
                with self.subTest(line=line):
                    self.assertIsNone(proxy.target(line))

    def test_allowed_name_resolving_to_a_private_address_is_refused(self):
        def resolve(addr):
            return lambda *a, **k: [(socket.AF_INET, 0, 0, "", (addr, 443))]
        # Loopback, 10/8, 192.168/16, 172.17/16 and link-local metadata, as integers.
        for number in (0x7F000001, 0x0A000005, 0xC0A84001, 0xAC110002, 0xA9FEA9FE):
            private = str(ipaddress.ip_address(number))
            with self.subTest(private=private):
                self.assertIsNone(proxy.public_address("api.openai.com", resolve(private)))
        public = str(ipaddress.ip_address(0x08080808))
        self.assertEqual(proxy.public_address("api.openai.com", resolve(public)), (public, 443))

    def test_refuses_over_the_wire(self):
        with patch.object(proxy, "ALLOWED", {"api.openai.com"}):
            server = proxy.Server(("127.0.0.1", 0), proxy.Handler)
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                with socket.create_connection(server.server_address, timeout=5) as sock:
                    sock.sendall(b"CONNECT evil.example:443 HTTP/1.1\r\nHost: x\r\n\r\n")
                    self.assertTrue(sock.recv(100).startswith(b"HTTP/1.1 403"))
            finally:
                server.shutdown()
                server.server_close()


class Container(unittest.TestCase):
    def setUp(self):
        patcher = patch.object(d, "CONTAINER", d.container_config(CONFIG))
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_config_validation(self):
        self.assertIsNone(d.container_config(None))
        self.assertEqual(d.container_config(CONFIG)["hosts"], d.DEFAULT_HOSTS)
        for bad in ({}, {"image": "x"}, dict(CONFIG, extra=1), dict(CONFIG, image="-v /:/h"),
                    dict(CONFIG, codex_home="relative"), dict(CONFIG, codex_home="/a/../b"),
                    dict(CONFIG, hosts=[]), dict(CONFIG, hosts=["*"]), dict(CONFIG, hosts=["localhost"]),
                    dict(CONFIG, codex_home=str(d.HOME / ".codex"))):
            with self.subTest(bad=bad), self.assertRaises(d.Refusal):
                d.container_config(bad)

    def test_worker_sees_only_its_checkout_gitdir_and_login_and_only_the_proxy(self):
        args = d.worker_container_args(Path("/h/work/app/hub-1"), "hub-1", Path("/h/side/git"),
                                       Path("/h/side/codex"), d.container_codex_args())
        self.assertEqual(args[:3], ["docker", "run", "--rm"])
        self.assertEqual([args[i + 1] for i, a in enumerate(args) if a == "-v"],
                         ["/h/work/app/hub-1:/work", "/h/side/git:/gitdir", "/h/side/codex:/codex"])
        self.assertEqual(args[args.index("--network") + 1], d.SANDBOX_NET)
        self.assertIn("ALL", args)  # --cap-drop
        env = [args[i + 1] for i, a in enumerate(args) if a == "-e"]
        self.assertIn("GIT_DIR=/gitdir", env)
        self.assertIn("HTTPS_PROXY=http://dibs-worker-proxy:3128", env)
        self.assertFalse([e for e in env if e.split("=")[0] in ("GH_TOKEN", "GITHUB_TOKEN", "BEADS_CALLER")])
        self.assertNotIn("--privileged", args)
        self.assertIn("--dangerously-bypass-approvals-and-sandbox", args)

    def test_install_runs_in_a_container_with_registry_access_and_no_host_mounts(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            subprocess.run(["git", "init", "-q"], cwd=root, check=True)
            for lock in ("package-lock.json", "hub/package-lock.json", "a/b/bun.lock"):
                (root / lock).parent.mkdir(parents=True, exist_ok=True)
                (root / lock).write_text("{}")
            subprocess.run(["git", "add", "."], cwd=root, check=True)
            ran = []
            real = subprocess.run

            def fake(args, **kw):
                if args[0] == "docker":
                    ran.append(args)
                    return subprocess.CompletedProcess(args, 0)
                return real(args, **kw)

            with open(root / "log", "w") as log, patch.object(d.subprocess, "run", fake):
                d.install_dependencies(root, log)
            self.assertEqual(len(ran), 3)
            for args in ran:
                self.assertEqual(args[args.index("--network") + 1], "bridge")
                self.assertEqual([args[i + 1] for i, a in enumerate(args) if a == "-v"], [f"{root}:/work"])
            self.assertEqual([a[a.index("-w") + 1] for a in ran], ["/work", "/work/hub", "/work/a/b"])
            self.assertEqual(ran[2][-4:], ["bun", "install", "--frozen-lockfile", "--ignore-scripts"])

    def test_gitdir_is_self_contained_and_carries_no_host_config(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "work"
            root.mkdir()
            run = lambda *a, **k: subprocess.run(a, cwd=root, check=True, capture_output=True, text=True, **k)
            run("git", "init", "-q")
            run("git", "config", "commit.gpgsign", "false")
            run("git", "remote", "add", "origin", "https://token@example.invalid/x.git")
            (root / "f.txt").write_text("a")
            run("git", "add", ".")
            run("git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "c")
            sha = run("git", "rev-parse", "HEAD").stdout.strip()
            gitdir = Path(tmp) / "gitdir"
            d.prepare_gitdir(root, sha, gitdir)
            self.assertNotIn("token@", (gitdir / "config").read_text())
            (root / "f.txt").write_text("b")
            env = dict(GIT_DIR=str(gitdir), GIT_WORK_TREE=str(root), PATH=__import__("os").environ["PATH"])
            self.assertEqual(subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, env=env, text=True).strip(), sha)
            self.assertEqual(subprocess.check_output(["git", "status", "--porcelain"], cwd=root, env=env, text=True).strip(), "M f.txt")

    def test_codex_home_copies_only_the_login(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            home.mkdir()
            (home / "auth.json").write_text("{}")
            (home / "config.toml").write_text("x")
            with patch.object(d, "CONTAINER", dict(d.CONTAINER, codex_home=str(home))):
                d.prepare_codex_home(Path(tmp) / "run")
            self.assertEqual(sorted(p.name for p in (Path(tmp) / "run").iterdir()), ["auth.json"])

    def test_timeout_kills_the_container_not_just_the_client(self):
        args = ["docker", "run", "--name", "dibs-hub-1-abc", "img"]
        with patch.object(d, "docker") as docker:
            d.stop_container(args)
        docker.assert_called_once_with("kill", "dibs-hub-1-abc", check=False)

    def test_ensure_sandbox_is_idempotent(self):
        calls = []

        def fake(*args, check=True):
            calls.append(args[:2])
            out = "true dibs-worker:1" if args[0] == "inspect" and args[1] != "image" else ""
            return subprocess.CompletedProcess(args, 0, stdout=out)

        with patch.object(d, "docker", fake):
            d.ensure_sandbox()
        self.assertEqual(calls, [("image", "inspect"), ("network", "inspect"), ("inspect", "-f")])

    def test_missing_image_refuses_the_run(self):
        with patch.object(d, "docker", return_value=subprocess.CompletedProcess([], 1)), \
                self.assertRaisesRegex(d.Refusal, "Worker image missing"):
            d.ensure_sandbox()


class Dispatch(unittest.TestCase):
    def test_unlabelled_bead_is_refused_not_defaulted(self):
        with self.assertRaises(d.MissingRepo):
            d.repository({"labels": ["dispatch"]}, "org/app")
        self.assertEqual(d.repository({"labels": ["repo:other"]}, "org/app"), "org/other")

    def held(self, **meta):
        row = dict(
            id="hub-43", title="t", labels=["dispatch", "repo:app"], metadata=meta, status="in_progress",
            assignee="w", priority=2, created_at="2026-01-01", description="", acceptance_criteria="x")
        return row

    def test_unlabelled_bead_is_blocked_without_spending_attempts(self):
        row = self.held()
        row["labels"] = ["dispatch"]
        calls = []
        with patch.object(d, "board", return_value=[row]), patch.object(d, "eligible", return_value=True), \
                patch.object(d, "call", side_effect=lambda *a, **k: calls.append(a) or ""):
            d.dispatch(row, "org/app")
        self.assertTrue(any("blocked" in c for c in calls))
        self.assertFalse([c for c in calls if "dispatch_attempts=1" in c])

    def test_gh_errors_back_off_without_burning_an_attempt_until_the_bound(self):
        row = self.held()
        for transient, burns in ((0, False), (d.TRANSIENT_LIMIT, True)):
            row["metadata"] = {"dispatch_transient": transient}
            calls = []
            # The burned attempt writes a failure note to d.LOG; keep it out of the real log dir.
            with tempfile.TemporaryDirectory() as tmp, patch.object(d, "LOG", Path(tmp)), \
                    patch.object(d, "board", return_value=[row]), patch.object(d, "eligible", return_value=True), \
                    patch.object(d, "repair_target", side_effect=subprocess.CalledProcessError(1, ["gh"])), \
                    patch.object(d, "call", side_effect=lambda *a, **k: calls.append(a) or ""), \
                    self.assertRaises(subprocess.CalledProcessError):
                d.dispatch(row, "org/app")
            self.assertEqual(any("dispatch_attempts=1" in c for c in calls), burns)
            self.assertEqual(any(c[-1] == f"dispatch_transient={transient + 1}" for c in calls), not burns)


if __name__ == "__main__":
    unittest.main()
