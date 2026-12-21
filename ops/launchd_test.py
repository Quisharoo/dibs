"""Exercise the installed launcher contract without fetching or sending pings."""
import json
import os
from pathlib import Path
import plistlib
import subprocess
import tempfile
import unittest


class Launchd(unittest.TestCase):
    def test_only_successful_jobs_ping_their_own_heartbeat(self):
        ops = Path(__file__).parent
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            config = home / ".config/beads-hub"
            config.mkdir(parents=True)
            urls = {
                "ops/dispatch.py": "https://example.invalid/dispatch",
                "ops/runner_watchdog.py": "https://example.invalid/runner-watchdog",
            }
            (config / "launchd-heartbeats.json").write_text(json.dumps(urls))
            git = home / "git"
            git.write_text("""#!/bin/sh
case "$3" in
  fetch) exit "$FETCH" ;;
  show) echo '#!/bin/sh'; echo 'exit "$JOB"' ;;
esac
""")
            git.chmod(0o700)
            (home / "sitecustomize.py").write_text("""
import io
import os
import urllib.request
def ping(url, timeout):
    print(url, timeout)
    if os.environ["OFFLINE"]:
        raise OSError(url)
    return io.BytesIO()
urllib.request.urlopen = ping
""")
            jobs = set()
            for template in ops.glob("*.plist.template"):
                args = plistlib.loads(template.read_bytes())["ProgramArguments"]
                job = args[2]
                jobs.add(job)
                for fetch, result, offline in [(2, 0, ""), (0, 3, ""), (0, 0, ""), (0, 0, "yes")]:
                    with self.subTest(job=job, fetch=fetch, result=result, offline=offline):
                        env = dict(os.environ, HOME=tmp, PATH=tmp + ":" + os.environ["PATH"],
                                   PYTHONPATH=tmp, OFFLINE=offline, FETCH=str(fetch), JOB=str(result))
                        run = subprocess.run(["sh", ops / "run-latest.sh", tmp, job],
                                             env=env, text=True, capture_output=True)
                        self.assertEqual(run.returncode, fetch or result, run.stderr)
                        self.assertEqual(run.stdout.strip(), "" if fetch or result else urls[job] + " 10")
                        self.assertEqual("Heartbeat failed" in run.stderr, bool(offline))
                        self.assertNotIn(urls[job], run.stderr)
            self.assertEqual(jobs, set(urls))
