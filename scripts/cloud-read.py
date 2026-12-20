"""Read the assigned task with a platform-projected, short-lived identity."""
import json
import os
from pathlib import Path
import re
import sys
import urllib.error
import urllib.request


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def main():
    origin = os.environ.get("DIBS_CLOUD_ORIGIN", "")
    path = os.environ.get("DIBS_IDENTITY_FILE", "")
    if not re.fullmatch(r"https://[a-z0-9][a-z0-9.-]+(?::[0-9]{1,5})?", origin) or not path:
        sys.exit("Dibs workspace route or projected identity missing.")
    try:
        token = Path(path).read_text(encoding="ascii").strip()
        if not re.fullmatch(r"[\w-]+\.[\w-]+\.[\w-]+", token, re.ASCII):
            sys.exit("Invalid projected identity.")
        request = urllib.request.Request(
            origin + "/v1/task", data=b"", headers={"Authorization": "Bearer " + token}
        )
        with urllib.request.build_opener(NoRedirect()).open(request, timeout=25) as response:
            if response.status != 200:
                sys.exit("Unexpected Dibs response.")
            data = json.loads(response.read(65536))
        task = data["task"]
        keys = ("id", "title", "status")
        if not all(isinstance(task[k], str) and task[k] for k in keys):
            sys.exit("Incomplete Dibs task.")
        if not re.fullmatch(r"cloud-[a-f0-9]{24}", data["actor"]):
            sys.exit("Missing Dibs audit reference.")
    except urllib.error.HTTPError as error:
        sys.exit(f"Dibs read refused (HTTP {error.code}).")
    except (OSError, ValueError, KeyError, TypeError):
        sys.exit("Dibs route, identity file or task response unavailable.")
    print(json.dumps({"actor": data["actor"], "task": {k: task[k] for k in keys}}))


if __name__ == "__main__":
    main()
