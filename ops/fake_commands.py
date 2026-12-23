"""Script gh and bdh at the command boundary shared by the ops tests."""
import json
from unittest.mock import patch


class Hub:
    """Supply parsed responses by command prefix or gh API endpoint.

    Use directly as sync.command, or with hub.dispatch(module) for text output.
    Only publication fixtures opt into running real Git against local repositories.
    """

    def __init__(self, beads=(), prs=(), views=None, *, required=("validation",)):
        self.beads = {bead["id"]: bead for bead in beads}
        self.prs, self.views = list(prs), views or {}
        self.required = required
        self.calls, self.writes = [], []
        self.responses = {("git", "status"): ""}

    def reply(self, *prefix, value):
        """Longest prefix wins. Use a zero-argument callable for successive replies."""
        self.responses[prefix] = value

    def matching(self, *prefix):
        return [args for args in self.calls if args[:len(prefix)] == prefix]

    def dispatch(self, module, *, real_git=False):
        original = module.call

        def call(*args, cwd=None):
            if real_git and args[0] == "git":
                return original(*args, cwd=cwd)
            return self(*args, parse=False)

        return patch.object(module, "call", call)

    def __call__(self, *args, parse=True):
        self.calls.append(args)
        result = self.answer(args)
        if callable(result):
            result = result()
        if isinstance(result, Exception):
            raise result
        return result if parse or isinstance(result, str) else json.dumps(result)

    def answer(self, args):
        key = args
        if args[:2] == ("gh", "api"):
            path = next((a for a in args if a == "graphql" or a.startswith("repos/")), args[2])
            key = ("gh", "api", path)
        for size in range(len(key), 0, -1):
            if key[:size] in self.responses:
                return self.responses[key[:size]]

        if args[:3] == ("bdh", "comments", "add"):
            self.beads[args[3]].setdefault("comments", []).append(args[4])
            return {}
        if args[:2] == ("bdh", "ready"):
            return [row for row in self.beads.values() if row["status"] == "open"]
        if args[:2] == ("bdh", "show"):
            return [self.beads[args[2]]]
        if args[:2] == ("bdh", "update") and "--claim" in args:
            bead = self.beads[args[2]]
            bead.update(assignee="pro", status="in_progress")
            return [bead]
        if args[:2] == ("bdh", "list"):
            return []
        if args[0] == "bdh" and args[1] in ("create", "update", "close", "gate", "unclaim", "reopen"):
            self.writes.append(args[:3])
            bead = self.beads.get(args[2])
            if bead and args[1] == "unclaim":
                bead.update(status="open", assignee="")
            if args[1] == "update":
                clears = "--assignee" in args and args[args.index("--assignee") + 1] == ""
                parks = (clears and "--status" in args and args[args.index("--status") + 1] == "blocked"
                         and "--if-status" in args and "--if-assignee" in args)
                if "--if-assignee" in args and not parks:
                    raise AssertionError(
                        "The hub refuses --if-assignee unless the update parks the bead (hub/cli.js "
                        f"parking). It already checks the holder on every update: {args}")
                if clears and not parks:
                    # Mirrors hub/cli.js `parking`: the gateway answers 400 to anything else.
                    raise AssertionError(
                        "The hub refuses an update that clears the assignee unless it parks the bead "
                        "blocked with --if-status and --if-assignee (hub/cli.js parking). Release an "
                        f"open claim with bdh unclaim instead: {args}")
            if bead and args[1] == "update":
                for i, flag in enumerate(args):
                    if flag in ("--status", "--assignee"):
                        bead[flag[2:]] = args[i + 1]
                    elif flag == "--add-label":
                        labels = bead.setdefault("labels", [])
                        if args[i + 1] not in labels:
                            labels.append(args[i + 1])
                    elif flag == "--remove-label":
                        bead["labels"] = [label for label in bead.get("labels", []) if label != args[i + 1]]
                    elif flag == "--metadata":
                        bead.setdefault("metadata", {}).update(json.loads(args[i + 1]))
                    elif flag == "--unset-metadata":
                        bead.setdefault("metadata", {}).pop(args[i + 1], None)
                    elif flag == "--set-metadata":
                        name, value = args[i + 1].split("=", 1)
                        bead.setdefault("metadata", {})[name] = int(value) if value.isdigit() else value
            return {"id": "hub-new"}
        if args[:3] == ("gh", "pr", "list"):
            return self.prs
        if args[:3] == ("gh", "pr", "view"):
            return self.views[args[-1] if "--" in args else args[3]]
        if args[:3] == ("gh", "pr", "create"):
            return f"https://github.com/{args[args.index('-R') + 1]}/pull/42"
        if args[:3] in (("gh", "label", "create"), ("gh", "pr", "comment")):
            return ""
        if args[:2] == ("gh", "api"):
            if any(part in path for part in ("/pulls?", "/git/matching-refs/", "/rules/", "/annotations?")):
                return []
            if path.endswith("/required_status_checks"):
                return {"contexts": sorted(self.required)}
        raise AssertionError(f"Unscripted command: {args}")
