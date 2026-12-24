"""Supply the hub actor and keep leased claims alive while the claimant works."""
from dataclasses import dataclass
from datetime import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import uuid
import tempfile

AGENT_ENV = {
    "claude": ("CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID", "CLAUDECODE"),
    "codex": ("CODEX_THREAD_ID", "CODEX_SESSION_ID", "CODEX_CI"),
    "agy": ("AGY_SESSION_ID", "ANTIGRAVITY_SESSION_ID", "AGY_CLI", "ANTIGRAVITY_CLI"),
    "grok": ("GROK_SESSION_ID", "GROK_CLI_SESSION_ID", "GROK_CLI"),
    "pi": ("PI_SESSION_ID",),
}
# Pi Roam runs each session in its own Node worker, under one shared server.
ROAM_WORKER = re.compile(r"/pi-roam/dist/worker\.js$")
ROAM_STORE = re.compile(r"/workers/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/store\.sqlite$")
REX_LABELS = ("REX_BLOCK_LABEL", "REX_PANE_LABEL", "REX_AGENT_LABEL",
              "REX_SESSION_LABEL", "REX_LABEL", "REX_SESSION_NAME")
SHELLS = {"bash", "zsh", "sh", "fish", "dash", "ksh", "tcsh", "csh", "nu"}
# A shell started to run one command, as agents do for each terminal call.
ONE_OFF = re.compile(r"\S+(?:\s+-[-\w]+)*?\s+-\w*c(?:\s|$)")
HEARTBEAT_SECONDS = 60
LIVENESS_SECONDS = 3
# A claim also lapses when its holder has not named the bead in a bdh command
# for this long, even while the holder stays busy with other work (hub-ieeym).
ISSUE_IDLE_SECONDS = 12 * 60 * 60
BEAD_ID = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._-]*-[a-zA-Z0-9._-]+")


@dataclass(frozen=True)
class Process:
    pid: int
    parent: int
    started: str
    state: str
    executable: str
    cpu: str = ""


def processes(*selection):
    output = subprocess.check_output(
        ["ps", *selection, "-o", "pid=,ppid=,lstart=,state=,time=,comm="],
        text=True, env={**os.environ, "LC_ALL": "C"},
    )
    result = {}
    for line in output.splitlines():
        pid, parent, day, month, date, clock, year, state, cpu, executable = line.split(None, 9)
        pid = int(pid)
        result[pid] = Process(pid, int(parent), " ".join((day, month, date, clock, year)),
                              state, Path(executable).name.lstrip("-"), cpu)
    return result


def commands(pids):
    """Full command lines by PID. The process table above has only names."""
    output = subprocess.run(["ps", "-ww", "-p", ",".join(map(str, pids)), "-o", "pid=,args="],
                            capture_output=True, text=True).stdout
    rows = (line.split(None, 1) for line in output.splitlines())
    return {int(row[0]): row[1].rstrip() for row in rows if len(row) == 2}


def owner(parent, ancestors, commands=commands, caller=None):
    # An agent that names itself may run inside a known one. That outer agent
    # is then only another process, not the holder.
    named = bool(caller) and caller not in AGENT_ENV
    agent = None
    chain = []
    while parent > 1 and parent in ancestors:
        process = ancestors[parent]
        if not named and process.executable in AGENT_ENV:
            agent = process
            break
        chain.append(process)
        parent = process.parent
    shell = next((n for n, process in enumerate(chain) if process.executable in SHELLS), None)
    # Known agents usually have only shells below them, which need no lookup.
    lines = {}
    if chain and (not agent or any(process.executable not in SHELLS for process in chain)):
        lines = commands([process.pid for process in chain])
    # A one-off shell ends with its command. Whatever launched it is the agent.
    below = chain[shell or 0:]
    holder = next((process for process in below if not one_off(process, lines)), below[0] if below else None)
    # A Roam worker is named after its runtime, so only its command shows it.
    # It is nearer than the agent found above, if any, so it wins.
    for process in ([holder] if named and holder else chain):
        if ROAM_WORKER.search(lines.get(process.pid, "")):
            return process, "pi"
    if agent:
        return agent, agent.executable
    return holder, None


def one_off(process, lines):
    return process.executable in SHELLS and bool(ONE_OFF.match(lines.get(process.pid, "")))


def claim_warning(process, tool, metadata, commands=commands):
    """What to tell an agent whose claim rests on a guess about its process."""
    fix = "Set BEADS_CALLER=<your name> and BEADS_CALLER_SESSION=<one id for this job> in every command"
    if tool:
        return None
    if not process or one_off(process, commands([process.pid])):
        return (f"Warning: found no lasting process to hold this claim, so it lapses within minutes. {fix}, "
                "and run dibs heartbeat <id> once a minute.")
    if process.executable not in SHELLS and not metadata.get("session"):
        return (f"Note: this claim is held by {process.executable} (process {process.pid}). If that process runs "
                f"several agent sessions, they share it. {fix} to keep them apart.")
    return None


def open_files(pid):
    descriptors = Path(f"/proc/{pid}/fd")
    if descriptors.is_dir():
        for descriptor in descriptors.iterdir():
            try:
                yield os.readlink(descriptor)
            except OSError:
                pass  # Closed since it was listed.
        return
    listed = subprocess.run(["lsof", "-nPw", "-a", "-p", str(pid), "-d", "0-999", "-Fn"],
                            capture_output=True, text=True, timeout=10).stdout
    yield from (line[1:] for line in listed.splitlines() if line.startswith("n"))


def roam_session(process, open_files=open_files):
    """The Roam session a worker serves, from the store it holds open. Roam
    stops idle workers, and the session's next worker opens the same store.
    Without it, the worker itself is still one session's alone."""
    try:
        for path in open_files(process.pid):
            found = ROAM_STORE.search(path)
            if found:
                return found[1]
    except (OSError, subprocess.SubprocessError):
        pass
    return f"{process.pid}/{process.started}"


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()[:12]


def identity(machine, env, process, ancestor_tool):
    if ancestor_tool == "pi" and process and process.executable != "pi":
        # A Roam worker inherits the environment of whatever started the server.
        # A session or pane named there would merge every Roam session into one
        # holder, so keep only an explicit caller.
        env = {"PI_SESSION_ID": roam_session(process),
               **{key: env[key] for key in ("BEADS_CALLER", "BEADS_CALLER_SESSION") if env.get(key)}}
    explicit = env.get("BEADS_CALLER")
    caller = explicit or ancestor_tool or next(
        (name for name, keys in AGENT_ENV.items() if any(env.get(k) for k in keys)), "shell")
    # The hub accepts any name of this shape. Metadata keeps the original.
    tool = re.sub(r"[^a-z0-9_-]+", "-", caller.lower()).strip("-_")[:32]
    if not re.match("[a-z]", tool):
        tool = "shell"
    session = env.get("BEADS_CALLER_SESSION")
    if not session and not explicit:
        session = next((env[k] for k in AGENT_ENV.get(tool, ())[:2] if env.get(k)), None)
    rex_label = next((env[k].strip() for k in REX_LABELS if env.get(k, "").strip()), None)
    if env.get("BEADS_CALLER_SESSION"):
        label = digest(caller + "\0" + session)
    elif rex_label:
        label = re.sub(r"[^\w.-]+", "-", rex_label, flags=re.ASCII).strip("-")
        if label != rex_label or len(label) > 80:
            label = f"{label[:64] or 'rex'}-{digest(rex_label)}"
    else:
        fallback = f"{process.pid}/{process.started}" if process else str(os.getppid())
        label = digest(session or env.get("REX_SESSION") or fallback)
    metadata = {"machine": machine, "caller": caller}
    if session:
        metadata["session"] = session
    return f"{machine}/{tool}/{label}", metadata


GRAPH_HELP = """Create related tasks atomically with dibs create --graph plan.json --json.
Use a fresh explicit first node id with your space prefix, for example
{"nodes":[{"key":"a","id":"demo-plan42","title":"Prepare","labels":["repo:demo"],"acceptance_criteria":"Prepared"},{"key":"b","title":"Ship","labels":["repo:demo"],"acceptance_criteria":"Shipped","deps":[{"target":"a","type":"blocks"}]}]}
Invalid plans commit nothing. After an interrupted reply, show the first id.
Retry the same plan with the same id. An existing id refuses the whole retry.
Markdown --file is unavailable over Beads HTTP v0. Use --graph instead."""


def create_graph(binary, args, index, metadata):
    # Native graph mode rejects top-level --metadata. Carry attribution on
    # every node while leaving validation and the transaction to Beads.
    flag, equals, path = args[index].partition("=")
    if not equals:
        path = args[index + 1]
    plan = json.loads(Path(path).read_bytes())
    if not plan["nodes"][0].get("id", "").strip():
        raise ValueError("Set a stable first node id for safe retries. See dibs create --help.")
    for node in plan["nodes"]:
        node.setdefault("metadata", {})["created_via"] = metadata
    with tempfile.NamedTemporaryFile(mode="w", suffix=".json") as staged:
        json.dump(plan, staged)
        staged.flush()
        if equals:
            args[index] = flag + "=" + staged.name
        else:
            args[index + 1] = staged.name
        return subprocess.run([binary, *args]).returncode


def create_arguments(args, metadata):
    end = args.index("--") if "--" in args else len(args)
    flags = args[1:end]
    value = {}
    for i, flag in enumerate(flags):
        if flag == "--metadata" or flag.startswith("--metadata="):
            raw = flag.partition("=")[2] if "=" in flag else flags[i + 1]
            value = json.loads(Path(raw[1:]).read_text() if raw.startswith("@") else raw)
    value.setdefault("created_via", metadata)
    return [*args[:end], "--metadata", json.dumps(value), *args[end:]]


# String-valued update options whose next word might itself look like a flag.
UPDATE_VALUES = set("""
--acceptance --add-label --assignee --await-id --body-file --defer --description
--design --design-file --due --estimate --external-ref --if-assignee --if-revision
--if-status --metadata --notes --append-notes --parent --priority --remove-label
--session --set-labels --set-metadata --spec-id --status --title --type
--unset-metadata --actor --database --db --directory --dolt-auto-commit
--mem-profile -a -d -e -l -p -s -t -C
""".split())


def update_arguments(args, machine, actor):
    """Turn an implicit self-assignment into a native atomic claim."""
    parts = []
    values = {}
    i = 1
    while i < len(args) and args[i] != "--":
        arg = args[i]
        key, equals, value = arg.partition("=")
        if arg.startswith(("-s", "-a")) and not arg.startswith("--") and len(key) > 2:
            key, equals, value = arg[:2], "=", arg[2:].removeprefix("=")
        width = 2 if key in UPDATE_VALUES and not equals and i + 1 < len(args) else 1
        if width == 2:
            value = args[i + 1]
        key = {"-s": "--status", "-a": "--assignee"}.get(key, key)
        values[key] = value
        parts.append((key, args[i:i + width]))
        i += width
    if values.get("--status") != "in_progress" or values.get("--assignee", "") not in ("", machine, actor):
        return args
    return ["update", *(arg for key, part in parts
                        if key not in ("--status", "--assignee", "--claim") for arg in part),
            "--claim", *args[i:]]


def cpu_seconds(field):
    """Parse ps time: macOS M:SS.cc, Linux [D-]HH:MM:SS, or plain seconds."""
    days, _, clock = field.rpartition("-")
    total = 0.0
    for part in clock.split(":"):
        total = total * 60 + float(part)
    return total + int(days or 0) * 86400


def script_version():
    try:
        stat = os.stat(__file__)
    except OSError:
        return None
    return stat.st_ino, stat.st_mtime_ns, stat.st_size


def codex_transcript(env=os.environ):
    """The Codex thread's own transcript, which Codex appends to while that thread
    works. The process holding a Codex claim is the app server, shared by every
    Codex thread and never idle, so its CPU says nothing about this thread."""
    thread = env.get("CODEX_THREAD_ID", "")
    if not re.fullmatch(r"[0-9a-fA-F-]{8,64}", thread):
        return None
    root = Path(env.get("CODEX_HOME") or Path.home() / ".codex") / "sessions"
    try:
        return max(root.glob(f"*/*/*/rollout-*-{thread}.jsonl"), key=lambda p: p.stat().st_mtime, default=None)
    except OSError:
        return None


def tree_cpu(pid, snapshot):
    """CPU seconds by (PID, start time) for the holder and its descendants."""
    children = {}
    for process in snapshot.values():
        children.setdefault(process.parent, []).append(process.pid)
    pending = [pid]
    times = {}
    while pending:
        current = pending.pop()
        if current == os.getpid() or current in times:
            continue  # Never count the worker or its own subprocesses.
        process = snapshot[current]
        times[(current, process.started)] = cpu_seconds(process.cpu or "0")
        pending.extend(children.get(current, ()))
    return times


def activity(previous, current):
    """CPU seconds used between samples, or None before the first sample.

    A process that started since the last sample counts all its CPU; one that
    exited counts nothing more. Process churn alone is not activity: idle
    Claude desktop sessions start short-lived git children on their own, which
    kept every claim alive (hub-k039v).
    """
    if previous is None:
        return None
    return sum(max(0.0, cpu - previous.get(key, 0.0)) for key, cpu in current.items())


def heartbeat(binary, inherited_lock, pid, started, bead, idle_so_far=None):
    # The inherited descriptor holds the per-bead/actor lock until this worker
    # exits, even if the foreground claim command has already returned.
    os.set_inheritable(inherited_lock, False)
    idle_seconds = int(os.environ.get("BEADS_HUB_IDLE_SECONDS", 2 * 60 * 60))
    # Idle agent trees still tick: about 1 CPU second per 2 hours on an idle
    # Claude Code session, against 20 or more while working (hub-eaas7).
    budget = float(os.environ.get("BEADS_HUB_IDLE_CPU_SECONDS", 5))
    issue_idle = int(os.environ.get("BEADS_HUB_ISSUE_IDLE_SECONDS", ISSUE_IDLE_SECONDS))
    # The lock file's mtime is the holder's last bdh command naming this bead.
    # A new claim starts that window now. A worker re-executed after a script
    # update keeps both windows: every deploy reinstalls the script, and
    # restarting them there kept abandoned claims alive indefinitely.
    next_beat = last_change = time.monotonic()
    if idle_so_far is None:
        touch(inherited_lock)
    else:
        last_change -= idle_so_far
    previous = None
    used = 0.0
    version = script_version()
    launcher = os.environ.get("DIBS_LOCAL_LAUNCHER")
    transcript = codex_transcript()
    while os.fstat(inherited_lock).st_nlink:
        # Only the local trial has a foreground launcher. A remote transport
        # failure alone is not evidence that a shared hub has shut down.
        if launcher:
            try:
                os.kill(int(launcher), 0)
            except ProcessLookupError:
                return
        current_version = script_version()
        if version and current_version and current_version != version:
            # A long-lived worker would otherwise run the old rules until its
            # holder exits. Keep the PID, the lock and the idle time so far.
            os.set_inheritable(inherited_lock, True)
            idle = max(0, int(time.monotonic() - last_change))
            os.execv(sys.executable, [sys.executable, __file__, "--heartbeat-worker", binary,
                                      str(inherited_lock), str(pid), started, bead, str(idle)])
        now = time.monotonic()
        # Check the holder frequently, but scan the tree only at renewal or expiry.
        sample = now >= next_beat or now - last_change >= idle_seconds
        try:
            snapshot = processes("-ax") if sample else processes("-p", str(pid))
        except (OSError, ValueError, subprocess.SubprocessError):
            return
        holder = snapshot.get(pid)
        if not holder or holder.started != started or holder.state.startswith("Z"):
            return
        if sample and transcript:
            # A Codex thread is idle when its transcript stops growing (hub-p0eh5).
            try:
                if time.time() - transcript.stat().st_mtime >= idle_seconds:
                    return
            except OSError:
                return  # the thread's transcript is gone
        elif sample:
            current_cpu = tree_cpu(pid, snapshot)
            delta = activity(previous, current_cpu)
            previous = current_cpu
            # A new worker counts its first sample as busy; a re-executed one has
            # no new evidence of work, so its carried idle time stands.
            used = used + delta if delta is not None else (0.0 if idle_so_far is not None else budget)
            if used >= budget:
                used = 0.0
                last_change = now
            if now - last_change >= idle_seconds:
                return
        if sample:
            # A busy session that moved on to other work still uses CPU, so
            # the claim also needs the holder to keep naming the bead.
            try:
                if time.time() - os.fstat(inherited_lock).st_mtime >= issue_idle:
                    return
            except OSError:
                return
        if now >= next_beat:
            next_beat += HEARTBEAT_SECONDS
            try:
                result = subprocess.run([binary, "heartbeat", bead, "--json"],
                                        capture_output=True, timeout=20)
                if result.returncode:
                    current = subprocess.run([binary, "show", bead, "--json"],
                                             capture_output=True, timeout=20)
                    if current.returncode == 0:
                        row = json.loads(current.stdout)[0]
                        if row["status"] != "in_progress" or row.get("assignee") != os.environ["BEADS_ACTOR"]:
                            return
            except (OSError, ValueError, IndexError, subprocess.SubprocessError):
                # Temporary transport errors get another attempt while the holder lives.
                pass
        time.sleep(LIVENESS_SECONDS)


def heartbeat_lock(bead, holder=None):
    key = digest((holder or os.environ["BEADS_ACTOR"]) + "\0" + bead)
    return Path(os.environ["BEADS_DIR"]) / "heartbeats" / key


def touch(lock):
    """Mark a held claim as worked on now: a lock path or its descriptor.
    Never creates a lock."""
    try:
        os.utime(lock)
    except (OSError, NotImplementedError, TypeError):
        pass


def touch_named_claims(args):
    """Any bdh command naming a bead this session holds keeps its claim live:
    show, notes, comments, close, or `bdh heartbeat <id>`."""
    if not os.environ.get("BEADS_DIR"):
        return
    for arg in args:
        for word in arg.split(","):
            if BEAD_ID.fullmatch(word):
                touch(heartbeat_lock(word))


def start_heartbeat(binary, process, row):
    state = Path(os.environ["BEADS_DIR"]) / "heartbeats"
    state.mkdir(mode=0o700, exist_ok=True)
    fd = os.open(heartbeat_lock(row["id"]), os.O_CREAT | os.O_RDWR, 0o600)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        # started_at can survive release. Give each new local lease worker
        # its own checkout identity, stable across heartbeat and re-exec.
        os.write(fd, os.urandom(16))
        subprocess.Popen(
            [sys.executable, __file__, "--heartbeat-worker", binary, str(fd),
             str(process.pid), process.started, row["id"]],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            pass_fds=(fd,), start_new_session=True,
        )
    finally:
        os.close(fd)


def rearm_claim(binary, row):
    # A native re-claim can succeed idempotently after an explicit assignment
    # to this actor, even when the issue has never carried a lease.
    subprocess.run([binary, "heartbeat", row["id"], "--json"], check=True,
                   stdout=subprocess.DEVNULL, timeout=20)
    current = json.loads(subprocess.check_output([binary, "show", row["id"], "--json"]))[0]
    if current.get("assignee") != os.environ["BEADS_ACTOR"] or not current.get("lease_expires_at"):
        raise ValueError("the lease could not be verified")
    row.update(current)


def record_claim(binary, row, identity):
    # Verify the original lease before recording attribution, then have the
    # server check the current revision in the same transaction as the write.
    current = json.loads(subprocess.check_output([binary, "show", row["id"], "--json"], timeout=10))[0]
    lease = ("status", "assignee", "heartbeat_at", "lease_expires_at", "updated_at")
    if any(current.get(key) != row.get(key) for key in lease):
        raise ValueError("the lease changed")
    previous = (current.get("metadata") or {}).get("claimed_via") or {}
    # A release leaves metadata behind. Even the same actor can take a
    # fresh lease after a merge. Deduplicate only the same lease timestamp.
    if row.get("heartbeat_at") and row.get("assignee"):
        if (isinstance(previous, dict) and previous.get("holder") == row["assignee"]
                and previous.get("at") == row["heartbeat_at"]):
            return
        identity = dict(identity, at=row["heartbeat_at"], holder=row["assignee"])
    result = subprocess.check_output([
        binary, "update", row["id"], "--if-revision", str(current["revision"]),
        "--metadata", json.dumps({"claimed_via": identity}), "--json",
    ], timeout=10)
    row["metadata"] = json.loads(result)[0]["metadata"]


def report_contention(binary, bead):
    """Say who holds the task in one line and leave the holder a comment.

    Comments are collaborative, so the hub accepts one from a session that does
    not hold the task; an edit to the task's own fields would be refused.
    """
    actor = os.environ["BEADS_ACTOR"]
    row = json.loads(subprocess.check_output([binary, "show", bead, "--json"], timeout=5))[0]
    holder = row.get("assignee")
    if not holder or holder == actor or row["status"] == "closed":
        return False
    print(f"{bead} is held by {holder}. Leave it with them; run dibs ready to find another task.",
          file=sys.stderr)
    note = f"Competing claim by {actor} while held by {holder}."
    try:
        comments = json.loads(subprocess.check_output(
            [binary, "comments", bead, "--json"], stderr=subprocess.DEVNULL, timeout=5) or b"[]")
        if any(c.get("text") == note for c in comments or []):
            return True
        subprocess.run([binary, "comment", bead, note], stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, timeout=5, check=True)
    except (OSError, ValueError, subprocess.SubprocessError):
        pass  # The holder misses a courtesy note; the refusal above is the answer.
    return True


def claim(binary, args, identity, process, timeout=None):
    end = args.index("--") if "--" in args else len(args)
    flags = args[:end]
    want_json = any(flag in ("--json", "--json=true") for flag in flags)
    quiet = any(flag in ("-q", "--quiet", "--quiet=true") for flag in flags)
    result = subprocess.run([binary, *flags, "--json", *args[end:]],
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
    # A partial multi-ID update can emit successful rows before its error JSON.
    try:
        rows, _ = json.JSONDecoder().raw_decode(result.stdout.decode().lstrip())
    except ValueError:
        rows = None
    lease_failed = False
    if isinstance(rows, list):
        for row in rows:
            durable = not row.get("ephemeral") and row.get("assignee") == os.environ["BEADS_ACTOR"]
            if durable and not row.get("lease_expires_at"):
                try:
                    rearm_claim(binary, row)
                except (KeyError, ValueError, IndexError, subprocess.SubprocessError) as error:
                    print(f"{row['id']}: claim has no verified lease: {error}", file=sys.stderr)
                    lease_failed = True
                    continue
            try:
                record_claim(binary, row, identity)
            except (KeyError, ValueError, IndexError, subprocess.SubprocessError) as error:
                print(f"Claim succeeded; caller attribution could not be recorded: {error}", file=sys.stderr)
            # Wisps may be claimed successfully without a lease.
            if row.get("assignee") == os.environ["BEADS_ACTOR"] and row.get("lease_expires_at"):
                try:
                    if process is not None:
                        start_heartbeat(binary, process, row)
                except OSError as error:
                    print(f"Claim succeeded; could not start heartbeat: {error}", file=sys.stderr)
    if result.returncode:
        sys.stdout.buffer.write(result.stdout)
        explained = False
        if flags[0] == "update" and len(flags) > 1 and BEAD_ID.fullmatch(flags[1]):
            try:
                explained = report_contention(binary, flags[1])
            except (KeyError, ValueError, IndexError, TypeError, OSError, subprocess.SubprocessError):
                print("Could not verify the current holder.", file=sys.stderr)
        # A refused claim gets one line naming the holder in place of the raw
        # 409. Any other failure keeps the native error.
        if not (explained and b"already_claimed" in (result.stderr or b"")):
            sys.stderr.write((result.stderr or b"").decode(errors="replace"))
        return result.returncode
    sys.stderr.write((result.stderr or b"").decode(errors="replace"))
    if want_json:
        print(json.dumps(rows or [], indent=2))
    elif not quiet:
        for row in rows or []:
            if row.get("lease_expires_at") or row.get("ephemeral"):
                print(f"✓ Claimed issue: {row['id']} — {row['title']}")
                if row.get("lease_expires_at") and any(s.startswith("repo:") for s in (row.get("labels") or [])):
                    print(f"For isolated edits, run in the repository: dibs worktree {row['id']}", file=sys.stderr)
        if not rows:
            print("○ No ready work to claim")
    return int(lease_failed)


def hook_claim(binary, bead, log, metadata, process):
    # The hook's real agent ancestor is still present in main(). Once we fork,
    # use that snapshot even after the hook shell and short-lived parents exit.
    with open(log, "a") as output, open(os.devnull) as null:
        if os.fork():
            return 0
        os.setsid()
        os.dup2(null.fileno(), sys.stdin.fileno())
        os.dup2(output.fileno(), sys.stdout.fileno())
        os.dup2(output.fileno(), sys.stderr.fileno())
    try:
        print(f"{time.strftime('%Y-%m-%d %H:%M:%S')} claim {bead}", flush=True)
        return claim(binary, ["update", bead, "--claim"], metadata, process, timeout=10)
    except subprocess.TimeoutExpired:
        print(f"{bead}: claim command timed out", file=sys.stderr)
        return 1


def closing_prior_claim(args, actor, pins):
    """Match only this session's own pre-gateway close, never adopt another holder."""
    if len(args) < 2 or args[0] not in ("close", "done") or not pins.is_file():
        return False
    holders = json.loads(pins.read_text())
    # The native CLI still checks the current owner of every requested issue.
    words = iter(args[1:])
    for arg in words:
        if arg in UPDATE_VALUES or arg in ("--reason", "--reason-file", "-r"):
            next(words, None)
        elif not arg.startswith("-"):
            return holders.get(arg) == actor
    return False


WAIT_USAGE = "Usage: dibs wait <id>... [--any] [--timeout 30m|2h|1d] [--every 30s]"


def duration(text):
    """Seconds in 45s, 30m, 2h or 1d."""
    units = {"s": 1, "m": 60, "h": 3600, "d": 86400}
    if len(text) < 2 or text[-1] not in units or not text[:-1].isdigit():
        raise ValueError(f"{text!r} is not a duration such as 30m. {WAIT_USAGE}")
    return int(text[:-1]) * units[text[-1]]


def wait(binary, args, sleep=time.sleep, clock=time.monotonic, out=sys.stdout):
    """Block until the named beads close, so an agent waits without polling.

    Run it as a background command: the harness wakes the agent when it exits,
    and nothing reads the model while it waits (hub-asra). Prints one line per
    closed bead. Exits 0 when all (or with --any, one) closed, 8 on timeout,
    like `gh event listen`."""
    ids, any_one, timeout, every = [], False, 86400, 30
    i = 0
    while i < len(args):
        if args[i] == "--any":
            any_one = True
        elif args[i] in ("--timeout", "--every") and i + 1 < len(args):
            value = duration(args[i + 1])
            timeout, every = (value, every) if args[i] == "--timeout" else (timeout, value)
            i += 1
        elif args[i].startswith("-"):
            raise ValueError(f"Unknown option {args[i]}. {WAIT_USAGE}")
        else:
            ids.append(args[i])
        i += 1
    if not ids:
        raise ValueError(WAIT_USAGE)
    deadline = clock() + timeout
    reported = set()
    while True:
        done = subprocess.run([binary, "show", *ids, "--json"], capture_output=True, text=True)
        rows = json.loads(done.stdout or "[]") if done.returncode == 0 else None
        if rows is None or {row["id"] for row in rows} != set(ids):
            missing = sorted(set(ids) - {row["id"] for row in rows or []})
            raise ValueError(f"Cannot read {', '.join(missing) or 'the beads'}: check the ids with dibs show. "
                             + (done.stderr.strip() if done.returncode else ""))
        for row in rows:
            if row["status"] == "closed" and row["id"] not in reported:
                reported.add(row["id"])
                print(f"{row['id']} closed: {row.get('close_reason') or '(no reason)'}", file=out, flush=True)
        if len(reported) == len(ids) or (any_one and reported):
            return 0
        if clock() >= deadline:
            print(f"timeout: still open {' '.join(sorted(set(ids) - reported))}", file=out, flush=True)
            return 8
        sleep(min(every, max(deadline - clock(), 0)))


PICKUP_USAGE = """Usage: dibs pickup --label handoff-<agent> -- <command>...
Start an agent only when a task with this label is ready and unclaimed. Run it
every minute on the agent's machine, from cron or, where cron is not installed,
a systemd user timer. For Claude Code, save this as a script and schedule that:
  cd ~/dibs-work && dibs pickup --label handoff-claude -- timeout 1h claude -p \\
    --setting-sources "" --strict-mcp-config --permission-mode dontAsk --tools Bash \\
    --allowedTools "Bash(dibs show:*)" "Bash(dibs update:*)" "Bash(dibs comments:*)" \\
    "Bash(dibs close:*)" "Bash(dibs unclaim:*)"
Add only the commands its tasks need. Anyone who can file a task with this label
can ask it for work. Without the first four flags it also gets every permission
you have given Claude on that machine.
The command gets the task ids and what to do on stdin. It never overlaps itself.
A task still waiting after 3 runs is set to blocked with a note; set it to open
to try again."""
PICKUP_RUNS = 3
PICKUP_BACKOFF = 600


def pickup_prompt(label, ids):
    return (f"Dibs tasks labelled {label} are waiting for you: {' '.join(ids)}\n"
            "Dibs is your shared task list (CLI: dibs). For each id: read it with dibs show <id>, claim it with "
            "dibs update <id> --claim, do only what it asks, record the result with "
            'dibs comments add <id> "<result>", then close it with dibs close <id> --reason "<outcome>". '
            "Run each command on its own, never chained with ; or &&: a strict permission list blocks the whole line. "
            "If a claim is refused, skip that task. If you cannot finish one, comment why and run "
            "dibs unclaim <id>. Work only on these tasks.\n")


def free_dead_claim(binary, bead, session):
    """Release bead if the agent pickup started as session died holding it.
    None: that agent may still be working. True: released. False: nothing to do."""
    shown = subprocess.run([binary, "show", bead, "--json"], capture_output=True, timeout=20)
    rows = json.loads(shown.stdout or b"[]")
    if shown.returncode or not rows:
        return None
    row = rows[0]
    claim = (row.get("metadata") or {}).get("claimed_via") or {}
    if (row["status"] != "in_progress" or claim.get("session") != session
            or claim.get("holder") != row.get("assignee")):
        return False
    # The claim's heartbeat worker holds this lock for as long as the agent lives.
    try:
        with open(heartbeat_lock(bead, row["assignee"])) as beat:
            fcntl.flock(beat, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        return None  # Alive, or no heartbeat to judge by: the lease decides.
    # As that session, so the hub refuses if anyone else holds it by now.
    released = subprocess.run([sys.executable, __file__, binary, "unclaim", bead], stdout=subprocess.DEVNULL,
                              env={**os.environ, "BEADS_CALLER": claim["caller"], "BEADS_CALLER_SESSION": session})
    return True if released.returncode == 0 else None


def pickup(binary, args, now=time.time):
    """One pass: start the command if work is waiting, else exit silently."""
    # An agent allowed to run dibs must not use pickup to run anything else.
    if os.environ.get("DIBS_PICKUP"):
        raise ValueError("dibs pickup cannot run inside an agent that dibs pickup started.")
    split = args.index("--") if "--" in args else len(args)
    flags, command = args[:split], args[split + 1:]
    options = dict(zip(flags[::2], flags[1::2]))
    label = options.pop("--label", "")
    if options or len(flags) % 2 or not command or not re.fullmatch(r"handoff-[a-z0-9-]+", label):
        raise ValueError(PICKUP_USAGE)
    state = Path.home() / ".local/state/dibs/pickup" / f"{label}.json"
    state.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with open(state.with_suffix(".lock"), "w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 0  # The previous run is still working.
        runs = json.loads(state.read_text()) if state.exists() else {}
        for bead, run in runs.items():
            freed = free_dead_claim(binary, bead, run["session"]) if run.get("session") else None
            if freed is not None:
                run.pop("session")
            if freed:
                print(f"{bead}: its agent stopped without finishing; released", flush=True)
                if run["count"] == 1:
                    run["at"] = 0  # Restart at once, but only the first time.
        query = ready_defaults(["ready", "--label", label, "--unassigned", "--limit", "0", "--json"])
        found = subprocess.run([binary, *query], capture_output=True, text=True, timeout=60)
        if found.returncode:
            sys.stderr.write(found.stderr)
            return found.returncode
        waiting = [row["id"] for row in json.loads(found.stdout or "[]") or []]
        # A claimed task is not waiting right now, but its count must survive.
        runs = {bead: run for bead, run in runs.items() if bead in waiting or now() - run["at"] < 7 * 86400}
        due, session = [], str(uuid.uuid4())
        for bead in waiting:
            run = runs.get(bead, {"count": 0, "at": 0})
            if now() - run["at"] < PICKUP_BACKOFF * run["count"]:
                continue
            if run["count"] < PICKUP_RUNS:
                due.append(bead)
                runs[bead] = {"count": run["count"] + 1, "at": now(), "session": session}
                continue
            note = (f"dibs pickup started {Path(command[0]).name} on {os.environ.get('BEADS_HUB_MACHINE', 'this machine')} "
                    f"{PICKUP_RUNS} times and this is still not done. Check its log there, then set this to open to try again.")
            if subprocess.run([binary, "update", bead, "--status", "blocked", "--append-notes", note],
                              stdout=subprocess.DEVNULL).returncode == 0:
                runs.pop(bead)
                print(f"{bead}: {note}", file=sys.stderr)
        # Count the run before starting it, so a crash cannot retry for ever.
        staged = state.with_suffix(".tmp")
        staged.write_text(json.dumps(runs))
        staged.replace(state)
        if not due:
            return 0
        # The agent's own dibs calls must get their own identity, not this one's.
        env = {k: v for k, v in os.environ.items()
               if not k.startswith(("BEADS_", "BD_")) or k == "BEADS_HUB_PROXY"}
        env["DIBS_PICKUP"] = label
        env["BEADS_CALLER_SESSION"] = session  # So a later pass can tell this run's claims.
        env["PATH"] = f"{Path(binary).parent}{os.pathsep}{env.get('PATH', os.defpath)}"
        print(f"{time.strftime('%FT%TZ', time.gmtime())} starting {command[0]} for {' '.join(due)}", flush=True)
        agent = subprocess.run(command, input=pickup_prompt(label, due).encode(), env=env)
        print(f"{time.strftime('%FT%TZ', time.gmtime())} {command[0]} exited {agent.returncode}", flush=True)
        return 0 if agent.returncode == 0 else 1


GATE_USAGE = """Build the human-gate --reason from flags instead of JSON:
  Decision: --authority taste|voice|money|irreversible_risk|permission --question "<one sentence>"
            --why "<one or two sentences>" --option "<label>=<outcome>" --option "<label>=<outcome>"
            [--recommend <label>] (default: the first option) [--you-do "<step>"]... [--detail "<link or id>"]...
  Task:     --what "<one sentence>" --when-where "<when and where>" --step "<step>"...
            --done-when "<check>" [--detail "<link or id>"]...
  Example:  dibs gate create --blocks <id> --authority money --question "Renew the subscription?" \\
              --why "Access ends on Friday." --option "Cancel=Access ends on Friday." --option "Renew=We pay 10 more."

Or pass JSON directly (replace hub-123 with the blocked issue ID):
  dibs gate create --type=human --blocks hub-123 --reason '{"kind":"decision","authority":"money","question":"Renew the subscription?","why":"Access ends on Friday.","you_do":"nothing, just decide","options":[{"label":"Cancel","outcome":"Access ends on Friday.","recommended":true},{"label":"Renew","outcome":"We pay €10 for another month."}]}'
  dibs gate create --type=human --blocks hub-123 --reason '{"kind":"task","what":"Sign in to the app.","when_where":"Laptop, about 2 minutes","steps":["Open Settings → Account → Sign in."],"done_when":"Your name appears in Settings.","details":["Account settings"]}'
"""

# Flag -> (field, repeats). Values are always the next word or after =.
GATE_FLAGS = {
    "--authority": ("authority", False), "--question": ("question", False),
    "--why": ("why", False), "--option": ("options", True), "--recommend": ("recommend", False),
    "--you-do": ("you_do", True), "--what": ("what", False), "--when-where": ("when_where", False),
    "--step": ("steps", True), "--done-when": ("done_when", False), "--detail": ("details", True),
}


def gate_arguments(args):
    """Turn gate create's builder flags into one --reason the hub accepts
    (Principle 5), so an agent need not hand-write the JSON (hub-ngbhz).
    Returns args unchanged when no builder flag is present."""
    if args[:2] != ["gate", "create"]:
        return args
    rest, fields, i = [], {}, 2
    while i < len(args):
        key, equals, value = args[i].partition("=")
        if key not in GATE_FLAGS:
            rest.append(args[i])
            i += 1
            continue
        if not equals:
            if i + 1 >= len(args):
                raise ValueError(f"{key} needs a value.\n{GATE_USAGE}")
            value = args[i + 1]
            i += 1
        i += 1
        field, repeats = GATE_FLAGS[key]
        if repeats:
            fields.setdefault(field, []).append(value)
        else:
            fields[field] = value
    if not fields:
        return args
    if any(arg.split("=")[0] in ("--reason", "-r") or (arg.startswith("-r") and not arg.startswith("--"))
           for arg in rest):
        raise ValueError("Pass either --reason JSON or the builder flags, not both.")
    decision = {"authority", "question", "why", "options", "recommend", "you_do"} & fields.keys()
    task = {"what", "when_where", "steps", "done_when"} & fields.keys()
    if decision and task:
        raise ValueError(f"Use decision flags or task flags, not both.\n{GATE_USAGE}")
    if task:
        required = ["what", "when_where", "steps", "done_when"]
        reason = {"kind": "task", **{key: fields[key] for key in required if key in fields}}
    else:
        required = ["authority", "question", "why", "options"]
        options = []
        for option in fields.get("options", []):
            label, sep, outcome = option.partition("=")
            if not sep:
                raise ValueError(f"--option {option!r} needs <label>=<outcome>.")
            options.append({"label": label.strip(), "outcome": outcome.strip()})
        pick = fields.get("recommend", options[0]["label"] if options else None)
        if options and pick not in [o["label"] for o in options]:
            raise ValueError(f"--recommend {pick!r} names no --option label.")
        for option in options:
            option["recommended"] = option["label"] == pick
        reason = {"kind": "decision", **{key: fields[key] for key in ("authority", "question", "why") if key in fields},
                  "you_do": fields.get("you_do", "nothing, just decide"), "options": options}
    missing = [key for key in required if key not in fields]
    if missing:
        flags = ", ".join("--" + key.replace("_", "-").removesuffix("s") for key in missing)
        raise ValueError(f"Missing {flags}.\n{GATE_USAGE}")
    if "details" in fields:
        reason["details"] = fields["details"]
    return ["gate", "create", *rest, "--reason", json.dumps(reason, ensure_ascii=False)]


def shortcut(args, stdin=sys.stdin):
    """Rewrite a bd shortcut whose native route the hub's HTTP backend does not
    serve into the supported command that does the same (hub-98ax)."""
    if not args or any(arg in ("-h", "--help") for arg in args):
        return args
    command, rest = args[0], args[1:]
    if command in ("defer", "undefer"):
        # The pinned HTTP client implements these writes through update.
        # Let Beads parse dates and clear only a deferred task's status.
        import argparse
        parser = argparse.ArgumentParser(prog="dibs " + command, allow_abbrev=False)
        parser.add_argument("ids", nargs="+")
        parser.add_argument("--json", action="store_true")
        if command == "defer":
            parser.add_argument("--until")
            parser.add_argument("--reason")
        opts = parser.parse_intermixed_args(rest)
        if any(not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,254}", key) for key in opts.ids):
            parser.error("Expected task ids")
        flags = ["--json"] if opts.json else []
        if command == "undefer":
            return ["update", *opts.ids, "--defer=", *flags]
        if opts.until is not None and not opts.until.strip():
            parser.error("--until needs a date")
        if opts.reason is not None:
            if not opts.reason.strip():
                parser.error("--reason needs a note")
            flags.append("--append-notes=" + opts.reason)
        return ["update", *opts.ids, "--status=deferred", "--defer=" + (opts.until or ""), *flags]
    if command == "q":
        # q prints only the new id; create --silent does too.
        return ["create", *rest, "--silent"]
    if command == "priority" and len(rest) == 2:
        return ["update", rest[0], "--priority", rest[1]]
    if command == "tag" and len(rest) == 2:
        return ["label", "add", *rest]
    if command == "note" and rest:
        bead, words = rest[0], rest[1:]
        if words[:1] == ["--stdin"]:
            text = stdin.read()
        elif words[:1] == ["--file"] and len(words) == 2:
            text = Path(words[1]).read_text()
        elif words[:1] and words[0].startswith("--file="):
            text = Path(words[0].partition("=")[2]).read_text()
        else:
            text = " ".join(words)
        return ["update", bead, "--append-notes", text.rstrip("\n")]
    return args


def groom_plan(plan):
    """Validate the entire plan before the first write, including later windows."""
    if not isinstance(plan, list) or not plan:
        raise ValueError("expected a nonempty JSON array")
    seen = set()
    for item in plan:
        if not isinstance(item, dict) or set(item) != {"before", "changes"}:
            raise ValueError("each entry needs exactly before and changes")
        before, changes = item["before"], item["changes"]
        bead = before["id"]
        if not re.fullmatch(r"[a-zA-Z0-9][\w.-]*-[\w.-]+", bead) or bead in seen:
            raise ValueError(f"invalid or duplicate id: {bead}")
        seen.add(bead)
        groom_state(before)
        if not before["revision"] or before["status"] != "open" or before.get("assignee"):
            raise ValueError(f"{bead}: start from an open, unassigned show --json snapshot")
        if not isinstance(changes, dict) or not changes or changes.keys() - {
            "priority", "append_notes", "parent", "labels"
        }:
            raise ValueError(f"{bead}: unsupported or empty changes")
        priority = changes.get("priority", before["priority"])
        if type(priority) is not int or priority not in range(5):
            raise ValueError(f"{bead}: expected priority 0 through 4")
        if "append_notes" in changes:
            note = changes["append_notes"]
            if not isinstance(note, str) or not note.strip() or "\0" in note:
                raise ValueError(f"{bead}: expected nonempty append_notes")
        if "parent" in changes and not isinstance(changes["parent"], str):
            raise ValueError(f"{bead}: expected parent id or empty string")
        labels = changes.get("labels", [])
        if not isinstance(labels, list) or not all(isinstance(s, str) for s in labels):
            raise ValueError(f"{bead}: expected an array of labels")
    return plan


def groom_state(row):
    # Ignore server timestamps, revision and computed counts. Retain the source
    # links and relationship information even for priority-only changes.
    return {
        "priority": row["priority"], "notes": row.get("notes") or "",
        "parent": row.get("parent") or "", "labels": sorted(row.get("labels") or []),
        "external_ref": row.get("external_ref"), "description": row.get("description"),
        "dependencies": sorted((d["id"], d["dependency_type"])
                               for d in row.get("dependencies") or []
                               if d["dependency_type"] != "parent-child"),
    }


def groom_item(binary, before, changes, apply):
    bead = before["id"]
    desired = {**before, **changes}
    flags = []
    if "priority" in changes:
        flags.append(f"--priority={changes['priority']}")
    if "append_notes" in changes:
        note = changes["append_notes"]
        desired["notes"] = "\n".join(filter(None, [before.get("notes"), note]))
        flags.append(f"--append-notes={note}")

    original, expected = groom_state(before), groom_state(desired)

    def command(*args):
        result = subprocess.run([binary, *args, "--json"], capture_output=True,
                                text=True, timeout=30)
        if result.returncode:
            error = result.stderr + result.stdout
            if re.search(r"\b429\b|rate limit|too many requests", error, re.I):
                # The CLI can discard the header. Fall back to the gateway window.
                delay = re.search(r"retry-after\s*[:=]\s*(\d+)", error, re.I)
                seconds = int(delay[1]) if delay else 60
                print(f"{bead}: rate limited, waiting {seconds}s before exit", file=sys.stderr)
                time.sleep(seconds)
                raise ValueError("rate limited, resume this window")
            if result.returncode != 13:
                raise ValueError(f"{args[0]} failed, resume this window after checking access")
            if args[0] == "show":
                raise ValueError("could not read issue")
        return result.stdout

    def read():
        row, = json.loads(command("show", bead))
        if row["id"] != bead:
            raise ValueError("unexpected issue id")
        return row

    def classify(row):
        if row.get("assignee") or row["status"] == "in_progress":
            return "claimed"
        if row["status"] != "open":
            return "conflict"
        if groom_state(row) == expected:
            return "verified"
        return "conflict"

    current = read()
    state = classify(current)
    if (state != "conflict" or current["status"] != "open"
            or current["revision"] != before["revision"]
            or groom_state(current) != original):
        return state
    # Stock label and parent operations run outside the guarded field update.
    # Never apply just the field portion of a mixed change.
    if any(original[k] != expected[k] for k in ("parent", "labels")):
        return "unguarded"
    if not apply:
        return "ready"
    command("update", bead, "--if-revision", str(current["revision"]), *flags)
    return classify(read())


def groom(binary, args):
    import argparse
    parser = argparse.ArgumentParser(prog="dibs groom", allow_abbrev=False,
                                     description="Check ten planned edits at a time.")
    parser.add_argument("plan", type=Path)
    parser.add_argument("--offset", type=int, default=0)
    parser.add_argument("--apply", action="store_true")
    options = parser.parse_args(args)
    index = options.offset
    try:
        plan = groom_plan(json.loads(options.plan.read_text()))
        if not 0 <= index < len(plan):
            raise ValueError("offset outside plan")
        failed = False
        for index in range(options.offset, min(options.offset + 10, len(plan))):
            item = plan[index]
            state = groom_item(binary, item["before"], item["changes"], options.apply)
            print(json.dumps({"index": index, "id": item["before"]["id"], "state": state}), flush=True)
            failed |= state not in ("verified", "ready")
        if index + 1 < len(plan):
            print(f"next window: --offset {index + 1}", file=sys.stderr)
        return int(failed)
    except (OSError, ValueError, KeyError, TypeError, subprocess.TimeoutExpired) as error:
        print(f"groom stopped at offset {index}: {error}", file=sys.stderr)
        return 2


def install_dependencies(root):
    """Install a new worktree's locked npm dependencies, so tests run at once.

    A fresh worktree has no node_modules. Install without lifecycle scripts, from
    the lockfile, into each tree that has one (the repository root and hub/).
    Output goes to stderr because stdout carries only the worktree path. A failed
    install is a warning: the worktree is still usable and can retry by hand.
    """
    for tree in (".", "hub"):
        folder = root / tree
        if folder.is_symlink() or not (folder / "package-lock.json").is_file():
            continue
        try:
            subprocess.run(["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund", "--prefix", str(folder)],
                           stdout=sys.stderr, stderr=sys.stderr, check=True, timeout=300)
        except (OSError, subprocess.SubprocessError) as error:
            print(f"Dependency install failed in {folder}: {error}. Retry from {root} with npm run setup.", file=sys.stderr)


def task_worktree(binary, bead):
    """Only explicit repository work needs Git. Never change the caller's checkout."""
    if not BEAD_ID.fullmatch(bead):
        raise ValueError("Use the full task id.")

    def binding():
        row, = json.loads(subprocess.check_output([binary, "show", bead, "--json"], timeout=15))
        if (row["id"] != bead or row["status"] != "in_progress" or
                row.get("assignee") != os.environ["BEADS_ACTOR"] or not row.get("started_at") or
                not row.get("lease_expires_at") or
                datetime.fromisoformat(row["lease_expires_at"].replace("Z", "+00:00")).timestamp() <= time.time()):
            raise ValueError("An active claim by this CLI session is required.")
        repos = [label[5:] for label in row.get("labels", []) if label.startswith("repo:")]
        if len(repos) != 1 or not re.fullmatch(r"(?!\.{1,2}$)[\w.][\w.-]*", repos[0], re.ASCII):
            raise ValueError("Expected one repo:<name> label.")
        lock = heartbeat_lock(bead)
        generation = lock.read_bytes().hex() if lock.exists() else ""
        return repos[0], (row["started_at"], generation)

    def git(*args, cwd=None):
        return subprocess.check_output(["git", *args], cwd=cwd, text=True).rstrip("\n")

    repo, started = binding()
    for flag in ([], ["--push"]):
        remote = git("remote", "get-url", *flag, "origin").rstrip("/")
        name = remote.rsplit("/", 1)[-1].removesuffix(".git")
        if name != repo and (repo, name) != ("beads-hub", "dibs"):
            raise ValueError("The task repository does not match origin.")
    common = Path(git("rev-parse", "--git-common-dir")).resolve()
    key = digest(json.dumps([str(common), bead, started, os.environ["BEADS_ACTOR"]]))
    branch = f"dibs/{bead}-{key}"
    git("check-ref-format", "--branch", branch)
    root = Path.home() / ".local/share/dibs/worktrees" / f"{bead}-{key}"
    if not root.exists():
        root.parent.mkdir(parents=True, exist_ok=True)
        ref = f"refs/dibs/{key}"
        git("fetch", "--no-write-fetch-head", "origin", f"+HEAD:{ref}")
        base = git("rev-parse", "--verify", ref)
        git("update-ref", "-d", ref, base)
        git("worktree", "add", "-b", branch, str(root), base)
        install_dependencies(root)
    if (root.is_symlink() or Path(git("rev-parse", "--show-toplevel", cwd=root)) != root.resolve() or
            Path(git("rev-parse", "--path-format=absolute", "--git-common-dir", cwd=root)).resolve() != common or
            git("symbolic-ref", "HEAD", cwd=root) != "refs/heads/" + branch):
        raise ValueError(f"Unexpected checkout at {root}. Left untouched.")
    if binding() != (repo, started):
        raise ValueError("Claim changed. Recheck ownership before editing.")
    print(root)


def finish_worktree(folder):
    """Remove a linked worktree once GitHub has its work. Nothing local may be lost."""
    def git(*args):
        return subprocess.check_output(["git", "-C", folder, *args], text=True).rstrip("\n")

    root = git("rev-parse", "--show-toplevel")
    gitdir, common = git("rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir").split("\n")
    if gitdir == common:
        raise ValueError(f"{root} is the main checkout, not a worktree.")
    if git("status", "--porcelain", "--untracked-files=all"):
        raise ValueError(f"{root} has uncommitted changes. Commit and push them first.")
    # git worktree remove deletes ignored files without asking.
    for name in git("ls-files", "-z", "-o", "-i", "--exclude-standard").split("\0"):
        if Path(name).name.startswith(".env") and not (Path(root) / name).is_symlink():
            raise ValueError(f"{name} is ignored by Git and would be lost. Move it first.")
    head = git("rev-parse", "HEAD")
    # GitHub only knows a pushed commit, so an answer also proves the push.
    found = subprocess.run(["gh", "api", f"repos/{{owner}}/{{repo}}/commits/{head}/pulls"], cwd=root,
                           capture_output=True, text=True, timeout=30)
    pulls = json.loads(found.stdout) if found.returncode == 0 else []
    if not any(pr["state"] == "open" or pr.get("merged_at") for pr in pulls):
        raise ValueError(f"No open or merged PR on GitHub has commit {head[:9]}. Push it and open the PR first.")
    main = git("worktree", "list", "--porcelain", "-z").split("\0")[0].removeprefix("worktree ")
    os.chdir(main)
    subprocess.run(["git", "worktree", "remove", root], check=True)  # Never --force.
    print(f"Removed {root}. The branch stays. Continue from {main}")


HELD_CLOSE = re.compile(r'cannot close (\S+): assignee is "([^"]+)", '
                        r'(?:actor is "[^"]+"|and the server did not accept this caller as the assignee); reclaim or use --force to override')


def explain_held_close(match):
    """The native advice, reclaim or --force, is refused by the hub. Say what works."""
    bead, holder = match.groups()
    actor = os.environ["BEADS_ACTOR"]
    if holder.partition("/")[0] != actor.partition("/")[0]:
        return f"cannot close {bead}: {holder} holds it. Leave it with them."
    return (f"cannot close {bead}: another session on this machine holds it ({holder}, you are {actor}). "
            "If another agent is working there, leave it. If you claimed it in an earlier shell, each new shell "
            "counts as a new session. Set the same two values in every command of a job: "
            "export BEADS_CALLER=<your name> BEADS_CALLER_SESSION=<one id for this job>. "
            f"The old claim lapses minutes after its shell ends; when dibs show {bead} says open, "
            "claim it again with those set and close it.")


# Native commands that can end a claim this session holds.
ENDS_CLAIM = ("close", "done", "unclaim", "duplicate", "supersede")
# The hub refuses --force on a release. Name the way that works.
FORCE_RELEASE = re.compile(r" — pass --force only if their claim is abandoned \([^)]*\)")


def end_claims(binary, args):
    result = subprocess.run([binary, *args], stderr=subprocess.PIPE)
    status = result.returncode
    errors = HELD_CLOSE.sub(explain_held_close, (result.stderr or b"").decode(errors="replace"))
    sys.stderr.write(FORCE_RELEASE.sub(", or ask the owner to release it from /admin", errors))
    # A reason or another option value can itself be a task ID. Confirm the
    # claim ended before signalling a worker, including on partial success.
    for bead in set(args[1:]):
        if not BEAD_ID.fullmatch(bead):
            continue
        lock = heartbeat_lock(bead)
        try:
            if not lock.exists():
                continue
            row, = json.loads(subprocess.check_output(
                [binary, "show", bead, "--json"], stderr=subprocess.DEVNULL, timeout=5))
            if row["id"] == bead and row["status"] != "in_progress":
                lock.unlink(missing_ok=True)
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
            pass  # The worker can still detect the lost lease at renewal.
    return status


def in_dibs_terms(output, rename):
    """Native output names its own command, bd. Through this wrapper the
    command is dibs, and a plain bd on the same machine may be another tool.
    Drop the tip to run bd setup, which a hub client must not, and where the
    output is the CLI's own text rather than task titles, name dibs."""
    kept = b"".join(line for line in output.splitlines(keepends=True)
                    if not (b"bd setup" in line and re.match(rb"[^a-zA-Z0-9]*tip:", line, re.I)))
    return re.sub(rb"(?<![\w/.-])bd (?=[a-z])", b"dibs ", kept) if rename else kept


def relay(binary, args, rename):
    """Run a short native command and show its output in dibs terms."""
    result = subprocess.run([binary, *args], capture_output=True)
    structured = any(arg in ("--json", "--json=true") for arg in args)
    sys.stdout.buffer.write(result.stdout if structured else in_dibs_terms(result.stdout, rename))
    sys.stderr.buffer.write(in_dibs_terms(result.stderr, rename))
    return result.returncode


# Starts the note the hub puts on a P1 bug no worker will take (hub/policy.js).
UNQUEUED_NOTE = "Not queued when filed:"


def create_bug(binary, args):
    """Create a bug, then show its filer the hub's note that nobody will take it.
    The hub decides; native output leaves notes out, so read the bead back."""
    result = subprocess.run([binary, *args], stdout=subprocess.PIPE)
    sys.stdout.buffer.write(result.stdout)
    sys.stdout.flush()
    if result.returncode:
        return result.returncode
    try:
        text = result.stdout.decode()
        try:
            row = json.loads(text)
        except ValueError:
            bead = next(word for word in re.split(r"[^\w.-]+", text) if BEAD_ID.fullmatch(word))
            row = json.loads(subprocess.check_output([binary, "show", bead, "--json"],
                                                     stderr=subprocess.DEVNULL, timeout=5))
        row = row[0] if isinstance(row, list) else row
        for line in (row.get("notes") or "").splitlines():
            if line.startswith(UNQUEUED_NOTE):
                print(f"{row['id']}: {line}", file=sys.stderr)
    except (StopIteration, ValueError, KeyError, IndexError, AttributeError, OSError, subprocess.SubprocessError):
        pass  # The bug is filed and keeps its note; a failed hint must not fail the create.
    return 0


def ready_defaults(args):
    end = args.index("--") if "--" in args else len(args)
    flags = args[1:end]
    if args[0] == "list":
        ready = next((arg for arg in reversed(flags) if arg.partition("=")[0] == "--ready"), "")
        if ready.lower() not in ("--ready", "--ready=true", "--ready=t", "--ready=1"):
            return args
    policy = json.loads(Path(__file__).with_name("beads-ready.json").read_text())
    defaults = []
    if not any(arg.partition("=")[0] in ("-t", "--type", "--exclude-type") for arg in flags):
        defaults.append("--exclude-type=" + policy["exclude_type"])
    # Naming the excluded label explicitly opts back in.
    if not any(policy["exclude_label"] in arg for arg in flags):
        defaults.append("--exclude-label=" + policy["exclude_label"])
    return args[:end] + defaults + args[end:]


def show_activity(args):
    from urllib.parse import urlencode
    import argparse
    parser = argparse.ArgumentParser(prog="dibs activity", description=(
        "Read current and expired claims, blocked work, ready IDs and human gates in one request. "
        "Counts cover the returned page only. A missing section is not a zero count."))
    parser.add_argument("--label", "-l", action="append", default=[], help="require every label, repeated or comma-separated")
    parser.add_argument("--label-any", action="append", default=[], help="require at least one label, repeated or comma-separated")
    parser.add_argument("--json", action="store_true", help="same snapshot as the MCP activity tool")
    options = parser.parse_args(args)
    query = urlencode([(key, label) for key in ("label", "label_any")
                       for group in getattr(options, key) for label in group.split(",")])
    env = os.environ
    try:
        url = env["BEADS_HUB_URL"]
        project = env["BEADS_HUB_PROJECT"]
        if not project:
            target = json.loads((Path(env["BEADS_DIR"]) / "http_target.json").read_text())
            if target["url"].rstrip("/") != url:
                raise ValueError("Space mismatch")
            project = target.get("expect_project_id")
        ca = env.get("BEADS_HUB_CA_FILE")
        token = Path(env["BEADS_HUB_TOKEN_FILE"]).read_text().strip()
        result = subprocess.run([
            "curl", "-qfsS", *(["--cacert", ca] if ca else []), "--max-time", "20", "-H", "@-",
            *(["-H", f"Bd-Project-Id: {project}"] if project else []), url + "/v0/beads/activity" + ("?" + query if query else "")
        ], input=f"Authorization: Bearer {token}\n", text=True, capture_output=True, check=True)
        data = json.loads(result.stdout)
        if options.json:
            print(result.stdout.strip())
            return 0
        print("Dibs activity at", data["as_of"])
        for name in ("work", "ready", "inbox"):
            group = data[name]
            if "unavailable" in group:
                print(name, "unavailable", group["unavailable"])
                continue
            suffix = " (truncated)" if group["truncated"] else ""
            if name == "work":
                print(" · ".join(f"{n} {key}" for key, n in group["counts"].items()) + suffix)
                for holder, ids in group["holders"].items():
                    print(" ", holder, *ids)
                for key in ("expired", "unleased", "blocked"):
                    if group[key]:
                        print(" ", key, *(item["id"] for item in group[key]))
            else:
                print(group["count"], name + suffix)
                if name == "inbox":
                    for item in group["items"]:
                        print(" ", item["id"], item["headline"])
                elif group["items"]:
                    print(" ", *(item["id"] for item in group["items"]))
    except (OSError, KeyError, ValueError, TypeError, subprocess.SubprocessError):
        print("Cannot read activity. Check hub availability, version and Space list access.", file=sys.stderr)
        return 1
    return 0


def main(machine, binary, args):
    if args[:1] == ["activity"]:
        return show_activity(args[1:])
    try:
        process, ancestor_tool = owner(os.getppid(), processes("-ax"), caller=os.environ.get("BEADS_CALLER"))
    except (OSError, ValueError, subprocess.SubprocessError):
        process, ancestor_tool = None, None
    actor, metadata = identity(machine, os.environ, process, ancestor_tool)
    if os.environ.get("BEADS_HUB_SESSION_TOKEN"):
        # The gateway derives the lease holder from the credential, ignoring --actor.
        nonce = hashlib.sha256(actor.encode()).hexdigest()
        tool = actor.split("/")[1]
        os.environ["BEADS_HUB_LEASE"] = f".{tool}.{nonce}"
        # bd checks the local actor before sending a close. Existing workers
        # can finish old claims while new ones use the gateway session hash.
        pins = Path.home() / ".config/beads-hub" / f"{machine}.holders.json"
        if not closing_prior_claim(args, actor, pins):
            actor = f"{machine}/{tool}/{digest(nonce)}"
    os.environ["BEADS_ACTOR"] = actor
    if args[:1] == ["groom"]:
        return groom(binary, args[1:])
    touch_named_claims(args[1:])
    if args[:1] == ["worktree"]:
        done = args[1:2] == ["--done"] and len(args) <= 3
        if not done and (len(args) != 2 or args[1].startswith("-")):
            print("Usage: dibs worktree <id> (after claiming a repo task with this CLI)\n"
                  "       dibs worktree --done [path] (once its PR is open: remove the worktree)", file=sys.stderr)
            return 0 if args[1:] in (["--help"], ["-h"]) else 2
        if done:
            try:
                return finish_worktree(args[2] if len(args) == 3 else ".")
            except (ValueError, KeyError, OSError, subprocess.SubprocessError) as error:
                print(f"Worktree kept: {error}", file=sys.stderr)
                return 1
        try:
            return task_worktree(binary, args[1])
        except (ValueError, KeyError, OSError, subprocess.SubprocessError) as error:
            print(f"Cannot bind worktree: {error}", file=sys.stderr)
            return 1
    args = shortcut(args)
    if args[:2] == ["gate", "create"]:
        if any(arg in ("-h", "--help") for arg in args):
            print(GATE_USAGE, flush=True)
        else:
            try:
                args = gate_arguments(args)
            except ValueError as error:
                print(error, file=sys.stderr)
                return 2
    if args and args[0] == "wait":
        if any(arg in ("-h", "--help") for arg in args):
            print(WAIT_USAGE + "\n" + wait.__doc__.split("\n\n")[1].replace("    ", ""))
            return 0
        try:
            return wait(binary, args[1:])
        except ValueError as error:
            print(error, file=sys.stderr)
            return 2
    if args and args[0] == "pickup":
        if args[1:2] in (["-h"], ["--help"]):
            print(PICKUP_USAGE)
            return 0
        try:
            return pickup(binary, args[1:])
        except (ValueError, OSError, subprocess.SubprocessError) as error:
            print(error, file=sys.stderr)
            return 2
    if len(args) == 3 and args[0] == "--task-hook-claim":
        return hook_claim(binary, args[1], args[2], metadata, process)
    if args and args[0] in ("ready", "list"):
        args = ready_defaults(args)
    if args and args[0] in ("search", "list", "children", "stale"):
        read = Path(__file__).with_name("beads-read.py")
        os.execv(sys.executable, [sys.executable, str(read), binary, *args])
    native = ("--help", "-h", "--db", "--database", "--global", "-C", "--directory", "--actor")
    if args and args[0] in ("ready", "update"):
        end = args.index("--") if "--" in args else len(args)
        if not any(arg.split("=")[0] in native or arg.startswith("-C") for arg in args[:end]):
            if args[0] == "update":
                args = update_arguments(args, machine, actor)
            end = args.index("--") if "--" in args else len(args)
            claims = [arg for arg in args[:end] if arg.split("=")[0] == "--claim"]
            if claims and claims[-1] in ("--claim", "--claim=true"):
                status = claim(binary, args, metadata, process)
                warning = claim_warning(process, ancestor_tool, metadata) if status == 0 else None
                if warning:
                    print(warning, file=sys.stderr)
                return status
    if args and args[0] in ENDS_CLAIM and os.environ.get("BEADS_DIR"):
        return end_claims(binary, args)
    flags = args[:args.index("--")] if "--" in args else args
    if args[:1] in (["gate"], ["help"]) or any(arg in ("-h", "--help") for arg in flags):
        if args[:1] in (["create"], ["new"]) or args[:2] in (["help", "create"], ["help", "new"]):
            print(GRAPH_HELP, flush=True)
        return relay(binary, args, rename=True)
    if args[:1] == ["ready"]:
        return relay(binary, args, rename=False)
    if args and args[0] in ("create", "new"):
        if sum(flag.partition("=")[0] == "--graph" for flag in flags) > 1:
            print("Supply one --graph plan per transaction.", file=sys.stderr)
            return 2
        for index, flag in enumerate(flags):
            if flag.partition("=")[0] == "--graph":
                try:
                    return create_graph(binary, args, index, metadata)
                except (ValueError, KeyError, TypeError, AttributeError, IndexError, OSError) as error:
                    print(f"Invalid graph: {error}", file=sys.stderr)
                    return 2
        try:
            args = create_arguments(args, metadata)
        except (ValueError, TypeError, AttributeError, IndexError, OSError):
            pass  # Keep the native CLI diagnostics for invalid metadata.
        if any(flag.rpartition("=")[2] in ("bug", "-tbug") for flag in flags):
            return create_bug(binary, args)
    os.execv(binary, [binary, *args])


if __name__ == "__main__":
    if sys.argv[1] == "--heartbeat-worker":
        binary, fd, pid, started, bead = sys.argv[2:7]
        idle = int(sys.argv[7]) if len(sys.argv) > 7 else None
        heartbeat(binary, int(fd), int(pid), started, bead, idle)
    else:
        binary, *args = sys.argv[1:]
        machine = os.environ.get("BEADS_HUB_MACHINE") or os.environ["BEADS_ACTOR"]
        sys.exit(main(machine, binary, args))
