"""Read-only dispatch PR summary for the evening Telegram message."""
from datetime import datetime
import sys

from sync import command, load_config, required_checks, stuck_reasons


def pulls(repo, author, state, start):
    fields = "number,headRefName,isCrossRepository,commits,mergedAt"
    args = []
    if state == "open":
        fields += ",isDraft,mergeable,reviewDecision,updatedAt,statusCheckRollup"
    else:
        args = ["--search", f"merged:>={start.date()}"]
    rows = command("gh", "pr", "list", "-R", repo, "--author", author,
                   "--state", state, "--base", "main", "-L", "1000", "--json", fields, *args)
    if len(rows) >= 1000:
        raise ValueError(f"Incomplete {state} PR list for {repo}")
    return [pr for pr in rows if not pr["isCrossRepository"] and pr["headRefName"].startswith("dispatch/")]


def summary(config, start, end):
    groups = {"Merged": [], "Still open": [], "Stuck": [], "Needed rework": []}
    for repo in sorted(set(config["pr_repos"])):
        author = config["auto_merge_author"]
        opened = pulls(repo, author, "open", start)
        merged = pulls(repo, author, "merged", start)
        required = required_checks(repo) if opened else set()
        seen = set()
        for pr in merged + opened:
            number = pr["number"]
            if number in seen:
                continue
            seen.add(number)
            ref = f"{repo.split('/')[-1]}#{number}"
            if pr["mergedAt"]:
                at = datetime.fromisoformat(pr["mergedAt"].replace("Z", "+00:00"))
                if not start <= at < end:
                    continue
                groups["Merged"].append(ref)
            else:
                groups["Still open"].append(ref)
                if stuck_reasons(pr, required, end):
                    groups["Stuck"].append(ref)
            # Dispatch publishes one commit, then appends a commit per repair.
            if len(pr["commits"]) > 1:
                groups["Needed rework"].append(ref)

    lines = [f"Dibs · dispatch PRs since {start:%d %b %H:%M} UTC"]
    for label, refs in groups.items():
        sample = ", ".join(refs[:8])
        if len(sample) > 850:
            sample = sample[:847] + "…"
        elif len(refs) > 8:
            sample += "…"
        lines.append(f"{label} ({len(refs)})" + (f"  {sample}" if sample else ""))
    return "\n".join(lines)


if __name__ == "__main__":
    print(summary(load_config(), *(datetime.fromisoformat(arg) for arg in sys.argv[1:])))
