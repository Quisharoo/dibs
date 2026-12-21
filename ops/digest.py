"""Read-only dispatch PR summary for the evening Telegram message."""
from datetime import datetime, timedelta
import sys

from dispatch import waiting
from sync import command, load_config, required_checks, stuck_reasons

STALE = timedelta(hours=24)
STALE_SHOWN = 5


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


def age(row, now):
    at = datetime.fromisoformat(row["created_at"].replace("Z", "+00:00"))
    return now - at


def stale(beads, gates, now):
    """Ops beads and human gates nobody has touched for over 24h, oldest first."""
    open_gates = {g["id"] for g in gates if g.get("status") == "open"}
    old = lambda rows: sorted((r for r in rows if age(r, now) > STALE),
                              key=lambda r: age(r, now), reverse=True)
    unowned = [b for b in beads
               if b.get("status") == "open" and "ops" in (b.get("labels") or [])
               and b.get("issue_type") != "gate" and not b.get("assignee")
               and not waiting(b.get("metadata") or {})
               and not any(d["depends_on_id"] in open_gates for d in b.get("dependencies") or [])]
    human = [g for g in gates if g.get("status") == "open" and g.get("await_type") == "human"]
    return old(unowned), old(human)


def stale_line(beads, gates, now):
    parts = []
    for label, rows in zip(("ops beads unowned", "human gates unanswered"), stale(beads, gates, now)):
        if rows:
            shown = ", ".join(f"{r['id']} {age(r, now).days}d" for r in rows[:STALE_SHOWN])
            parts.append(f"{label} {len(rows)}  {shown}" + ("…" if len(rows) > STALE_SHOWN else ""))
    return "Stale >24h: " + " · ".join(parts) if parts else ""


def stale_check(now):
    try:
        return stale_line(command("bdh", "list", "--label", "ops", "--status", "open", "--limit", "0", "--json"),
                          command("bdh", "gate", "list", "--limit", "0", "--json"), now)
    except (RuntimeError, ValueError, KeyError):
        return "Stale >24h: check failed, hub unreadable"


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
    line = stale_check(end)
    return "\n".join(lines + ([line] if line else []))


if __name__ == "__main__":
    print(summary(load_config(), *(datetime.fromisoformat(arg) for arg in sys.argv[1:])))
