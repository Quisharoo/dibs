"""How long each bead spends waiting, claimed, blocked and deferred: one kept record
per bead and a report over them. Measurement only, it files nothing. See docs/weekly.md."""
from collections import Counter
from datetime import datetime, timedelta, timezone
import argparse
import json
import os
import random
import sys
import tempfile

from sync import HOME, command

RECORDS = HOME / ".local/state/beads-hub/flow.jsonl"
STAGE = {"open": "waiting", "in_progress": "claimed", "blocked": "blocked", "deferred": "deferred"}
STAGES = tuple(STAGE.values())
AFTER = {"claimed": "in_progress", "unclaimed": "open", "lease_reclaimed": "open",
         "reopened": "open", "closed": "closed"}
# Several events can share a second; this is the order one write or a quick agent makes them.
ORDER = ("created", "reopened", "claimed", "status_changed", "unclaimed", "lease_reclaimed", "closed")
BATCH = 25      # history lookups per query: two to five seconds, and the client gives up at about ten
SETTLE = 5      # seconds a write may take to reach history after its event
MIN_P50 = 10    # fewer closed beads than this print no median
MIN_P90 = 30    # nor a p90 below this: it would rest on two or three beads
AUDIT = 50      # random moments checked against history on every refresh
CONTAINERS = {"gate", "epic"}  # a question to the owner and a parent, not a piece of work


def timestamp(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def select(query):
    # Local read-only projection, like weekly.py.
    return command(str(HOME / "services/beads-hub/bin/bd"), "sql", query, "--json")


def states_at(moments):
    """{(id, at): status} from Dolt history, for {(id, at): when to read it}.
    status_changed events carry no values and a bead can be created deferred, so
    only history knows these."""
    found, moments = {}, sorted(moments.items(), key=lambda m: m[1])
    # One query at a time: the hub answers three at once no sooner, and each nears the timeout.
    for i in range(0, len(moments), BATCH):
        query = " UNION ALL ".join(
            f"SELECT id, '{at}' AS at, status FROM issues AS OF "
            f"TIMESTAMP('{when:%Y-%m-%d %H:%M:%S}') WHERE id = '{bead}'"  # no brackets: Dolt refuses a lone bracketed SELECT
            for (bead, at), when in moments[i:i + BATCH])
        try:
            rows = select(query)
        except RuntimeError:
            if not found:
                raise
            # Keep what was read. The rest stay unreconciled and the next run asks again.
            print(f"flow: history read stopped after {i} of {len(moments)}", file=sys.stderr)
            break
        found.update({(r["id"], r["at"]): r["status"] for r in rows})
    return found


def in_order(events):
    return sorted(events, key=lambda e: (e["created_at"], ORDER.index(e["event_type"])))


def unknown(issue, events):
    """{(id, at): when to read} for the moments only history can answer.
    Read SETTLE seconds on, so a slow write is not missed and the old status taken
    for the new, but no later than this bead's next event, whose write is not in yet."""
    events = in_order(events)
    ask = {e["created_at"] for e in events if e["event_type"] == "status_changed" and not e.get("new_value")}
    if events and events[0]["event_type"] == "created":
        # Only an open bead can be claimed, so a first claim says it was created open.
        after = events[1]["event_type"] if len(events) > 1 else None
        if after != "claimed" and not (after is None and issue["status"] == "open"):
            ask.add(events[0]["created_at"])
    times = sorted({e["created_at"] for e in events})
    following = dict(zip(times, times[1:]))
    when = {}
    for at in ask:
        settled = timestamp(at) + timedelta(seconds=SETTLE)
        if at in following:
            settled = min(settled, timestamp(following[at]))
        when[issue["id"], at] = settled
    return when


def steps(events, known):
    """[[at, status], ...] with repeats dropped. None marks a status history lacks."""
    path = []
    for event in in_order(events):
        at, kind = event["created_at"], event["event_type"]
        status = AFTER.get(kind) or event.get("new_value") or known.get(
            (event["issue_id"], at), "open" if kind == "created" else None)
        if path and path[-1][0] == at:
            path[-1][1] = status
        elif not path or path[-1][1] != status:
            path.append([at, status])
    return path


def hours(path, until):
    """Hours per stage up to `until`. Time between a close and a reopen is `closed`."""
    spent = dict.fromkeys((*STAGES, "closed"), 0.0)
    ends = [at for at, _ in path[1:]] + [until]
    for (at, status), end in zip(path, ends):
        spent[STAGE.get(status, "closed")] += (timestamp(end) - timestamp(at)).total_seconds() / 3600
    return spent


def record(issue, events, labels, known, now):
    path = steps(events, known)
    # The rebuilt path must start when the bead did and end where it is now.
    asked = unknown(issue, events)
    ok = bool(path) and asked.keys() <= known.keys() and None not in [s for _, s in path] and path[-1][1] == issue["status"] \
        and abs((timestamp(path[0][0]) - timestamp(issue["created_at"])).total_seconds()) <= 60 \
        and (issue["status"] != "closed" or not issue.get("closed_at")
             or abs((timestamp(path[-1][0]) - timestamp(issue["closed_at"])).total_seconds()) <= 60)
    kinds = Counter(e["event_type"] for e in events)
    done = path[-1][0] if ok and issue["status"] == "closed" else None
    return dict(id=issue["id"], type=issue["issue_type"], priority=issue["priority"], labels=sorted(labels),
                status=issue["status"], created=issue["created_at"], closed=done, ok=ok, steps=path,
                history={at: known.get((bead, at)) for bead, at in sorted(asked)},
                claims=kinds["claimed"], reclaims=kinds["lease_reclaimed"], reopens=kinds["reopened"],
                hours={k: round(v, 3) for k, v in hours(path, done or now.isoformat()).items()} if ok else None)


def load(path=RECORDS):
    return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []


def collect(now, before=()):
    """Records for every bead. Statuses already read from history are reused from
    `before`, so a daily run looks up only new moments."""
    # Events first: a bead that changes between the queries fails its check until the next run.
    events = select("""SELECT issue_id, event_type, created_at,
        CASE WHEN event_type = 'status_changed' THEN new_value ELSE '' END AS new_value
        FROM events WHERE event_type IN ('created','claimed','unclaimed','lease_reclaimed',
            'reopened','status_changed','closed')""")
    issues = select("SELECT id, issue_type, priority, status, created_at, closed_at FROM issues")
    tags = {}
    for row in select("SELECT issue_id, label FROM labels"):
        tags.setdefault(row["issue_id"], []).append(row["label"])
    mine = {i["id"]: [] for i in issues}
    for event in events:
        if event["issue_id"] in mine:
            mine[event["issue_id"]].append(event)
    # A record that was complete and still disagreed with the hub is asked again from scratch.
    known = {(r["id"], at): status for r in before if r["ok"] or None in r["history"].values()
             for at, status in r["history"].items() if status}
    needed = {}
    for issue in issues:
        needed.update(unknown(issue, mine[issue["id"]]))
    # A moment still ahead would answer with today's status: leave that bead for the next run.
    known.update(states_at({m: when for m, when in needed.items() if m not in known and when <= now}))
    return [record(i, mine[i["id"]], tags.get(i["id"], []), known, now) for i in issues]


def save(records, path=RECORDS):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(dir=path.parent)  # private (0600), and replaced whole
    try:
        with os.fdopen(fd, "w") as stream:
            stream.writelines(json.dumps(r) + "\n" for r in records)
        os.replace(name, path)
    except BaseException:
        os.unlink(name)
        raise


def percentile(values, share):
    values = sorted(values)
    at = (len(values) - 1) * share
    low = int(at)
    high = min(low + 1, len(values) - 1)
    return values[low] + (values[high] - values[low]) * (at - low)


def started(r):
    # By status, not claim events: a bead can be set in_progress without a claim.
    return any(status == "in_progress" for _, status in r["steps"])


def total(r):
    return sum(r["hours"][s] for s in STAGES)


def spread(rows):
    """What closed, and how long it took. `burst` is the most closed in any one
    clock hour: near n, the group is one batch and its percentiles describe that batch."""
    row = dict(n=len(rows), unstarted=sum(not started(r) for r in rows),
               burst=max(Counter(r["closed"][:13] for r in rows).values(), default=0),
               blocked=sum(r["hours"]["blocked"] > 0 for r in rows),
               deferred=sum(r["hours"]["deferred"] > 0 for r in rows))
    for name, share, least in (("p50", .5, MIN_P50), ("p90", .9, MIN_P90)):
        if len(rows) >= least:
            row[name] = {key: round(percentile([total(r) if key == "total" else r["hours"][key] for r in rows], share), 2)
                         for key in ("total", "waiting", "claimed")}
    return row


def monday(at):
    return str((at - timedelta(days=at.weekday())).date())


def cohort(rows, now):
    """Of the beads created in one week, how many ever closed. Closed-bead times
    cannot see work that never finishes, so this counts from creation. A share is
    given only once every bead in the week has had that long."""
    ages = [(now - timestamp(r["created"])).total_seconds() / 86400 for r in rows]
    took = [(timestamp(r["closed"]) - timestamp(r["created"])).total_seconds() / 86400
            if r["closed"] else None for r in rows]
    row = dict(created=len(rows), open=sum(t is None for t in took))
    for days in (1, 7):
        if min(ages) >= days:
            row[f"within_{days}d"] = round(100 * sum(t is not None and t <= days for t in took) / len(rows))
    return row


def look(work, now, most=5):
    """The extreme beads by each measure, as places to start reading. Being listed
    is a fact about the hours or counts, not a finding that something is wrong."""
    def top(rows, value):
        return [dict(id=r["id"], priority=r["priority"], status=r["status"], value=round(value(r), 1))
                for r in sorted(rows, key=lambda r: (-value(r), r["id"]))[:most] if value(r) > 0]
    live = [r for r in work if not r["closed"]]
    return {
        "open P0/P1 by age in days": top([r for r in live if r["priority"] <= 1],
                                         lambda r: (now - timestamp(r["created"])).total_seconds() / 86400),
        "most hours blocked": top(work, lambda r: r["hours"]["blocked"]),
        "most claims lost to an expired lease": top(work, lambda r: r["reclaims"]),
        "reopened most": top(work, lambda r: r["reopens"]),
        "most hours claimed": top(work, lambda r: r["hours"]["claimed"])}


def report(records, now, days=28, label=None):
    chosen = [r for r in records if not label or label in r["labels"]]
    good = [r for r in chosen if r["ok"]]
    work = [r for r in good if r["type"] not in CONTAINERS]
    since = now - timedelta(days=days)
    recent = [r for r in good if r["closed"] and timestamp(r["closed"]) >= since]
    recent_work = [r for r in recent if r["type"] not in CONTAINERS]
    first = min((r["created"] for r in good), default=None)

    def group(rows, keys, measure=spread):
        found = {}
        for r in rows:
            for key in keys(r):
                found.setdefault(key, []).append(r)
        return {k: measure(v) for k, v in sorted(found.items(), key=lambda kv: (-len(kv[1]), kv[0]))}

    def projects(r):
        return [tag[5:] for tag in r["labels"] if tag.startswith("repo:")] or ["(no project)"]
    created = group(work, lambda r: [monday(timestamp(r["created"]))], lambda v: cohort(v, now))
    closed = group([r for r in work if r["closed"]], lambda r: [monday(timestamp(r["closed"]))])
    live = [r for r in work if not r["closed"]]

    def age(rows):
        spans = [(now - timestamp(r["created"])).total_seconds() / 86400 for r in rows]
        row = dict(n=len(rows), oldest=round(max(spans), 1), **Counter(STAGE[r["status"]] for r in rows))
        return row if len(rows) < MIN_P50 else dict(row, p50=round(percentile(spans, .5), 1))
    return dict(
        as_of=now.isoformat(), label=label, days=days, history_from=first, beads=len(chosen),
        unreconciled=[r["id"] for r in chosen if not r["ok"]],
        partial_weeks=sorted({monday(now)} | ({monday(timestamp(first))} if first else set())),
        closed=closed, created=created,
        project=group(recent_work, projects), started=group(
            recent_work, lambda r: ["was in progress" if started(r) else "never in progress"]),
        priority=group(recent_work, lambda r: [f"P{r['priority']}"]), type=group(recent, lambda r: [r["type"]]),
        tag=group(recent_work, lambda r: [t for t in r["labels"] if not t.startswith("repo:")]),
        open_project=group(live, projects, age), open_priority=group(live, lambda r: [f"P{r['priority']}"], age),
        look=look(work, now))


NOTES = """How to read this
- total = waiting + claimed + blocked + deferred, for closed beads. Closed beads cannot show work that never
  finishes: read it beside "By week created" and "Open now".
- waiting includes waiting on a dependency. claimed is a claim being held, not proof of activity.
- closed means closed for any reason, duplicates and cancelled work included. Test beads count too.
- nostart: closed without ever being in progress. Why is not recorded here.
- burst: most closed in one clock hour. Near n, the row describes one batch.
- blkd, dfrd: how many were ever in that status. Percentiles of different stages do not add up.
- A row's beads differ from another row's in kind and age, so a gap between rows is a question, not a ranking.
- Priority, type, project and label are today's. Review time is not recorded. Nothing here explains a cause."""


def text(data):
    out = [f"Flow{' for ' + data['label'] if data['label'] else ''}, {data['as_of'][:16]} UTC. History from "
           f"{(data['history_from'] or 'never')[:10]}.",
           f"{data['beads']} beads; {len(data['unreconciled'])} could not be rebuilt to match the hub, left out of every figure.",
           "* marks a part week. Gates and epics appear only under type."]
    if checked := data.get("audit"):
        out.append(f"Audit: rebuilt status compared with history at {checked['answered']} random moments, "
                   f"{len(checked['wrong'])} wrong.")
        if checked["wrong"] or checked["answered"] < checked["asked"]:
            out.insert(0, "DO NOT RELY ON THESE FIGURES: the audit failed. Wrong: "
                       f"{', '.join(checked['wrong']) or 'none'}. Unanswered: {checked['asked'] - checked['answered']}.\n")
    out.append("")

    def table(title, groups, columns, cap=None):
        out.append(title)
        out.append(f"{'':<27}" + "".join(f"{c:>{w}}" for c, w, _ in columns))
        shown = list(groups.items())[:cap]
        for name, row in shown:
            star = "*" if name in data["partial_weeks"] else ""
            out.append(f"{name[:25] + star:<27}" + "".join(
                f"{'-' if (v := get(row)) is None else v:>{w}}" for _, w, get in columns))
        if len(groups) > len(shown):
            out.append(f"({len(groups) - len(shown)} smaller groups not shown; --json has them)")
        out.append("")

    def pick(share, key):
        return lambda row: f"{row[share][key]:.1f}" if share in row else None
    times = [("closed", 7, lambda r: r["n"]), ("nostart", 8, lambda r: r["unstarted"]), ("burst", 7, lambda r: r["burst"]),
             ("blkd", 6, lambda r: r["blocked"]), ("dfrd", 6, lambda r: r["deferred"])]
    times += [(f"{k[:5]}{s[1:]}", 9, pick(s, k)) for k in ("total", "waiting", "claimed") for s in ("p50", "p90")]
    out.append(f"HOURS FOR CLOSED BEADS. No p50 under {MIN_P50} beads, no p90 under {MIN_P90}.")
    table("By week closed (Monday, UTC)", dict(sorted(data["closed"].items())), times)
    named = sum(r["n"] for r in data["started"].values())
    if bare := data["project"].get("(no project)", {}).get("n"):
        out.append(f"{bare} of the {named} beads below ({100 * bare / named:.0f}%) have no project label, so project "
                   "rows are a part of each project's work, not all of it.")
    for name in ("project", "started", "priority", "type", "tag"):
        table(f"By {name}, closed in the last {data['days']} days", data[name], times, 15)
    out.append("WHAT BECAME OF NEW WORK")
    table("By week created", dict(sorted(data["created"].items())), [
        ("new", 6, lambda r: r["created"]), ("still open", 12, lambda r: r["open"]),
        ("% closed 1d", 13, lambda r: r.get("within_1d")), ("% closed 7d", 13, lambda r: r.get("within_7d"))])
    out.append("OPEN NOW, age in days")
    ages = [("n", 6, lambda r: r["n"])] + [(s, 10, lambda r, s=s: r.get(s, 0)) for s in STAGES] + [
        ("p50", 8, lambda r: r.get("p50")), ("oldest", 8, lambda r: r["oldest"])]
    table("By project", data["open_project"], ages, 15)
    table("By priority", dict(sorted(data["open_priority"].items())), ages)
    out.append("WORTH OPENING. The extremes, not a verdict: `bdh show <id>`")
    for title, rows in data["look"].items():
        if rows:
            out.append(f"- {title}: " + ", ".join(
                f"{r['id']} P{r['priority']} {r['status']} ({r['value']:g})" for r in rows))
    return "\n".join([*out, "", NOTES])


def audit(records, now, pick=random):
    """Compare rebuilt statuses with Dolt history at moments the rebuild never read:
    half anywhere in a bead's life, half inside a claimed, blocked or deferred span.
    A disagreement also marks its record, so it leaves the figures and is asked again."""
    spans = [(r, timestamp(at), timestamp(end), status) for r in records if r["ok"]
             for (at, status), end in zip(r["steps"], [at for at, _ in r["steps"][1:]] + [now.isoformat()])]
    margin = timedelta(seconds=SETTLE)
    spans = [s for s in spans if s[2] - s[1] > 3 * margin]
    busy = [s for s in spans if s[3] not in ("open", "closed")]
    drawn = {}
    for pool, share in ((spans, AUDIT - AUDIT // 2), (busy, AUDIT // 2)):
        for r, start, end, status in pick.sample(pool, min(share, len(pool))):
            at = start + margin + (end - start - 2 * margin) * pick.random()
            drawn[r["id"], at.strftime("%Y-%m-%dT%H:%M:%SZ")] = (r, status)
    found = states_at({key: timestamp(key[1]) for key in drawn})
    wrong = sorted({key[0] for key, (_, status) in drawn.items() if key in found and found[key] != status})
    for r, _ in drawn.values():
        if r["id"] in wrong:
            r.update(ok=False, closed=None, hours=None)
    return dict(asked=len(drawn), answered=len(found), wrong=wrong)


def run(now, path=RECORDS):
    records = collect(now, load(path))
    checked = audit(records, now)
    save(records, path)
    return records, checked


def daily(now):
    _, checked = run(now)
    if checked["wrong"] or checked["answered"] < checked["asked"]:
        raise RuntimeError(f"flow audit failed: {json.dumps(checked)}")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--json", action="store_true", help="Print the report as JSON.")
    parser.add_argument("--days", type=int, default=28, help="Window for the tables of closed beads that are not by week.")
    parser.add_argument("--label", help="Only beads with this label, for one project: repo:NAME.")
    args, now = parser.parse_args(argv), datetime.now(timezone.utc)
    # Always refreshed and audited: a failed refresh prints an error, never yesterday's figures.
    records, checked = run(now)
    result = dict(report(records, now, args.days, args.label), audit=checked)
    print(json.dumps(result) if args.json else text(result))
    return 1 if checked["wrong"] or checked["answered"] < checked["asked"] else 0


if __name__ == "__main__":
    sys.exit(main())
