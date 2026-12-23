"""One private JSON line per mature Monday UTC cohort: merge follow-up evidence and CI
signal episodes (red time, detection, fix holds). See docs/weekly.md."""
from datetime import datetime, timedelta, timezone
import argparse
import fcntl
import json
import re

import flow
from sync import CONFIG, FAILURES, HOME, command, hub_repository, job_groups, load_config, run_jobs, workflow_file

WEEK = timedelta(days=7)
STATE = HOME / ".local/state/beads-hub"
QUERY = """
query($q:String!, $endCursor:String) {
  search(query:$q,type:ISSUE,first:50,after:$endCursor) {
    issueCount pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest {
      number mergedAt
      mergeCommit { oid }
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
            or len(prs) != pages[0]["data"]["search"]["issueCount"]):
        raise ValueError(f"Incomplete GitHub search for {repo}")
    url = (f"repos/{repo}/commits?per_page=100&since={start.date()}T00:00:00Z"
           f"&until={(end + WEEK).date()}T00:00:00Z")
    commits = command("gh", "api", "--paginate", "--slurp", url)
    return prs, [item["commit"] for page in commits for item in page]


def select(query):
    # Local read-only projection. The HTTP client doesn't expose close actors.
    return command(str(HOME / "services/beads-hub/bin/bd"), "sql", query, "--json")


def hub(start):
    return select(f"""SELECT created_at, title, description, external_ref FROM issues
        WHERE issue_type='bug' AND created_at >= '{start.date()}'
        AND created_at < '{(start + 2 * WEEK).date()}'""")


def outcomes(repo, prs, commits, bugs):
    counts = dict(merged=len(prs), reverted=0, linked_bug=0, either=0)
    reverts = [(timestamp(c["committer"]["date"]), c["message"]) for c in commits
               if re.search(r"(?im)^(?:revert\b|this reverts commit )", c["message"])]
    reports = [(timestamp(b["created_at"]), "\n".join(b.get(k) or "" for k in
                ("title", "description", "external_ref"))) for b in bugs]
    for pr in prs:
        at = timestamp(pr["mergedAt"])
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
    bugs = hub(start)
    return dict(signals=signals(start),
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


BASELINE = 4 * WEEK  # attention's comparison window
MIN_HOURS = 1        # attention: ignore rises smaller than this
RED_ALARM = 48       # hours red, with no open bead, before one task is filed
LOOKBACK = 5 * WEEK  # run history per workflow: the oldest mature week plus a streak start
RUN_LIMIT = 1000     # gh run list's cap; a busier workflow loses its oldest runs, never its newest
DETECT = timedelta(hours=1)
HOLD = WEEK          # a fix holds if the workflow is not red again within this
SIGNAL_EVENTS = {"schedule", "push", "workflow_dispatch"}
RUN_FIELDS = "databaseId,conclusion,createdAt,event,headBranch,displayTitle,url"


def watched(config):
    return {w: (config.get("workflow_modes") or {}).get(w) for w in config["workflows"]}


def counted(run, mode):
    """Count schedules, pushes and dispatches on main. Workflow modes only
    count dispatches with a matching title.
    A success whose title carries held_suffix is a budget hold: not red, not green."""
    if run["headBranch"] != "main" or run["conclusion"] not in FAILURES | {"success"}:
        return False
    title = (run.get("displayTitle") or "").casefold()
    held = ((mode or {}).get("held_suffix") or "").casefold()
    if held and run["conclusion"] == "success" and title.endswith(held):
        return False
    if mode:
        return run["event"] == "workflow_dispatch" and title in {t.casefold() for t in mode["titles"]}
    return run["event"] in SIGNAL_EVENTS


def episodes(runs, mode=None, *, jobs_for=lambda run: run["jobs"]):
    """Track unresolved job groups and their last appearance across counted runs."""
    found, current = [], None
    pending = {}
    for run in sorted((r for r in runs if counted(r, mode)), key=lambda r: r["createdAt"]):
        green = run["conclusion"] == "success"
        if green and not current:
            continue
        at = timestamp(run["createdAt"])
        groups = job_groups(jobs_for(run))
        for name, jobs in groups.items():
            if all(job["conclusion"] == "success" for job in jobs):
                pending.pop(name, None)
            elif name in pending or (not green and any(job["conclusion"] in FAILURES for job in jobs)):
                pending[name] = at
        if green:
            # Retire missing groups only on green. Skips above refresh last seen.
            pending = {name: seen for name, seen in pending.items() if at - seen < WEEK}
            if not pending:
                current["end"] = at
                found.append(current)
                current = None
        elif current:
            current["runs"] += 1
        else:
            current = dict(start=at, end=None, runs=1)
    return found + ([current] if current else [])


def overlap(episode, begin, end):
    stop = min(episode["end"] or end, end)
    return max(0.0, (stop - max(episode["start"], begin)).total_seconds() / 3600)


def red_now(eps, now):
    last = eps[-1] if eps else None
    if not last or last["end"]:
        return None
    return dict(since=last["start"].isoformat(), runs=last["runs"],
                hours=round((now - last["start"]).total_seconds() / 3600, 1))


def beads(repo, since):
    return select(f"""SELECT id, external_ref, status, created_at, closed_at FROM issues
        WHERE external_ref LIKE 'github:{repo}:%' AND (closed_at IS NULL OR closed_at >= '{since.date()}')""")


def history(config, now):
    """{workflow: episodes} for the watched workflows, and the repo's active
    workflows that nothing watches."""
    repo, modes = config["workflow_repo"], watched(config)
    since = (now - LOOKBACK).date()
    found = {w: episodes(command("gh", "run", "list", "-R", repo, "-w", workflow_file(w, modes),
                                 "-s", "completed", "--created", f">={since}", "-L", str(RUN_LIMIT),
                                 "--json", RUN_FIELDS), mode,
                         jobs_for=lambda run: run_jobs(repo, run["databaseId"], command))
             for w, mode in modes.items()}
    files = {workflow_file(w, modes) for w in modes}
    listed = command("gh", "workflow", "list", "-R", repo, "--json", "name,path,state")
    # TODO: worker yield (publish/verified/blocked) needs dispatch outcomes the hub
    # does not store; add it once dispatch writes them somewhere this job can read.
    return found, sorted(w["name"] for w in listed
                         if w["state"] == "active" and w["path"].rsplit("/", 1)[-1] not in files)


def signals(start, now=None):
    """One week's evidence from external signals only; closing or relabelling a
    bead cannot move red time, and beads are joined by external_ref."""
    config = load_config(CONFIG)
    repo, end = config["workflow_repo"], start + WEEK
    found, unwatched = history(config, now or datetime.now(timezone.utc))
    rows = beads(repo, start - HOLD)
    out, started, covered, closed, held = {}, 0, 0, 0, 0
    for workflow, eps in found.items():
        prefix = f"github:{repo}:{workflow}:"
        mine = [b for b in rows if (b["external_ref"] or "").startswith(prefix)]
        week = [e for e in eps if start <= e["start"] < end]
        for e in week:
            e["bead"] = any(timestamp(b["created_at"]) <= e["start"] + DETECT
                            and (not b["closed_at"] or timestamp(b["closed_at"]) >= e["start"]) for b in mine)
        shut = [timestamp(b["closed_at"]) for b in mine
                if b["closed_at"] and start <= timestamp(b["closed_at"]) < end]
        recurred = sum(any(e["start"] <= at + HOLD and (not e["end"] or e["end"] > at) for e in eps)
                       for at in shut)
        started, covered = started + len(week), covered + sum(e["bead"] for e in week)
        closed, held = closed + len(shut), held + len(shut) - recurred
        out[workflow] = dict(
            red_hours=round(sum(overlap(e, start, end) for e in eps), 1),
            episodes=[dict(first_red=e["start"].isoformat(), next_green=e["end"] and e["end"].isoformat(),
                           red_runs=e["runs"], bead=e["bead"]) for e in week],
            closed=len(shut), held=len(shut) - recurred)
    return dict(workflows=out, episodes=started, detected=covered, closed=closed, held=held,
                unwatched=unwatched)


def current(now):
    config = load_config(CONFIG)
    found, unwatched = history(config, now)
    return dict(as_of=now.isoformat(), unwatched=unwatched,
                red={w: r for w, eps in found.items() if (r := red_now(eps, now))})


def alarm_labels():
    return "ops,dispatch,repo:" + hub_repository(load_config(CONFIG)).rsplit("/", 1)[-1]


def file_red(now, apply=True):
    """At most one task per workflow red for RED_ALARM hours with no open bead."""
    repo = load_config(CONFIG)["workflow_repo"]
    for workflow, red in current(now)["red"].items():
        ref = f"signal:red:{repo}:{workflow}"
        if red["hours"] < RED_ALARM or select(
                f"""SELECT id FROM issues WHERE status != 'closed' AND
                (external_ref = '{ref}' OR external_ref LIKE 'github:{repo}:{workflow}:%')"""):
            continue
        title = f"{workflow} red for {red['hours']:.0f}h ({red['runs']} runs) with no open bead"
        if not apply:
            print(title)
            continue
        command("bdh", "create", title, "--type", "task", "--priority", "2",
                "--external-ref", ref, "--labels", alarm_labels(),
                "-d", f"{workflow} in {repo} has an unresolved failure since "
                      f"{red['since']} and no open bead tracks it (ops/weekly.py signals).",
                "--acceptance", "Verify recovery of the failed jobs on main and ensure the cause is "
                                "fixed or recorded.",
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
    # One per owner act: a release on the owner page, a gate answered.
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
            "--external-ref", "attention:owner", "--labels", alarm_labels(),
            "-d", f"This week the owner averaged {week['hours']:.1f} active hours and {week['prompts']:.0f} "
                  f"typed prompts a day, plus {week['hub']:.1f} owner-page or gate writes, against "
                  f"{before['hours']:.1f}h, {before['prompts']:.0f} and {before['hub']:.1f} in the four weeks "
                  "before (ops/weekly.py attention). Find what pulled the owner in: corrections, questions "
                  "an agent could have answered, gates. Fix the most frequent cause at its source.",
            "--acceptance", "The leading cause is fixed or recorded, and a later week's mean is "
                            "back under 1.25x its baseline.",
            "--json")


def run(now):
    record(STATE / "weekly.jsonl", now)
    file_red(now)
    file_attention(now)
    flow.daily(now)  # last: a fault here fails the unit without stopping the work above


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--signals", action="store_true",
                        help="Print workflows red now and unwatched workflows as JSON without writing files or creating tasks.")
    now = datetime.now(timezone.utc)
    if parser.parse_args().signals:
        print(json.dumps(current(now)))
    else:
        run(now)
