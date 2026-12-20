#!/usr/bin/env python3
"""Count the owner's attention per UTC day from this machine's agent sessions and
send the totals to the hub host, where ops/weekly.py files a task when they rise.

Only timestamps and counts leave the machine, never what was written. A prompt is
a message the owner typed: tool results, injected context, subagent turns and
messages from other sessions are left out. Active hours add the gaps between
consecutive prompts, each capped at GAP, plus GAP for the last prompt of a run.
Runs from launchd through beads-run-latest, so it imports nothing from the repo.
See docs/weekly.md."""
from datetime import datetime, timedelta, timezone
import glob
import json
import os
from pathlib import Path
import shlex
import socket
import subprocess
import sys

GAP = timedelta(minutes=15)
DAYS = 35  # a first run fills the baseline weekly.py compares against
HOME = Path.home()
STATE = HOME / ".local/state/ops-attention"
INJECTED = ("<", "[SYSTEM", "Caveat:", "# AGENTS.md", "# Context from my IDE")


def typed(text):
    text = text.strip()
    return bool(text) and not text.startswith(INJECTED)


def text_of(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return " ".join(p.get("text", "") for p in content
                        if isinstance(p, dict) and p.get("type") in ("text", "input_text"))
    return ""


def claude_prompts(root):
    for path in glob.glob(str(root / "*/*.jsonl")):
        for line in open(path, errors="ignore"):
            try:
                e = json.loads(line)
            except ValueError:
                continue
            if e.get("type") != "user" or e.get("isMeta") or e.get("isSidechain"):
                continue
            if typed(text_of((e.get("message") or {}).get("content"))) and e.get("timestamp"):
                yield "claude", e["timestamp"]


def codex_prompts(root):
    for path in glob.glob(str(root / "*/*/*/*.jsonl")):
        for line in open(path, errors="ignore"):
            try:
                e = json.loads(line)
            except ValueError:
                continue
            p = e.get("payload") or {}
            if e.get("type") == "event_msg" and p.get("type") == "user_message":
                text = p.get("message", "")
            elif e.get("type") == "response_item" and p.get("role") == "user":
                continue  # the same prompt plus injected context; event_msg counts it once
            else:
                continue
            if typed(text) and e.get("timestamp"):
                yield "codex", e["timestamp"]


def days(prompts):
    by_day = {}
    for tool, stamp in prompts:
        at = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
        by_day.setdefault(at.strftime("%Y-%m-%d"), []).append((at, tool))
    out = {}
    for day, items in by_day.items():
        items.sort()
        times = [t for t, _ in items]
        active = GAP + sum((min(b - a, GAP) for a, b in zip(times, times[1:])), timedelta())
        tools = {}
        for _, tool in items:
            tools[tool] = tools.get(tool, 0) + 1
        out[day] = dict(day=day, prompts=len(items), active_hours=round(active.total_seconds() / 3600, 2),
                        first=times[0].strftime("%H:%M"), last=times[-1].strftime("%H:%M"), tools=tools)
    return out


def pending(counted, sent, today):
    """Complete days not yet sent, oldest first; a quiet day still counts."""
    start = datetime.strptime(today, "%Y-%m-%d") - timedelta(days=DAYS)
    out = []
    for n in range(DAYS):
        day = (start + timedelta(days=n)).strftime("%Y-%m-%d")
        if day > (sent or "") and day < today:
            out.append(counted.get(day) or dict(day=day, prompts=0, active_hours=0, tools={}))
    return out


def main():
    config = json.loads((HOME / ".config/beads-hub/dispatch.json").read_text())
    archive = config.get("log_archive") or {}
    host = archive.get("host")
    if not host:
        print("No log_archive host in dispatch.json; nothing sent.", file=sys.stderr)
        return 0
    counted = days(list(claude_prompts(HOME / ".claude/projects")) + list(codex_prompts(HOME / ".codex/sessions")))
    marker = STATE / "sent"
    sent = marker.read_text().strip() if marker.exists() else ""
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    machine = socket.gethostname().split(".")[0].lower()
    rows = [dict(r, machine=machine) for r in pending(counted, sent, today)]
    if not rows:
        return 0
    body = "".join(json.dumps(r) + "\n" for r in rows)
    target = ".local/state/beads-hub/attention.jsonl"
    subprocess.run(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", host,
                    f"umask 077 && cat >> {shlex.quote(target)}"],
                   input=body.encode(), capture_output=True, check=True, timeout=60)
    STATE.mkdir(parents=True, exist_ok=True)
    marker.write_text(rows[-1]["day"])
    print(f"sent {len(rows)} days to {host}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
