"""Keep common task searches usable on Beads HTTP backends without search."""
from datetime import datetime, timedelta, timezone
import json
import re
import subprocess
import sys


def filtered_list(args):
    command, *flags = args
    flags = [part for arg in flags for part in
             (["-n", arg[2:]] if re.fullmatch(r"-n\d+", arg) else [arg])]
    query = None
    titles = []
    limit = 50 if command == "search" else None
    output_json = "--json" in flags or "--json=true" in flags
    forwarded = ["list"]
    if command == "search":
        forwarded.append("--all")
        if flags and not flags[0].startswith("-"):
            query = flags.pop(0)
    i = 0
    while i < len(flags):
        flag, sep, value = flags[i].partition("=")
        if flag in ("--query", "--title", "--title-contains", "--limit", "-n"):
            if not sep:
                i += 1
                if i == len(flags):
                    return None
                value = flags[i]
            if flag == "--query":
                if command != "search" or query is not None:
                    return None
                query = value
            elif flag in ("--limit", "-n"):
                try:
                    limit = int(value)
                except ValueError:
                    return None
                if limit < 0:
                    return None
            else:
                titles.append(value.casefold())
        elif flag == "--status" and (value == "all" if sep else i + 1 < len(flags) and flags[i + 1] == "all"):
            forwarded.append("--all")
            i += not sep
        elif flag in ("--json", "--long", "--quiet", "-q"):
            if flag != "--json":
                return None  # Retain native formatting rather than imitate it.
        else:
            forwarded.append(flags[i])
        i += 1
    if command == "search" and not query:
        return None
    return forwarded + ["--limit=0", "--json"], query, titles, limit, output_json


def timestamp(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def age(now, value):
    if not value:
        return "unknown"
    try:
        seconds = max(0, int((now - timestamp(value)).total_seconds()))
    except (ValueError, TypeError, AttributeError):
        return "unknown"
    for unit, size in (("d", 86400), ("h", 3600), ("m", 60), ("s", 1)):
        if seconds >= size or size == 1:
            return f"{seconds // size}{unit}"


def lease_state(row, now):
    expiry = row.get("lease_expires_at")
    if not expiry:
        return "No lease"
    return "Expired" if timestamp(expiry) <= now else "Current"


def timing(row, now):
    parts = ["updated " + age(now, row.get("updated_at"))]
    if row["status"] == "in_progress":
        claim = (row.get("metadata") or {}).get("claimed_via")
        if isinstance(claim, dict) and claim.get("at") and claim.get("holder") == row.get("assignee"):
            parts.append("claimed " + age(now, claim["at"]))
        else:
            parts.append("started " + age(now, row.get("started_at")))
        expiry = row.get("lease_expires_at")
        if expiry:
            parts.append("lease renewed " + age(now, row.get("heartbeat_at")))
            if lease_state(row, now) == "Expired":
                parts.append("EXPIRED")
        else:
            parts.append("no lease")
    return "  [" + ", ".join(parts) + "]"


def annotate(binary, args, output, result=None):
    # Keep native tree ordering, parent lines, truncation notices and colours.
    if result is None:
        result = subprocess.run([binary, *args, "--json"], capture_output=True)
    if result.returncode:
        sys.stderr.buffer.write(result.stderr)
        return result.returncode
    now = datetime.now(timezone.utc)
    by_id = {row["id"]: timing(row, now) for row in json.loads(result.stdout) or []}
    for line in output.decode().splitlines():
        plain = re.sub(r"\x1b\[[0-9;]*m", "", line)
        match = re.search(r"\b[a-zA-Z0-9_]+-[a-zA-Z0-9.-]+\b", plain)
        print(line + (by_id.get(match[0], "") if match else ""))
    return 0


def stale(binary, args):
    import argparse
    parser = argparse.ArgumentParser(add_help=False, allow_abbrev=False)
    parser.add_argument("-d", "--days", type=int, default=30)
    parser.add_argument("-n", "--limit", type=int, default=50)
    parser.add_argument("-s", "--status")
    parser.add_argument("--json", nargs="?", const="true", choices=("true", "false"))
    options, flags = parser.parse_known_args(args)
    if not 0 <= options.days <= 365000 or options.limit < 0:
        parser.error("invalid days or limit")
    if options.status:
        flags.extend(["--status", options.status])
    result = subprocess.run([binary, "list", "--all", "--limit=0", "--json", *flags],
                            stdout=subprocess.PIPE)
    if result.returncode:
        return result.returncode
    now = datetime.now(timezone.utc)
    cutoff = now - timedelta(days=options.days)
    statuses = {options.status} if options.status else {"open", "in_progress"}
    rows = [row for row in json.loads(result.stdout) or []
            if row["status"] in statuses and timestamp(row["updated_at"]) < cutoff]
    rows.sort(key=lambda row: timestamp(row["updated_at"]))
    if options.limit:
        rows = rows[:options.limit]
    if options.json == "true":
        print(json.dumps(rows, indent=2))
    elif not rows:
        print("No stale issues.")
    else:
        for row in rows:
            print(f"{row['id']} [P{row['priority']}] [{row['status']}] {row['title']}" + timing(row, now))
    return 0


def area_labels(conventions):
    """The hub's own areas, in its order, from the `One area:` line of conventions.md."""
    line = re.search(r"^[-*\s]*One area:(.*)$", conventions, re.M)
    return re.findall(r"`([^`]+)`", line[1]) if line else []


def shipped(row):
    reason = row.get("close_reason") or ""
    return bool(re.search(r"\b(?:merged|deployed|fixed (?:in|by))\b", reason, re.I) and
                re.search(r"(?:#|/pull/|/merge_requests/|\b[PM]Rs?\s+(?:merged:\s*)?!?)\d+", reason, re.I))


def is_alert(row):
    # ops-sync and the weekly signals key the CI and PR tasks they raise. Clearing one is upkeep.
    return (row.get("external_ref") or "").startswith(("github:", "signal:"))


def short_title(row):
    title = " ".join(row["title"].split())
    return title[:77] + "..." if len(title) > 80 else title


def named_lines(heading, rows, areas):
    groups = {}
    for row in rows:
        labels = row.get("labels") or []
        area = next((i for i, name in enumerate(areas) if name in labels), len(areas))
        repo = min((name[5:] for name in labels if name.startswith("repo:")), default="")
        groups.setdefault((area, repo), []).append(row)
    lines = [heading] if groups else []
    for (area, repo), group in sorted(groups.items()):
        name = " ".join(filter(None, (repo, areas[area] if area < len(areas) else "")))
        lines.append(f"  {name or 'other'} ({len(group)})")
        named = [row for row in group if row.get("priority", 2) <= 2]
        for row in sorted(named, key=lambda row: row.get("priority", 2)):
            claim = (row.get("metadata") or {}).get("claimed_via")
            by = " (dispatch)" if isinstance(claim, dict) and claim.get("caller") == "dispatch" else ""
            lines.append(f"    {row['id']} {short_title(row)}{by}")
        if len(group) > len(named):
            lines.append(f"    + {len(group) - len(named)} smaller")
    return lines


def movement(rows, gates, page, since, now, brief, areas=()):
    closed, blocked = [], []
    claims = {"Current": [], "Expired": [], "No lease": []}
    # A task can move between parallel status reads. Keep its newest observation.
    latest = {}
    for row in rows:
        previous = latest.get(row["id"])
        if previous and previous.get("updated_at") and (not row.get("updated_at") or
                timestamp(previous["updated_at"]) > timestamp(row["updated_at"])):
            continue
        latest[row["id"]] = row
    for row in latest.values():
        if row.get("issue_type") == "gate":
            continue
        status = row["status"]
        if status == "closed":
            at = timestamp(row["closed_at"])
            if since < at <= now:
                closed.append(row)
        if status == "in_progress":
            claims[lease_state(row, now)].append(row)
        if status == "blocked":
            blocked.append(row)
    closed.sort(key=lambda r: timestamp(r["closed_at"]), reverse=True)
    alerts = [r for r in closed if is_alert(r)]
    work = [r for r in closed if not is_alert(r)]
    landed = [r for r in work if shipped(r)]
    waiting = sum(g["status"] == "open" and g.get("await_type") == "human" for g in gates)
    holders = {r["assignee"] for r in claims["Current"] if r.get("assignee")}
    if page:
        parts = [f"Dibs moved since {since.isoformat(timespec='seconds').replace('+00:00', 'Z')}",
                 f"{len(closed)} closed" + (f" ({len(landed)} shipped)" if landed else "")]
    else:
        parts = [f"Dibs claims at {now.isoformat(timespec='seconds').replace('+00:00', 'Z')}"]
    unit = "holder" if len(holders) == 1 else "holders"
    parts.extend([f"{len(claims['Current'])} current ({len(holders)} {unit})",
                  f"{len(claims['Expired'])} expired"])
    if claims["No lease"]:
        parts.append(f"{len(claims['No lease'])} without lease")
    if page:
        parts.extend([f"{len(blocked)} blocked", f"{waiting} waiting on you"])
    lines = []
    if not brief:
        # Errands, writing and repos without PRs still deserve names.
        lines.extend(named_lines("Shipped", landed, areas) if landed else named_lines("Done", work, areas))
        rest = len(work) - len(landed) if landed else 0
        upkeep = [text for count, text in ((len(alerts), f"{len(alerts)} alert{'s' * (len(alerts) != 1)} cleared"),
                                           (rest, f"{rest} closed without citing a landed PR")) if count]
        if upkeep:
            lines.append("Also closed: " + " · ".join(upkeep))
        for label, group in [*claims.items(), ("Blocked", blocked)]:
            if not group:
                continue
            lines.append(label)
            for row in (group[:3] if page else group):
                detail = ""
                if label in claims:
                    detail = " · " + (row.get("assignee") or "unassigned") + timing(row, now)
                lines.append(f"  {row['id']} {short_title(row)}{detail}")
    if page:
        if brief:
            parts.append(page)
        else:
            lines.append(f"Waiting on you: {waiting} · {page}")
    return "\n".join([" · ".join(parts), *lines])


def moved(binary, args):
    import argparse
    from concurrent.futures import ThreadPoolExecutor
    from pathlib import Path
    from time import monotonic

    parser = argparse.ArgumentParser(prog="dibs moved", description=(
        "Closed counts non-gate beads closed since the last successful report on this machine "
        "(first run: 24h). Shipped counts those whose close reason gives a PR number and says merged, "
        "deployed or fixed. Each P0-P2 one is named under its repo: label and area, or every closure "
        "is when none cites a PR. Areas are the `names` on the `One area:` line of the hub's "
        "conventions, in that order. (dispatch) marks work dispatch claimed. Alerts are CI and PR "
        "tasks ops-sync or the weekly signals raised. "
        "Current counts unexpired leases and distinct named holders. Expired, unleased and "
        "blocked tasks are separate. Waiting counts open human gates. "
        "In-progress and blocked groups show up to three titles."))
    window = parser.add_mutually_exclusive_group()
    window.add_argument("--claims", action="store_true", help="one read of all in-progress tasks with holders and timing, without advancing the window")
    window.add_argument("--since", help="override the window with e.g. 2h, 7d or an ISO timestamp (UTC by default)")
    parser.add_argument("--one-line", action="store_true", help="counts only, without advancing the window")
    options = parser.parse_args(args)
    now = datetime.now(timezone.utc)
    cursor = Path("moved-since")
    since = now - timedelta(days=1)
    if options.since is not None:
        try:
            duration = re.fullmatch(r"(\d+)([mhd])", options.since)
            if duration:
                since = now - timedelta(minutes=int(duration[1]) * {"m": 1, "h": 60, "d": 1440}[duration[2]])
            else:
                since = timestamp(options.since)
                if not since.tzinfo:
                    since = since.replace(tzinfo=timezone.utc)
                since = since.astimezone(timezone.utc)
            if since > now:
                raise ValueError()
        except (ValueError, OverflowError):
            parser.error("use a past ISO timestamp or a duration such as 24h")
    else:
        try:
            saved = timestamp(cursor.read_text().strip())
            if saved.tzinfo and saved <= now:
                since = saved
        except (OSError, ValueError):
            pass

    # The session-start line must not hold a session up; a manual read can wait.
    # A slow hub is reported as slow: the first version gave every read 1.7s in
    # total, read every open bead (1.5 MB, 2.5s on the hub it shipped to) and
    # called the timeout "hub unreachable" (hub-553fp).
    budget = 3.5 if options.one_line else 10
    deadline = monotonic() + budget

    def read(*command):
        return subprocess.run(command, timeout=max(0, deadline - monotonic()), check=True,
                              capture_output=True, text=True).stdout.strip()

    def issues(*flags):
        rows = json.loads(read(binary, *flags, "--limit=0", "--json"))
        if rows is not None and not isinstance(rows, list):
            raise ValueError()
        return rows or []

    def closures():
        try:
            return issues("list", "--status=closed", "--closed-after", since.isoformat())
        except subprocess.CalledProcessError:
            # Older HTTP clients cannot express every list filter.
            return issues("list", "--status=closed")

    def areas():
        # Older hubs and hubs without the line still get a report, grouped by repo.
        try:
            return area_labels(read(Path(binary).with_name("bdh"), "conventions"))
        except (OSError, subprocess.SubprocessError):
            return []

    try:
        if options.claims:
            rows = issues("list", "--status=in_progress")
            print(movement(rows, [], None, since, datetime.now(timezone.utc), options.one_line))
            return 0
        with ThreadPoolExecutor(max_workers=6) as pool:
            owner = pool.submit(read, Path(binary).with_name("bdh"), "open", "--print-only")
            gates = pool.submit(issues, "gate", "list")
            closed = pool.submit(closures)
            parked = pool.submit(issues, "list", "--status=blocked")
            order = None if options.one_line else pool.submit(areas)
            active = issues("list", "--status=in_progress")
            page = owner.result()
            if not page.startswith("https://"):
                raise ValueError()
            report = movement(parked.result() + active + closed.result(), gates.result(), page, since, now,
                              options.one_line, order.result() if order else ())
    except subprocess.TimeoutExpired:
        print(f"hub did not answer within {budget:g}s")
        return 0
    except (OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError, AttributeError):
        print("hub unreachable")
        return 0
    print(report, flush=True)
    if not options.one_line:
        try:
            cursor.write_text(now.isoformat())
        except OSError:
            print("Could not save the report window.", file=sys.stderr)
    return 0


def recent_closed(binary, args):
    # The Beads HTTP client sorts closed_at after walking every matching page.
    # A full window proves older rows cannot enter the top N. Use native list
    # throughout: query includes infrastructure issues that list hides.
    if args[0] != "list":
        return args, None
    options = {}
    flags = iter(args[1:])
    for arg in flags:
        key, sep, value = arg.partition("=")
        key = {"-s": "--status", "-n": "--limit"}.get(key, key)
        if key in options:
            return args, None
        if key in ("--status", "--sort", "--limit"):
            options[key] = value if sep else next(flags, "")
        elif arg in ("--json", "--brief"):
            options[key] = True
        else:
            return args, None
    if (options.get("--status") != "closed" or options.get("--sort") != "closed"
            or not re.fullmatch(r"[1-9][0-9]{0,2}", options.get("--limit", ""))):
        return args, None
    limit = int(options["--limit"])
    cutoff = datetime.now(timezone.utc) - timedelta(days=2)
    bounded = [*args, "--closed-after", cutoff.isoformat(timespec="seconds")]
    # Text output already needs JSON for age annotations. Probe one extra
    # row so native truncation notices stay correct at exactly N matches.
    probe = bounded if "--json" in options else [*bounded, "--json", f"--limit={limit + 1}"]
    result = subprocess.run([binary, *probe], capture_output=True)
    if result.returncode:
        return bounded, result
    rows = json.loads(result.stdout) or []
    if len(rows) < limit + ("--json" not in options):
        return args, None
    return bounded, result


def main(binary, args):
    if args[0] == "moved":
        return moved(binary, args[1:])
    # Native backends, invalid commands and unrelated failures keep their exact
    # output and exit status. Never interpret authentication errors as no hits.
    args, recent = recent_closed(binary, args)
    if recent is not None and ("--json" in args or recent.returncode):
        original = recent
    else:
        original = subprocess.run([binary, *args], capture_output=True)
    if args[0] == "list":
        hint = ("For hub replies, check comment_count and comments_omitted in dibs list --json, "
                "then run dibs comments <id> --json for the thread.")
        if original.returncode and b"ListRequest.IncludeComments is not expressible" in original.stderr:
            sys.stderr.buffer.write(original.stderr)
            sys.stdout.buffer.write(original.stdout)
            print(hint, file=sys.stderr)
            return original.returncode
        if not original.returncode and args[1:] in (["--help"], ["-h"]):
            print(hint, flush=True)
    if args[0] == "stale" and original.returncode:
        error = original.stderr.decode(errors="replace")
        try:
            error += json.loads(original.stdout).get("error", "")
        except (ValueError, AttributeError):
            pass
        if 'operation "GetStaleIssues" not supported by the http backend' in error:
            return stale(binary, args[1:])
    native = {"--json", "--format", "--help", "-h", "--long", "--quiet", "-q",
              "--watch", "-w", "--count", "--dry-run", "--interactive", "--id-only"}
    if (args[0] in ("list", "children") and not original.returncode and original.stdout
            and not any(arg.split("=")[0] in native for arg in args)):
        sys.stderr.buffer.write(original.stderr)
        return annotate(binary, args, original.stdout, recent)
    missing = re.search(rb'capability "issues\.list\.(?:search|title)" not advertised', original.stderr)
    parsed = filtered_list(args) if original.returncode and missing else None
    if parsed is None:
        sys.stdout.buffer.write(original.stdout)
        sys.stderr.buffer.write(original.stderr)
        return original.returncode
    forwarded, query, titles, limit, output_json = parsed
    result = subprocess.run([binary, *forwarded], capture_output=True)
    if result.returncode:
        sys.stdout.buffer.write(result.stdout)
        sys.stderr.buffer.write(result.stderr)
        return result.returncode
    rows = json.loads(result.stdout)
    if query:
        needle = query.casefold()
        id_query = re.fullmatch(r"[a-z][a-z0-9_]*-[a-z0-9.]+", needle)
        rows = [r for r in rows if (r["id"].casefold().startswith(needle) if id_query
                                   else needle in r.get("title", "").casefold())]
    rows = [r for r in rows if all(t in r.get("title", "").casefold() for t in titles)]
    if limit:
        rows = rows[:limit]
    if output_json:
        print(json.dumps(rows, indent=2))
    else:
        for row in rows:
            suffix = timing(row, datetime.now(timezone.utc)) if args[0] == "list" else ""
            print(f"{row['id']} [P{row['priority']}] [{row['issue_type']}] [{row['status']}] {row['title']}" + suffix)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2:]))
