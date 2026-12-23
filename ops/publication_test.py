import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import dispatch
from fake_commands import Hub


def capture_commit_error():
    # Keep the deliberately rejected commit's diagnostics on CalledProcessError.
    check_output = subprocess.check_output

    def capture(args, **kwargs):
        if args[0] == "git" and "commit" in args:
            kwargs.setdefault("stderr", subprocess.PIPE)
        return check_output(args, **kwargs)

    return patch.object(subprocess, "check_output", capture)


class PublicationSubject(unittest.TestCase):
    """hub-62lq7: 'chore: dispatch hub-kl24u PR onemore#3487 stuck' changed code."""

    def test_subject_is_the_workers_description_of_its_change(self):
        for given, expected in [
            ("fix(warehouse): share invite codes with provisioning.", "fix(warehouse): share invite codes with provisioning"),
            ("  feat: Test…\r\n", "feat: Test…"),
        ]:
            with self.subTest(given=given):
                row = dict(id="hub-43.1", title="PR org/app#7 stuck", commit=given)
                self.assertEqual(dispatch.publication_subject(row), expected)
                self.assertEqual(dispatch.publication_message(row), expected + "\n\nBead: hub-43.1")

    def test_refuses_a_missing_unconventional_or_overlong_subject(self):
        for given in (None, "", "Fix the helper", "wip: thing", "fix:", "fix: " + "x" * 96, "fix: " + "🙂" * 48):
            with self.subTest(given=given), self.assertRaisesRegex(ValueError, "conventional commit"):
                dispatch.publication_subject(dict(id="hub-43", title="Fix the helper", commit=given))
        self.assertEqual(dispatch.publication_subject(dict(id="h", commit="fix: " + "x" * 95)), "fix: " + "x" * 95)

    def test_a_clean_merge_names_the_merge(self):
        row = dict(id="hub-43", merge={"staged": []}, repair_base="main")
        self.assertEqual(dispatch.publication_subject(row), "chore: merge main")


class Publication(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        home = Path(temp.name)
        self.root = home / "checkout"
        self.origin = home / "origin.git"
        env = dict(
            HOME=str(home),
            PATH=os.environ["PATH"],
            GIT_CONFIG_NOSYSTEM="1",
            GIT_ALLOW_PROTOCOL="file",
        )
        environment = patch.dict(os.environ, env, clear=True)
        environment.start()
        self.addCleanup(environment.stop)
        self.hub = Hub()
        self.enterContext(self.hub.dispatch(dispatch, real_git=True))
        dispatch.call("git", "init", "-q", "--bare", str(self.origin))
        dispatch.call("git", "init", "-q", str(self.root))
        self.git("config", "user.name", "Test")
        self.git("config", "user.email", "test@example.com")
        self.git("config", "commit.gpgsign", "false")
        self.git("remote", "add", "origin", str(self.origin))
        self.git("commit", "-q", "--allow-empty", "-m", "chore: initial")
        self.sha = self.git("rev-parse", "HEAD")
        self.git("switch", "-q", "--detach", self.sha)
        (self.root / "example.txt").write_text("new content\n")
        self.row = dict(id="hub-43", title="Fix the helper.", commit="fix: repair the helper")
        self.report = "Verified the helper"

    def git(self, *args):
        return dispatch.call("git", *args, cwd=self.root)

    def test_external_source_opens_draft_so_auto_merge_skips_it(self):
        for label in ("sentry", "betterstack", dispatch.EXTERNAL_LABEL):
            with self.subTest(label=label):
                row = dict(self.row, id="hub-4" + label[0], labels=["app", label, "dispatch"])
                self.git("switch", "-q", "--detach", self.sha)
                (self.root / "example.txt").write_text(label + "\n")
                dispatch.publish(row, "org/app", self.root, self.sha, self.report)
                self.assertEqual(self.hub.matching("gh", "pr", "create")[-1][1:][-3:],
                                 ("--draft", "--label", dispatch.EXTERNAL_LABEL))

    def test_external_reference_without_source_label_still_opens_draft(self):
        row = dict(self.row, labels=["dispatch"], external_ref="betterstack:monitor:8:recurrence:2")
        dispatch.publish(row, "org/app", self.root, self.sha, self.report)
        self.assertIn("--draft", self.hub.matching("gh", "pr", "create")[-1][1:])

    def test_worker_scratch_does_not_block_publication(self):
        # hub-v5lr: a finished fix stopped on "Unreported changes" from the worker's .build/ scripts.
        (self.root / dispatch.SCRATCH / "tmp").mkdir(parents=True)
        (self.root / dispatch.SCRATCH / "repro.sh").write_text("exit 0\n")
        self.assertEqual(dispatch.publish(self.row, "org/app", self.root, self.sha, self.report), "42")
        self.assertEqual(self.git("show", "--name-only", "--format=", "HEAD"), "example.txt")

    def test_secrets_and_paths_outside_the_checkout_are_never_published(self):
        for unsafe in (".env", "config/.env.local", "outside"):
            path = self.root / unsafe
            path.parent.mkdir(exist_ok=True)
            path.symlink_to("/etc/hosts") if unsafe == "outside" else path.write_text("TOKEN=x\n")
            with self.subTest(unsafe), self.assertRaisesRegex(ValueError, "Invalid publication paths"):
                dispatch.publish(self.row, "org/app", self.root, self.sha, self.report)
            self.git("reset", "-q")
            path.unlink()
        self.assertEqual(self.git("rev-parse", "HEAD"), self.sha)
        self.assertEqual(dispatch.call("git", "for-each-ref", cwd=self.origin), "")

    def test_scratch_and_dependencies_stay_out_whether_or_not_git_ignores_them(self):
        for ignored in ("", "node_modules\n.build\n"):
            (self.root / ".git/info/exclude").write_text(ignored)
            for folder in (".build", "node_modules/a", "hub/node_modules/b"):
                (self.root / folder).mkdir(parents=True, exist_ok=True)
                (self.root / folder / "file").write_text("x\n")
            dispatch.call("git", "init", "-q", str(self.root / ".build/worker-test-repo"))
            (self.root / "example.txt").write_text(f"ignored: {ignored!r}\n")
            with self.subTest(ignored=ignored):
                self.assertEqual(dispatch.changes(self.root).split()[-1], "example.txt")
                dispatch.publish(self.row, "org/app", self.root, self.git("rev-parse", "HEAD"), self.report)
                self.assertEqual(self.git("show", "--name-only", "--format=", "HEAD"), "example.txt")
                self.assertEqual(dispatch.changes(self.root), "")

    def test_added_edited_and_deleted_files_are_all_published(self):
        dispatch.publish(self.row, "org/app", self.root, self.sha, self.report)
        sha = self.git("rev-parse", "HEAD")
        (self.root / "example.txt").unlink()
        (self.root / "name with space.txt").write_text("new\n")
        dispatch.publish(self.row, "org/app", self.root, sha, self.report)
        self.assertEqual(self.git("show", "--name-status", "--no-renames", "--format=", "HEAD").splitlines(),
                         ["D\texample.txt", "A\tname with space.txt"])

    def test_internal_source_opens_ready_pr(self):
        row = dict(self.row, labels=["ci", "github-actions", "dispatch"])
        dispatch.publish(row, "org/app", self.root, self.sha, self.report)
        self.assertNotIn("--draft", self.hub.matching("gh", "pr", "create")[-1][1:])

    def test_pushes_commit_and_opens_pr(self):
        number = dispatch.publish(self.row, "org/app", self.root, self.sha, self.report)
        self.assertEqual(number, "42")
        branch = "dispatch/hub-43-" + self.sha[:10]
        subject = "fix: repair the helper"
        self.assertEqual(self.git("log", "-1", "--format=%B"), subject + "\n\nBead: hub-43")
        self.assertEqual(self.git("rev-parse", "HEAD^"), self.sha)
        pushed = dispatch.call("git", "rev-parse", branch, cwd=self.origin)
        self.assertEqual(pushed, self.git("rev-parse", "HEAD"))
        self.assertEqual(self.git("show", "HEAD:example.txt"), "new content")
        self.assertEqual(
            self.hub.matching("gh", "pr", "create")[-1][1:],
            ("pr", "create", "-R", "org/app", "--head", branch, "--title", subject,
             "--body", self.report + "\n\nBead: hub-43"),
        )

    def test_repository_hooks_never_run_on_the_host(self):
        # hub-gf728: a PR head's pre-commit hook ran on the host and failed on missing tools.
        for name in ("pre-commit", "commit-msg", "pre-push"):
            hook = self.root / ".git/hooks" / name
            hook.parent.mkdir(exist_ok=True)
            hook.write_text("#!/bin/sh\ntouch \"$GIT_DIR/../ran-" + name + "\"; exit 1\n")
            hook.chmod(0o755)
        self.assertEqual(dispatch.publish(self.row, "org/app", self.root, self.sha, self.report), "42")
        self.assertEqual(list(self.root.glob("ran-*")), [])

    def test_rejected_commit_preserves_staged_work_without_publishing(self):
        # Signing with a program that fails makes the commit itself fail.
        self.git("config", "commit.gpgsign", "true")
        self.git("config", "gpg.program", "false")
        with capture_commit_error(), self.assertRaises(subprocess.CalledProcessError) as failure:
            dispatch.publish(self.row, "org/app", self.root, self.sha, self.report)
        self.assertEqual(failure.exception.cmd[-3:-2], ("commit",))
        self.assertEqual(self.git("rev-parse", "HEAD"), self.sha)
        self.assertEqual(self.git("show", ":example.txt"), "new content")
        self.assertEqual(self.git("status", "--porcelain"), "A  example.txt")
        self.assertEqual(dispatch.call("git", "for-each-ref", cwd=self.origin), "")
        self.assertFalse(self.hub.matching("gh", "pr", "create"))


class ConflictingRepair(unittest.TestCase):
    """hub-916yx.4: the worker cannot run git, so conflicting PRs ended needs:host."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        home = Path(temp.name)
        self.root = home / "checkout"
        self.origin = home / "origin.git"
        environment = patch.dict(os.environ, dict(HOME=str(home), PATH=os.environ["PATH"],
                                                  GIT_CONFIG_NOSYSTEM="1", GIT_ALLOW_PROTOCOL="file"), clear=True)
        environment.start()
        self.addCleanup(environment.stop)
        self.hub = Hub(views={"42": "CONFLICTING"})
        self.enterContext(self.hub.dispatch(dispatch, real_git=True))
        dispatch.call("git", "init", "-q", "--bare", str(self.origin))
        dispatch.call("git", "init", "-q", "-b", "main", str(self.root))
        for key, value in (("user.name", "Test"), ("user.email", "test@example.com")):
            self.git("config", key, value)
        self.git("config", "commit.gpgsign", "false")
        self.git("remote", "add", "origin", str(self.origin))
        (self.root / "shared.txt").write_text("start\n")
        self.git("add", "shared.txt")
        self.git("commit", "-q", "-m", "chore: initial")
        start = self.git("rev-parse", "HEAD")
        (self.root / "shared.txt").write_text("main\n")
        (self.root / "other.txt").write_text("from main\n")
        self.git("add", "shared.txt", "other.txt")
        self.git("commit", "-q", "-m", "chore: main moves")
        self.main = self.git("rev-parse", "HEAD")
        self.git("push", "-q", "origin", "main")
        self.git("switch", "-q", "--detach", start)
        (self.root / "shared.txt").write_text("pr\n")
        self.git("commit", "-q", "-am", "chore: pr change")
        self.sha = self.git("rev-parse", "HEAD")
        self.row = dict(id="hub-43", title="Fix the helper.", commit="fix: resolve the conflict")

    def git(self, *args):
        return dispatch.call("git", *args, cwd=self.root)

    def merge(self):
        self.row["merge"] = dispatch.merge_base("org/app", "hub-43", self.root, "42", "main")
        return self.row["merge"]

    def test_supervisor_merges_base_and_publication_commits_the_resolved_merge(self):
        self.assertEqual(self.merge(), {"base": self.main, "conflicted": ["shared.txt"], "staged": ["other.txt"]})
        (self.root / "shared.txt").write_text("pr and main\n")
        self.assertEqual(dispatch.publish(self.row, "org/app", self.root, self.sha, "Resolved the conflict"), "42")
        self.assertEqual(self.git("rev-parse", "HEAD^1", "HEAD^2").splitlines(), [self.sha, self.main])
        self.assertEqual(self.git("show", "HEAD:other.txt"), "from main")
        self.assertEqual(self.git("show", "HEAD:shared.txt"), "pr and main")

    def test_unresolved_conflicts_are_never_published(self):
        self.merge()
        with self.assertRaises(subprocess.CalledProcessError) as markers:
            dispatch.publish(self.row, "org/app", self.root, self.sha, "x")
        self.assertEqual(markers.exception.cmd[:3], ("git", "diff", "--cached"))
        self.assertEqual(dispatch.call("git", "for-each-ref", "--format=%(refname)", cwd=self.origin), "refs/heads/main")
        self.assertEqual(self.git("rev-parse", "HEAD"), self.sha)

    def test_clean_merge_publishes_with_no_worker_files(self):
        self.git("checkout", "-q", "--detach", self.main + "^")
        (self.root / "new.txt").write_text("pr only\n")
        self.git("add", "new.txt")
        self.git("commit", "-q", "-m", "chore: pr adds a file")
        self.sha = self.git("rev-parse", "HEAD")
        self.assertEqual(self.merge()["conflicted"], [])
        dispatch.publish(self.row, "org/app", self.root, self.sha, "Merged main")
        self.assertEqual(self.git("rev-parse", "HEAD^2"), self.main)

    def test_nothing_to_merge(self):
        self.git("checkout", "-q", "--detach", self.main)
        self.assertIsNone(dispatch.merge_base("org/app", "hub-43", self.root, "42", "main"))


class DisposableCheckout(unittest.TestCase):
    """A leftover checkout used to block its task until someone inspected it (hub-lap0)."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        home = Path(temp.name).resolve()
        self.enterContext(patch.dict(os.environ, dict(HOME=str(home), PATH=os.environ["PATH"],
                                                      GIT_CONFIG_NOSYSTEM="1", GIT_ALLOW_PROTOCOL="file"), clear=True))
        self.source, self.origin = home / "code/app", home / "origin.git"
        self.root = home / "code/.dispatch/app/hub-43"
        self.patch = home / "hub-43.patch"
        for name, value in (("HOME", home), ("LOG", home), ("WORKER_USER", None), ("ARCHIVE", None)):
            self.enterContext(patch.object(dispatch, name, value))
        self.row = dict(id="hub-43", title="Fix", status="open", issue_type="task", assignee=None, revision=1,
                        labels=["dispatch", "repo:app"], metadata={})
        self.hub = Hub([self.row])
        self.enterContext(self.hub.dispatch(dispatch, real_git=True))
        real = dispatch.call
        self.enterContext(patch.object(dispatch, "call", lambda *args, cwd=None: (
            "https://github.com/org/app" if args[:3] == ("git", "remote", "get-url") else real(*args, cwd=cwd))))
        dispatch.call("git", "init", "-q", "--bare", "-b", "main", str(self.origin))
        dispatch.call("git", "init", "-q", "-b", "main", str(self.source))
        for args in (("config", "user.name", "Test"), ("config", "user.email", "test@example.com"),
                     ("remote", "add", "origin", str(self.origin))):
            self.git(*args)
        self.git("config", "commit.gpgsign", "false")
        (self.source / "file").write_text("old\n")
        self.git("add", "file")
        self.git("commit", "-q", "-m", "chore: initial")
        self.git("push", "-q", "origin", "main")

    def git(self, *args, cwd=None):
        return dispatch.call("git", *args, cwd=cwd or self.source)

    def run_task(self, text="new\n", **report):
        def work(row, repo, root, sha):
            self.assertEqual(self.git("status", "--porcelain", cwd=root), "", "A run must start clean")
            if text:
                (root / "file").write_text(text)
            return dict(dict(result="done", summary="Fixed", commit="fix: change the file"), **report)

        with patch.object(dispatch, "work", side_effect=work):
            dispatch.dispatch(self.row, "org/app")

    def assert_saved(self, text):
        self.assertFalse(self.root.exists())
        self.assertEqual(len(self.git("worktree", "list").splitlines()), 1)
        self.git("apply", str(self.patch))
        self.assertEqual((self.source / "file").read_text(), text)
        self.git("checkout", "-q", "file")
        self.assertIn(("bdh", "update", "hub-43", "--append-notes", f"Unpublished changes saved in {self.patch}."),
                      self.hub.calls)

    def test_failed_publication_saves_a_patch_and_the_next_run_publishes(self):
        # Signing with a program that fails makes the commit itself fail.
        self.git("config", "commit.gpgsign", "true")
        self.git("config", "gpg.program", "false")
        with capture_commit_error(), self.assertRaises(subprocess.CalledProcessError):
            self.run_task()
        self.assert_saved("new\n")
        self.assertEqual(self.row["status"], "open")
        self.git("config", "commit.gpgsign", "false")
        self.run_task()
        self.assertEqual(self.row["metadata"]["pr"], "42")
        self.assertFalse(self.root.exists())

    def test_failed_push_saves_the_commit(self):
        self.git("remote", "set-url", "--push", "origin", str(self.origin) + "-gone")
        with self.assertRaises(subprocess.CalledProcessError):
            self.run_task()
        self.assert_saved("new\n")

    def test_stuck_worker_leaves_a_patch_and_no_checkout(self):
        self.run_task(result="stuck", summary="No access")
        self.assert_saved("new\n")

    def test_checkout_from_a_crash_is_saved_then_replaced(self):
        root, _ = dispatch.checkout("org/app", "hub-43")
        (root / "file").write_text("crashed\n")
        Path(self.git("rev-parse", "--absolute-git-dir", cwd=root), "index.lock").touch()
        self.run_task(text="")
        self.assert_saved("crashed\n")

    def test_checkout_hooks_cannot_link_operator_secrets(self):
        hook = self.source / ".git/hooks/post-checkout"
        hook.parent.mkdir(exist_ok=True)
        hook.write_text("#!/bin/sh\nln -s /etc/hosts .env.local\n")
        hook.chmod(0o755)
        root, _ = dispatch.checkout("org/app", "hub-43")
        self.assertFalse((root / ".env.local").is_symlink())

    def run_as_account(self, script):
        """A host worker with its own account, minus the account: sudo is the one part not run."""
        account = dict(name="_dibsworker", home="/h", work_root=str(self.root.parent.parent))
        self.enterContext(patch.object(dispatch, "WORKER_USER", account))
        self.enterContext(patch.object(dispatch, "HOST_WORKER", ["sh", "-c", script, "sh", "{report}"]))
        self.enterContext(patch.object(dispatch, "as_worker_user", lambda args, env: args))
        self.enterContext(patch.object(dispatch, "sweep_worker"))
        dispatch.dispatch(self.row, "org/app")

    REPORT = """echo '{"result":"done","summary":"Fixed","commit":"fix: change the file"}' > "$1"\n"""

    def test_worker_account_gets_its_own_git_and_its_change_is_published(self):
        seen = self.source.parent / "seen"
        self.run_as_account(f"(git rev-parse HEAD; git remote; git status --porcelain -uno) > {seen}\n"
                            "echo new > file\n" + self.REPORT)
        self.assertEqual(seen.read_text().split(), [self.git("rev-parse", "main")])
        self.assertEqual(self.row["metadata"]["pr"], "42")
        branch = next(b for b in self.git("ls-remote", "origin").split() if "dispatch/hub-43" in b)
        self.assertEqual(self.git("--git-dir", str(self.origin), "show", branch + ":file"), "new")
        self.assertFalse(self.root.exists())

    def test_git_config_a_worker_leaves_never_runs_as_the_operator(self):
        ran = self.source.parent / "ran"
        hostile = f"git config core.fsmonitor 'touch {ran}; false'"
        try:
            self.run_as_account(f"{hostile}\nmkdir sub && cd sub && git init -q && {hostile} && mv .git .GIT\n"
                                "touch file && cd ..\necho new > file\n" + self.REPORT)
        finally:
            self.assertFalse(ran.exists())
        self.assertEqual(self.row["metadata"]["pr"], "42")

    def test_worker_cannot_hand_back_a_link_to_an_operator_file(self):
        secret = self.source.parent / "secret"
        secret.write_text('{"result":"stuck","summary":"private"}')
        with self.assertRaisesRegex(ValueError, "Unexpected worker report"):
            self.run_as_account(f'ln -s {secret} "$1"')
        self.assertFalse(self.root.exists())

    def test_crash_with_a_lent_checkout_is_still_recovered(self):
        account = dict(name="_dibsworker", home="/h", work_root=str(self.root.parent.parent))
        root, sha = dispatch.checkout("org/app", "hub-43")
        dispatch.lend_checkout(self.row, root, sha)
        (root / "file").write_text("crashed\n")
        with patch.object(dispatch, "WORKER_USER", account):
            dispatch.discard("org/app", "hub-43", root, sha)
        self.assert_saved("crashed\n")

    def test_never_deletes_outside_the_dispatch_folder(self):
        with self.assertRaisesRegex(ValueError, "Not a dispatch checkout"):
            dispatch.discard("org/app", "hub-43", self.source, "HEAD")
        self.assertTrue(self.source.exists())
