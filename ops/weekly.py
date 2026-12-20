"""One private JSON line per mature Monday UTC cohort, and a dispatch task for
an agent when a label's flow slows. See docs/weekly.md."""
from datetime import datetime, timedelta, timezone
import argparse
import fcntl
import tempfile
import json
from pathlib import Path
import re
from statistics import median

from sync import CONFIG, HOME, command, load_config

WEEK = timedelta(days=7)
STATE = HOME / ".local/state/beads-hub"
QUERY = """
query($q:String!, $endCursor:String) {
  search(query:$q,type:ISSUE,first:50,after:$endCursor) {
    issueCount pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest {
      number mergedAt mergedBy { __typename } autoMergeRequest { enabledAt }
      mergeCommit { oid }
      reviews(first:100) {
        pageInfo { hasNextPage }
        nodes { submittedAt author { __typename } }
      }
    } }
  }
}"""


def timestamp(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def github(repo, start):
    end = start + WEEK
    search = f"repo:{repo} is:pr merged:{start.date()}..{(end - timedelta(days=1)).date()}"
    pages = command("gh", "api", "graphql", "--paginate", "--slurp",
                    "-f", "query=" + QUERY, "-f", "q=" + search)
    prs = [pr for page in pages for pr in page["data"]["search"]["nodes"]]
    if (len({p["number"] for p in prs}) != len(prs)
            or len(prs) != pages[0]["data"]["search"]["issueCount"]
            or any(p["reviews"]["pageInfo"]["hasNextPage"] for p in prs)):
        raise ValueError(f"Incomplete GitHub search or reviews for {repo}")
    url = (f"repos/{repo}/commits?per_page=100&since={start.date()}T00:00:00Z"
           f"&until={(end + WEEK).date()}T00:00:00Z")
    commits = command("gh", "api", "--paginate", "--slurp", url)
    return prs, [item["commit"] for page in commits for item in page]


def select(query):
    # Local read-only projection. The HTTP client doesn't expose close actors.
    return command(str(HOME / "services/beads-hub/bin/bd"), "sql", query, "--json")


def hub(start):
    events = select(f"""SELECT issue_id, event_type, actor, created_at,
        CASE WHEN event_type='label_removed' THEN old_value
             WHEN event_type='label_added' THEN new_value ELSE '' END AS label
        FROM events WHERE created_at < '{(start + WEEK).date()}'
        AND event_type IN ('claimed','closed','label_added','label_removed')
        AND issue_id IN (SELECT issue_id FROM events WHERE event_type IN ('claimed','closed')
            AND created_at >= '{start.date()}' AND created_at < '{(start + WEEK).date()}')
        ORDER BY created_at, event_type DESC""")
    bugs = select(f"""SELECT created_at, title, description, external_ref FROM issues
        WHERE issue_type='bug' AND created_at >= '{start.date()}'
        AND created_at < '{(start + 2 * WEEK).date()}'""")
    return events, bugs


def closes(events, start):
    # Queue wait per label, dispatch included, is flow()'s alone.
    closures = {}
    for event in events:
        at = timestamp(event["created_at"])
        if event["event_type"] == "closed" and start <= at < start + WEEK:
            closures[event["issue_id"]] = event["actor"]
    # Machine-only historical actors cannot distinguish an agent from a person.
    return dict(shell_closes=sum("/shell/" in a for a in closures.values()),
                unclassified_closes=sum("/" not in a for a in closures.values()))


def outcomes(repo, prs, commits, bugs):
    counts = dict(merged=len(prs), direct_user_merges=0, no_human_review=0,
                  unknown_review=0, reverted=0, linked_bug=0, either=0)
    reverts = [(timestamp(c["committer"]["date"]), c["message"]) for c in commits
               if re.search(r"(?im)^(?:revert\b|this reverts commit )", c["message"])]
    reports = [(timestamp(b["created_at"]), "\n".join(b.get(k) or "" for k in
                ("title", "description", "external_ref"))) for b in bugs]
    for pr in prs:
        at = timestamp(pr["mergedAt"])
        if not pr["autoMergeRequest"] and (pr["mergedBy"] or {}).get("__typename") == "User":
            counts["direct_user_merges"] += 1
        authors = {(r["author"] or {}).get("__typename") for r in pr["reviews"]["nodes"]
                   if r["submittedAt"] and timestamp(r["submittedAt"]) <= at}
        if "User" in authors:
            continue
        if authors - {"Bot"}:
            counts["unknown_review"] += 1
            continue
        counts["no_human_review"] += 1
        number = pr["number"]
        sha = pr["mergeCommit"]["oid"]
        ref = rf"(?<![\w.-]){re.escape(repo)}(?:/pull/|#){number}\b|\b{sha}\b"
        reverted = any(at < date <= at + WEEK and re.search(
            rf"{ref}|(?<![\w/.-])#{number}\b", msg, re.I) for date, msg in reverts)
        bug = any(at < date <= at + WEEK and re.search(ref, msg, re.I) for date, msg in reports)
        counts["reverted"] += reverted
        counts["linked_bug"] += bug
        counts["either"] += reverted or bug
    return counts


def collect(start):
    repos = load_config(CONFIG)["pr_repos"]
    events, bugs = hub(start)
    return dict(**closes(events, start),
                repos={repo: outcomes(repo, *github(repo, start), bugs) for repo in repos})


def record(path, now):
    latest = (now - timedelta(days=now.weekday()) - 2 * WEEK).replace(
        hour=0, minute=0, second=0, microsecond=0)
    with path.open("a+") as stream:
        fcntl.flock(stream, fcntl.LOCK_EX)
        stream.seek(0)
        start = latest
        for line in stream:
            start = timestamp(json.loads(line)["week"] + "T00:00:00Z") + WEEK
        while start <= latest:
            row = dict(week=str(start.date()), **collect(start))
            stream.write(json.dumps(row) + "\n")
            stream.flush()
            start += WEEK


BASELINE = 4 * WEEK
SLOWER = 2       # this week against the four before
MIN_HOURS = 1    # ignore slowdowns smaller than this
MIN_DONE = 10    # per window, so one odd task cannot raise an alarm


def flow(rows, now):
    """Median hours from created to claimed (wait) and to closed (total), per
    label, for this week and the four before. Any process kept as beads is
    measured once its beads carry a label; repo labels say where, not what."""
    recent, start = now - WEEK, now - WEEK - BASELINE
    windows = {}
    for row in rows:
        closed = timestamp(row["closed_at"])
        label = "gates" if row["issue_type"] == "gate" else row.get("label") or ""
        if closed < start or closed >= now or not label or label.startswith("repo:"):
            continue
        window = "week" if closed >= recent else "before"
        windows.setdefault(label, {}).setdefault(window, {})[row["id"]] = row
    hours = lambda a, b: (timestamp(b) - timestamp(a)).total_seconds() / 3600
    stats = {}
    for label, spans in windows.items():
        for window, items in spans.items():
            waits = [hours(i["created_at"], i["started_at"]) for i in items.values() if i.get("started_at")]
            works = [hours(i["started_at"], i["closed_at"]) for i in items.values() if i.get("started_at")]
            totals = [hours(i["created_at"], i["closed_at"]) for i in items.values()]
            stats.setdefault(label, {})[window] = dict(
                done=len(items), wait=median(waits) if waits else None,
                work=median(works) if works else None, total=median(totals))
    return stats


def slowdowns(stats):
    found = []
    for label, spans in sorted(stats.items()):
        week, before = spans.get("week"), spans.get("before")
        if not week or not before or min(week["done"], before["done"]) < MIN_DONE:
            continue
        for metric in ("wait", "total"):
            now_h, then_h = week[metric], before[metric]
            if now_h is None or then_h is None:
                continue
            if now_h >= SLOWER * then_h and now_h - then_h >= MIN_HOURS:
                found.append(dict(label=label, metric=metric, week=week, before=before))
    return found


def bottleneck(stats):
    """The label whose beads wait longest before anyone starts them, when that
    wait is at least an hour and outweighs the work itself: a steady queue a
    week-on-week comparison never flags."""
    best = None
    for label, spans in sorted(stats.items()):
        week = spans.get("week")
        if not week or week["done"] < MIN_DONE or week["wait"] is None or week["work"] is None:
            continue
        if week["wait"] >= MIN_HOURS and week["wait"] >= SLOWER * week["work"]:
            if not best or week["wait"] * week["done"] > best[1]["wait"] * best[1]["done"]:
                best = (label, week)
    return best


def measure(now):
    since = (now - WEEK - BASELINE).strftime("%Y-%m-%d")
    rows = select(f"""SELECT i.id, i.issue_type, i.created_at, i.started_at, i.closed_at, l.label
        FROM issues i LEFT JOIN labels l ON l.issue_id = i.id
        WHERE i.status = 'closed' AND i.closed_at >= '{since}'""")
    return dict(as_of=now.isoformat(), labels=flow(rows, now))


def file_slowdowns(now, apply=True):
    stats = measure(now)["labels"]
    for hit in slowdowns(stats):
        ref = f"flow:{hit['label']}:{hit['metric']}"
        if select(f"SELECT id FROM issues WHERE external_ref = '{ref}' AND status != 'closed'"):
            continue
        week, before, metric = hit["week"], hit["before"], hit["metric"]
        span = "created to claimed" if metric == "wait" else "created to closed"
        title = f"Flow: {hit['label']} {metric} rose to {week[metric]:.1f}h from {before[metric]:.1f}h"
        if not apply:
            print(title)
            continue
        command("bdh", "create", title, "--type", "task", "--priority", "2",
                "--external-ref", ref, "--labels", "ops,dispatch,repo:beads-hub",
                "-d", f"Median {span} for beads labelled {hit['label']}: {week[metric]:.1f}h over "
                      f"{week['done']} closed this week, against {before[metric]:.1f}h over "
                      f"{before['done']} in the four weeks before (ops/weekly.py flow). "
                      "Find where the time goes and fix the cause.",
                "--acceptance", "The cause is fixed or recorded, and the next weekly flow "
                                "check shows the median back within twice its baseline.",
                "--json")
    found = bottleneck(stats)
    if found and not select("SELECT id FROM issues WHERE external_ref LIKE 'flow:bottleneck:%' "
                            "AND status != 'closed'"):
        label, week = found
        title = (f"Flow bottleneck: {label} waits {week['wait']:.1f}h to start, "
                 f"then takes {week['work']:.1f}h of work")
        if not apply:
            print(title)
            return
        command("bdh", "create", title, "--type", "task", "--priority", "2",
                "--external-ref", f"flow:bottleneck:{label}", "--labels", "ops,dispatch,repo:beads-hub",
                "-d", f"Of {week['done']} beads labelled {label} closed this week, the median waited "
                      f"{week['wait']:.1f}h from created to claimed and took {week['work']:.1f}h from "
                      "claimed to closed (ops/weekly.py bottleneck). Waiting, not work, is where the "
                      "time goes. Find why they are not picked up sooner and fix the cause.",
                "--acceptance", "The cause is fixed or recorded, and a later run names a "
                                "different bottleneck or none.",
                "--json")


ATTENTION_RISE = 1.25  # the owner's hours should fall; flag a quarter more


def attention(rows, owner_events, now):
    """Mean daily owner hours and prompts, this week and the four before, from
    ops/attention.py rows (one per machine and day) and the owner's own hub writes.
    Machines overlap in time, so a day's hours are its busiest machine's."""
    latest = {}
    for row in rows:
        latest[(row["day"], row.get("machine", ""))] = row
    per_day = {}
    for (day, _), row in latest.items():
        d = per_day.setdefault(day, dict(hours=0.0, prompts=0, hub=0))
        d["hours"] = max(d["hours"], row.get("active_hours", 0))
        d["prompts"] += row.get("prompts", 0)
    for event in owner_events:
        per_day.setdefault(event["day"], dict(hours=0.0, prompts=0, hub=0))["hub"] += event["n"]
    windows = {}
    for day, d in per_day.items():
        at = timestamp(day + "T00:00:00Z")
        if now - WEEK <= at < now:
            windows.setdefault("week", []).append(d)
        elif now - WEEK - BASELINE <= at < now - WEEK:
            windows.setdefault("before", []).append(d)
    mean = lambda ds, k: sum(d[k] for d in ds) / len(ds)
    return {w: dict(days=len(ds), hours=mean(ds, "hours"), prompts=mean(ds, "prompts"), hub=mean(ds, "hub"))
            for w, ds in windows.items()}


def file_attention(now, apply=True):
    path = STATE / "attention.jsonl"
    rows = [json.loads(line) for line in path.read_text().splitlines() if line.strip()] if path.exists() else []
    since = (now - WEEK - BASELINE).strftime("%Y-%m-%d")
    # One per owner act: a release on the owner page, a gate answered in Telegram.
    events = select(f"""SELECT DATE_FORMAT(created_at, '%Y-%m-%d') AS day, COUNT(*) AS n
        FROM events WHERE created_at >= '{since}'
        AND ((actor = 'owner/admin' AND event_type = 'updated')
             OR (actor = 'inbox' AND event_type = 'closed'))
        GROUP BY DATE_FORMAT(created_at, '%Y-%m-%d')""")
    stats = attention(rows, events, now)
    week, before = stats.get("week"), stats.get("before")
    if not week or not before or week["days"] < 5 or before["days"] < 14:
        return
    if week["hours"] < ATTENTION_RISE * before["hours"] or week["hours"] - before["hours"] < MIN_HOURS:
        return
    if select("SELECT id FROM issues WHERE external_ref = 'attention:owner' AND status != 'closed'"):
        return
    title = f"Owner attention rose to {week['hours']:.1f}h a day from {before['hours']:.1f}h"
    if not apply:
        print(title)
        return
    command("bdh", "create", title, "--type", "task", "--priority", "2",
            "--external-ref", "attention:owner", "--labels", "ops,dispatch,repo:beads-hub",
            "-d", f"This week the owner averaged {week['hours']:.1f} active hours and {week['prompts']:.0f} "
                  f"typed prompts a day, plus {week['hub']:.1f} owner-page or gate writes, against "
                  f"{before['hours']:.1f}h, {before['prompts']:.0f} and {before['hub']:.1f} in the four weeks "
                  "before (ops/weekly.py attention). Find what pulled the owner in: corrections, questions "
                  "an agent could have answered, gates. Fix the most frequent cause at its source.",
            "--acceptance", "The leading cause is fixed or recorded, and a later week's mean is "
                            "back under 1.25x its baseline.",
            "--json")


def run(now):
    mode = load_config(CONFIG).get("flow_mode", "dispatch")
    if mode == "measure":
        # Publish independently of GitHub evidence collection, even if it fails.
        with tempfile.TemporaryDirectory(dir=STATE) as folder:
            snapshot = Path(folder) / "flow.json"
            snapshot.write_text(json.dumps(measure(now)) + "\n")
            snapshot.chmod(0o600)
            snapshot.replace(STATE / "flow.json")
    elif mode != "dispatch":
        raise ValueError("ops.json flow_mode must be measure or dispatch")
    record(STATE / "weekly.jsonl", now)
    if mode == "dispatch":
        file_slowdowns(now)
    file_attention(now)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--flow", action="store_true",
                        help="Print current Flow medians in hours as JSON without writing files or creating tasks.")
    now = datetime.now(timezone.utc)
    if parser.parse_args().flow:
        print(json.dumps(measure(now)))
    else:
        run(now)
