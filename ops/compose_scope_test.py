import subprocess
import tempfile
import unittest
from pathlib import Path


class ComposeScope(unittest.TestCase):
    def test_selects_from_the_actual_merge_diff(self):
        script = Path(__file__).resolve().parents[1] / "scripts/compose-scope.sh"
        with tempfile.TemporaryDirectory() as tmp:
            def git(*args):
                return subprocess.check_output(["git", *args], cwd=tmp, text=True).strip()

            def scope(base):
                return subprocess.check_output(["bash", script, base], cwd=tmp,
                                               stderr=subprocess.PIPE, text=True).strip()

            git("init", "-q")
            git("config", "user.email", "test@example.com")
            git("config", "user.name", "Test")
            git("config", "commit.gpgsign", "false")
            git("commit", "-qm", "base", "--allow-empty")
            for name, expected in [
                    ("README.md", "unrelated"), ("docs/client.md", "unrelated"),
                    ("docs/ops/a.md", "unrelated"), ("ops/sync.py", "unrelated"),
                    ("unknown", "quickstart"), ("hub/enroll.js", "quickstart"),
                    ("Dockerfile", "full"), ("compose.yaml", "full"),
                    ("scripts/contract/compose-quickstart.sh", "full")]:
                path = Path(tmp, name)
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(name)
                git("add", ".")
                git("commit", "-qm", name)
                self.assertEqual(scope("HEAD^"), expected,
                                 f"Keep Compose coverage for every container input. Check {name}.")
            git("mv", "Dockerfile", "docs/old.md")
            git("commit", "-qm", "move")
            self.assertEqual(scope("HEAD^"), "full")
            self.assertEqual(scope("HEAD~5"), "full")
            self.assertEqual(scope(""), "full")
            with self.assertRaises(subprocess.CalledProcessError):
                scope("missing-base")
