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
            if timestamp(expiry) <= now:
                parts.append("EXPIRED")
        else:
            parts.append("no lease")
    return "  [" + ", ".join(parts) + "]"


def annotate(binary, args, output):
    # Keep native tree ordering, parent lines, truncation notices and colours.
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


def main(binary, args):
    # Native backends, invalid commands and unrelated failures keep their exact
    # output and exit status. Never interpret authentication errors as no hits.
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
        return annotate(binary, args, original.stdout)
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
