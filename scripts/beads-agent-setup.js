import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HUB_GUIDANCE = [
  '## Shared Dibs task list',
  '',
  'For shared work, prefer the local Dibs CLI (`dibs` or `bdh`) when configured for the intended hub and Space. Keep the same client and identity from claim through close. Never retry a failed write through another client.',
  'Without a configured CLI, use an authorized Dibs MCP connector. Check list_spaces and use the granted space tools. When work__create offers session_id "new", use it for a first write to start and create together. Otherwise call work__start_session once per agent run if available before writing. Reuse the returned session_id for every subsequent work write. Renew long claims with work__heartbeat about once a minute while active if granted. Stop and recheck ownership after any lapse.',
  'For unrelated work, never prompt for invites, run discovery or install software just because Dibs is missing. If shared work requires a connection from chat, direct the owner to Connect a workspace → Copy MCP address. Pair a machine only when explicitly requested; if trusted discovery fails, ask for Copy invite for an agent. Never start a local trial to join an existing hub.',
  'CLI commands: `dibs ready`, `dibs show <id>`, `dibs update <id> --claim`, `dibs close <id>`. Never run plain `bd setup` in a hub-connected repository.',
  'A task id is the prefix hub-, followed by a short code of letters and digits, such as hub-x1y2z, or hub-x1y2z.3 for a child task. A message that is only a task id names a Dibs task: read it with `dibs show <id>` or the MCP show tool before searching anywhere else.',
  'When DIBS_STOP_HANDOFF=1, share an intentional progress note only by making the entire final reply one line: Dibs handoff hub-x1y2z: <shareable summary>. Use the exact task id you hold. Omit private details.',
  'Before starting a shared fix or opening its PR, claim the bead via the CLI or work__claim unless your supervisor already claimed it for you. Stop if the claim fails. Include `Bead: <id>` on its own line in the PR body.',
  'Use `dibs prime` to refresh context manually. Run any Beads commands shown in that output with `dibs`.',
  'Separate projects live in hub spaces rather than the work queue: `dibs health` lists them and whether this machine may use each, and `dibs --space <name> <command>` runs a command in one.',
  'To see why a past task went the way it did, get `worker_session`, or else `claimed_via.session`, from `dibs show <id>`. On the machine that ran it, open that ID with whatever session tool is installed, or find the transcript file with that ID in its name.',
  '`dibs` writes straight to the hub, so task changes need no Git commit or push. If a command fails, run `dibs health`; if it reports a refused token, ask the owner instead of re-enrolling.',
  'Before designing, state the need and how you’ll know the change helped.',
  'Put anything needing the owner in the inbox as a human gate (work__gate or `dibs gate create --type=human --blocks <id> --reason "<decision or task JSON from dibs conventions>"`) instead of asking in chat. For unattended work, use the label `dibs conventions` names for it, if it names one, instead of opening a terminal session.'
].join('\n');
const BEGIN = '<!-- BEGIN BEADS HUB SETUP -->';
const END = '<!-- END BEADS HUB SETUP -->';
const HOOK_COMMAND = 'exec "$HOME/.local/bin/bdh" agent-hook';
const CLAUDE_EVENTS = {
  PreToolUse: 'Bash',
  SessionStart: '',
  PreCompact: '',
  UserPromptSubmit: '',
  Stop: ''
};
const LEGACY_CLAUDE_HOOKS = [
  'bd prime',
  'bd prime --stealth',
  'bd prime --hook-json',
  'bd prime --stealth --hook-json'
];
const HOOK_ERROR = 'Dibs context refresh failed. Check dibs connectivity.';
const CODEX_EVENTS = {
  PreToolUse: 'Bash',
  SessionStart: 'startup|resume|clear',
  PreCompact: 'manual|auto',
  PostCompact: 'manual|auto',
  UserPromptSubmit: '',
  Stop: ''
};
const BDH_PATH = join(homedir(), '.local/bin/bdh');

// The installed setup command is distributed as a single .mjs file.
// The installer pins this file, which generates the hook that pins the
// installer. Verify this file's exact digest separately to break the cycle.
const setupDigest = createHash('sha256')
  .update(readFileSync(new URL(import.meta.url)))
  .digest('hex');
// Stamped at release preparation. A signed hook contains no release-specific bytes.
const installerKey = '';
const downloadInstaller = installerKey
  ? String.raw`    nonce = os.urandom(32).hex()
    response = subprocess.check_output(
        ["curl", "-qfsS", *trust, "--max-time", "15", f"https://{host}/install/v2?nonce={nonce}"],
        env=download,
    )
    # Node is already required by the installer. Only verified bytes reach Bash.
    script = subprocess.check_output(["node", "-e", """
const {createHash, verify} = require('node:crypto');
const {installer, witness, signature, proof} = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
if (typeof installer !== 'string' || typeof witness !== 'string') process.exit(1);
function valid(pin, message, sig) {
    return verify(null, Buffer.from(message), {
        key: Buffer.from(pin, 'base64'), format: 'der', type: 'spki'
    }, Buffer.from(sig, 'base64'));
}
const digest = createHash('sha256').update(installer).digest('hex');
if (!valid('${installerKey}', 'dibs-installer-v1:' + digest + ':' + witness, signature) ||
    !valid(witness, 'dibs-challenge-v1:' + process.argv[1], proof)) process.exit(1);
process.stdout.write(installer);
""", nonce], input=response, env=download)`
  : String.raw`    script = subprocess.check_output(
        ["curl", "-qfsS", *trust, "--max-time", "15", f"https://{host}/install/v2"],
        env=download,
    )
    own = b"${setupDigest}  beads-agent-setup.js"
    if script.count(own) != 1:
        raise ValueError("Refresh the Dibs setup hook. Client release mismatch.")
    canonical = script.replace(own, b"0" * 64 + b"  beads-agent-setup.js")
    if hashlib.sha256(canonical).hexdigest() != digest:
        raise ValueError("Refresh the Dibs setup hook. Installer release mismatch.")`;
const CLOUD_SCRIPT = String.raw`# Generated by bdh setup. Run only from a trusted checkout.
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

home = Path.home()
config = home / ".config/beads-hub"
binary = home / ".local/bin/bdh"
${
  installerKey
    ? ''
    : String.raw`
digest = "0000000000000000000000000000000000000000000000000000000000000000"`
}


def pinned_ca():
    """Decision 0007: the owner's CA bytes, only if they match the pin."""
    path = os.environ.get("BEADS_HUB_CA")
    if not path:
        return None
    pin = os.environ.get("BEADS_HUB_CA_SHA256", "")
    if not re.fullmatch("[a-f0-9]{64}", pin):
        raise ValueError("Set BEADS_HUB_CA_SHA256 to the CA checksum the owner gave you with BEADS_HUB_CA.")
    try:
        ca = Path(path).read_bytes()
    except OSError:
        raise ValueError("Cannot read BEADS_HUB_CA. Give the path to the owner's CA file.") from None
    if hashlib.sha256(ca).hexdigest() != pin:
        raise ValueError("BEADS_HUB_CA does not match BEADS_HUB_CA_SHA256. Get both from the owner again.")
    return ca


def configured_host():
    if os.environ.get("BEADS_HUB_HOST"):
        return os.environ["BEADS_HUB_HOST"]
    for name in ("host", "issuer"):
        path = config / name
        if path.is_file():
            return path.read_text().strip()
    return None


def lookup(*args):
    return json.loads(subprocess.check_output(
        args, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5,
    ))


def discover():
    # Only the owner can designate a directory. Never use checkout remotes,
    # arbitrary tailnet machine names or shared repositories as authority.
    host = configured_host()
    if host is not None:
        return host
    try:
        status = lookup("tailscale", "status", "--json")
        peers = [p for p in (status.get("Peer") or {}).values()
                 if "tag:dibs-hub" in (p.get("Tags") or [])]
    except (OSError, ValueError, subprocess.SubprocessError):
        peers = []
    if len(peers) > 1:
        raise ValueError("Multiple tagged hubs. Set BEADS_HUB_HOST to choose one.")
    if peers:
        return peers[0]["DNSName"].rstrip(".")
    gh = ("gh", "api", "--hostname", "github.com")
    try:
        user = lookup(*gh, "user")
        name = user["login"] + "/dibs-home"
        repo = lookup(*gh, "repos/" + name)
        if (repo["private"] is True and not repo["fork"] and
                repo["owner"]["id"] == user["id"] and repo["full_name"] == name):
            url = re.fullmatch(r"https://([a-zA-Z0-9.-]+)/join", repo.get("homepage") or "")
            if url:
                return url[1]
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        pass
    raise ValueError("No trusted Dibs hub found. On the owner page, choose Copy invite for an agent. A local trial cannot join an existing hub.")


def install(pair=None):
    host = discover() if pair else os.environ.get("BEADS_HUB_HOST") or (config / "host").read_text().strip()
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9.-]+", host):
        raise ValueError("Invalid Dibs host.")
    config.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (config / "bootstrap.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if binary.exists():
            if pair and not os.access(binary, os.X_OK):
                raise ValueError("Repair the existing Dibs client before pairing.")
            return
        if not pair and (config / "enrolling.token").exists():
            return
        if pair and any(config.glob("*.gateway.token")):
            raise ValueError("Existing client credentials found. Repair the installed client before pairing.")
        ca = pinned_ca()
        env = os.environ.copy()
        key = env.pop("BEADS_CLOUD_TOKEN", None)
        trust = []
        if ca is not None:
            # Use the checked bytes, not the path, for the download and installer.
            handle, path = tempfile.mkstemp(dir=config, suffix=".pem")
            with os.fdopen(handle, "wb") as file:
                file.write(ca)
            env["BEADS_HUB_CA"] = path
            trust = ["--cacert", path]
        try:
            fetch_and_run(host, env, key, trust, pair)
        finally:
            if trust:
                Path(trust[1]).unlink(missing_ok=True)


def fetch_and_run(host, env, key, trust, pair):
    download = env.copy()
    if proxy := env.get("BEADS_HUB_PROXY"):
        download.update(https_proxy=proxy, HTTPS_PROXY=proxy, no_proxy="", NO_PROXY="")
${downloadInstaller}
    env["BEADS_HUB_HOST"] = host
    if pair:
        args = ["--session"] if pair == "--pair-session" else []
    else:
        env["BEADS_CLOUD_TOKEN"] = key
        args = ["--no-wait"]
    subprocess.run(["bash", "-s", "--", *args], input=script, env=env, check=True)


if sys.argv[1:] in (["--pair"], ["--pair-session"]):
    if os.access(binary, os.X_OK):
        sys.exit(0)
    if os.environ.get("BEADS_CLOUD_TOKEN"):
        sys.exit("Use the configured cloud identity. Do not pair a second client.")
    try:
        install(sys.argv[1])
    except BlockingIOError:
        sys.exit("Dibs connection already in progress.")
    except ValueError as error:
        sys.exit(str(error))
    except (OSError, subprocess.SubprocessError):
        sys.exit("Dibs pairing did not finish. Check hub access and retry.")
    sys.exit(0)


if re.fullmatch("[a-f0-9]{64}", os.environ.get("BEADS_CLOUD_TOKEN", "")):
    if sys.argv[1:] == ["--install"]:
        try:
            install()
        except BlockingIOError:
            sys.exit(0)
        except (OSError, ValueError, subprocess.SubprocessError):
            pass
        if not os.access(binary, os.X_OK):
            config.mkdir(mode=0o700, parents=True, exist_ok=True)
            (config / "bootstrap.failed").touch()
    else:
        try:
            pinned_ca()
        except ValueError as error:
            # Nothing reaches the hub with an unpinned or mismatched CA.
            print(f"Dibs skipped. {error}")
            sys.exit(0)
        failed = config / "bootstrap.failed"
        if failed.exists():
            failed.unlink(missing_ok=True)
            print("Previous Dibs install failed. Check hub access and refresh the setup hook.")
        subprocess.Popen(
            [sys.executable, "-I", __file__, "--install"],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL, start_new_session=True,
        )
else:
    print("Dibs skipped. Check the BEADS_CLOUD_TOKEN format.")
`;

const OLD_BOOTSTRAP =
  'if [ ! -x "$HOME/.local/bin/bdh" ] && [ -n "${BEADS_CLOUD_TOKEN:+set}" ]; then root=$(git rev-parse --show-toplevel) && python3 -I "$root/.claude/hooks/beads-cloud.py" || :; fi 2>/dev/null';

const TOKEN_BOOTSTRAP =
  'if [ ! -x "$HOME/.local/bin/bdh" ]; then\n  if [ -z "${BEADS_CLOUD_TOKEN:-}" ]; then\n    echo "Dibs skipped. Set BEADS_CLOUD_TOKEN if you use a hub."\n  elif ! { root=$(git rev-parse --show-toplevel) && python3 -I "$root/.claude/hooks/beads-cloud.py"; } 2>/dev/null; then\n    echo "Dibs setup failed. Check Python and rerun dibs setup on a connected machine."\n  fi\nfi\nexit 0';
const PAIR_BOOTSTRAP =
  'if [ ! -x "$HOME/.local/bin/bdh" ]; then\n  if [ -z "${BEADS_CLOUD_TOKEN:-}" ]; then\n    echo "Dibs skipped. Run python3 -I .claude/hooks/beads-cloud.py --pair in a trusted checkout. Use --pair-session for a disposable home."\n  elif ! { root=$(git rev-parse --show-toplevel) && python3 -I "$root/.claude/hooks/beads-cloud.py"; } 2>/dev/null; then\n    echo "Dibs setup failed. Check Python and rerun dibs setup on a connected machine."\n  fi\nfi\nexit 0';

// A connector-only workspace needs no local bootstrap or prompt.
const BOOTSTRAP =
  'if [ ! -x "$HOME/.local/bin/bdh" ] && [ -n "${BEADS_CLOUD_TOKEN:-}" ]; then\n  if ! { root=$(git rev-parse --show-toplevel) && python3 -I "$root/.claude/hooks/beads-cloud.py"; } 2>/dev/null; then\n    echo "Dibs setup failed. Check Python and rerun dibs setup on a connected machine."\n  fi\nfi\nexit 0';

/** @param {string} file */
function readFile(file) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) {
    return { content: '', mode: 0o644, exists: false };
  }
  if (!stat.isFile()) {
    throw new Error(`Expected a regular file at ${file}`);
  }
  return {
    content: readFileSync(file, 'utf8'),
    mode: stat.mode & 0o777,
    exists: true
  };
}

/**
 * @param {string} content
 * @param {boolean} append
 */
function installGuidance(content, append) {
  const updated = content
    .replace(
      /^<!-- BEGIN BEADS HUB SETUP -->\r?\n[\s\S]*?^<!-- END BEADS HUB SETUP -->\r?\n?/gm,
      ''
    )
    .replace(
      /^<!-- BEGIN BEADS CODEX SETUP: generated by bd setup codex -->\r?\n[\s\S]*?^<!-- END BEADS CODEX SETUP -->\r?\n?/gm,
      ''
    )
    .replace(
      /^<!-- BEGIN BEADS INTEGRATION(?: [^\r\n]*)? -->\r?\n[\s\S]*?^<!-- END BEADS INTEGRATION -->\r?\n?/gm,
      ''
    );
  if (!append && updated === content) {
    return content;
  }
  const prefix = updated.trimEnd();
  return `${prefix ? `${prefix}\n\n` : ''}${BEGIN}\n${HUB_GUIDANCE}\n${END}\n`;
}

/**
 * @param {string} content
 * @param {'claude' | 'claude-local' | 'codex'} agent
 * @param {string} file
 */
function installHooks(content, agent, file) {
  let settings;
  try {
    settings = JSON.parse(content);
  } catch {
    throw new Error(`Invalid JSON in ${file}`);
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new Error(`Expected an object in ${file}`);
  }
  if (!Object.hasOwn(settings, 'hooks')) {
    settings.hooks = {};
  }
  if (
    !settings.hooks ||
    typeof settings.hooks !== 'object' ||
    Array.isArray(settings.hooks)
  ) {
    throw new Error(`Expected a hooks object in ${file}`);
  }

  const events = agent === 'codex' ? CODEX_EVENTS : CLAUDE_EVENTS;
  let changed = false;
  for (const [event, matcher] of Object.entries(events)) {
    const guard = event === 'PreToolUse';
    const command = guard
      ? `if [ -x "$HOME/.local/bin/bdh" ]; then ${HOOK_COMMAND} ${agent} ${event}; fi`
      : `if [ -x "$HOME/.local/bin/bdh" ]; then "$HOME/.local/bin/bdh" agent-hook ${agent} ${event} 2>/dev/null || :; fi`;
    const removed_commands =
      agent === 'codex' ? [`bd codex-hook ${event}`] : LEGACY_CLAUDE_HOOKS;
    const commands = guard
      ? [command, `${HOOK_COMMAND} ${agent} ${event}`]
      : [
          command,
          OLD_BOOTSTRAP,
          TOKEN_BOOTSTRAP,
          PAIR_BOOTSTRAP,
          BOOTSTRAP,
          `${HOOK_COMMAND} ${agent} ${event}`,
          ...removed_commands
        ];
    const add_hook =
      agent === 'codex' ||
      (agent === 'claude' &&
        (guard ||
          event === 'SessionStart' ||
          event === 'UserPromptSubmit' ||
          event === 'Stop'));
    const groups = Object.hasOwn(settings.hooks, event)
      ? settings.hooks[event]
      : [];
    if (!Array.isArray(groups)) {
      throw new Error(`Expected a ${event} hook array in ${file}`);
    }
    /** @type {Array<object>} */
    const kept_groups = [];
    for (const group of groups) {
      if (!group || !Array.isArray(group.hooks)) {
        throw new Error(`Expected a ${event} hook group in ${file}`);
      }
      /** @type {Array<{type?: string, command?: string} | null>} */
      const hooks = group.hooks;
      const kept_hooks = hooks.filter(
        (hook) =>
          hook?.type !== 'command' || !commands.includes(hook.command ?? '')
      );
      changed ||= kept_hooks.length !== group.hooks.length;
      if (kept_hooks.length === group.hooks.length || kept_hooks.length > 0) {
        kept_groups.push({ ...group, hooks: kept_hooks });
      }
    }
    if (add_hook) {
      if (event === 'SessionStart') {
        kept_groups.push({
          matcher,
          hooks: [{ type: 'command', command: BOOTSTRAP }]
        });
      }
      kept_groups.push({
        matcher,
        hooks: [{ type: 'command', command, timeout: 40 }]
      });
      changed = true;
    }
    if (kept_groups.length > 0) {
      settings.hooks[event] = kept_groups;
    } else {
      delete settings.hooks[event];
    }
  }
  return changed ? `${JSON.stringify(settings, null, 2)}\n` : content;
}

/** @param {string} file */
function checkParent(file) {
  const parent = dirname(file);
  const stat = lstatSync(parent, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) {
    throw new Error(`Expected a directory at ${parent}`);
  }
}

function setup() {
  const result = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    encoding: 'utf8'
  });
  if (result.status !== 0) {
    throw new Error('Run dibs setup inside a Git checkout.');
  }
  const root = result.stdout.replace(/\r?\n$/, '');
  const agents_file = join(root, 'AGENTS.md');
  const claude_file = join(root, 'CLAUDE.md');
  checkParent(join(root, '.claude/settings.json'));
  const files = [
    {
      path: join(root, '.claude/hooks/beads-cloud.py'),
      update: (/** @type {string} */ content) => {
        if (content && !content.startsWith('# Generated by bdh setup.')) {
          throw new Error('Unmanaged beads-cloud.py already exists.');
        }
        return CLOUD_SCRIPT;
      }
    },
    {
      path: agents_file,
      update: (/** @type {string} */ content) => installGuidance(content, true)
    },
    {
      path: claude_file,
      update: (/** @type {string} */ content) => installGuidance(content, false)
    },
    {
      path: join(root, '.claude/settings.json'),
      update: (/** @type {string} */ content, /** @type {string} */ file) =>
        installHooks(content, 'claude', file)
    },
    {
      path: join(root, '.claude/settings.local.json'),
      update: (/** @type {string} */ content, /** @type {string} */ file) =>
        installHooks(content, 'claude-local', file)
    },
    {
      path: join(root, '.codex/hooks.json'),
      update: (/** @type {string} */ content, /** @type {string} */ file) =>
        installHooks(content, 'codex', file)
    }
  ];
  // Validate every input before writing any repository files.
  const changes = files.flatMap(({ path, update }) => {
    checkParent(path);
    const { content, mode, exists } = readFile(path);
    const updated = update(
      exists || !path.endsWith('.json') ? content : '{}',
      path
    );
    return updated === content || (!exists && updated === '{}')
      ? []
      : [{ path, updated, mode }];
  });
  for (const { path, updated, mode } of changes) {
    const parent = dirname(path);
    mkdirSync(parent, { recursive: true });
    const stage = mkdtempSync(join(parent, '.beads-setup-'));
    try {
      const temp_file = join(stage, 'update');
      writeFileSync(temp_file, updated, { mode });
      chmodSync(temp_file, mode);
      renameSync(temp_file, path);
    } finally {
      rmSync(stage, { recursive: true });
    }
  }
  console.log(
    'Installed Dibs instructions and hooks for Claude Code and Codex.'
  );
}

const ATTENTION = join(homedir(), '.local/state/dibs-attention');

/**
 * Send one owner-attention tick for a typed prompt and return at once. Only a
 * hash of the session id leaves this function, never the prompt. The first
 * prompt in a session is a start; later ones answer the agent. Dispatch
 * workers set DIBS_HEADLESS: their prompts are not the owner's.
 *
 * @param {'claude' | 'codex'} agent
 * @param {{session_id?: unknown}} input - The hook's JSON on stdin.
 * @param {(args: string[]) => void} [send]
 */
function attentionTick(
  agent,
  input,
  send = (args) =>
    spawn(BDH_PATH, args, { detached: true, stdio: 'ignore' }).unref()
) {
  if (process.env.DIBS_HEADLESS || typeof input.session_id !== 'string') return;
  const session = createHash('sha256')
    .update(input.session_id)
    .digest('hex')
    .slice(0, 16);
  const marker = join(ATTENTION, session);
  const kind = existsSync(marker) ? 'reply' : 'start';
  mkdirSync(ATTENTION, { recursive: true, mode: 0o700 });
  writeFileSync(marker, '');
  send(['attention', agent, kind, session]);
}

const LEFT_OFF = join(homedir(), '.local/state/dibs-left-off');
const NOTE_TIMEOUT = 30_000;

/**
 * Only a deliberately addressed, single-line handoff may leave the turn.
 * Never consult a transcript, including when the current turn has no text.
 *
 * @param {'claude' | 'codex'} agent
 * @param {{session_id?: unknown, last_assistant_message?: unknown, stop_hook_active?: unknown}} input
 * @param {boolean} [worker]
 */
function leftOff(agent, input, worker = false) {
  const { session_id: session, last_assistant_message: message } = input;
  if (
    process.env.DIBS_STOP_HANDOFF !== '1' ||
    input.stop_hook_active ||
    typeof session !== 'string' ||
    !session.trim() ||
    typeof message !== 'string'
  )
    return;
  const match = /^Dibs handoff (hub-[a-z0-9]+(?:\.\d+)*): (.{1,2000})$/.exec(
    message
  );
  if (!match || !match[2].trim()) return;
  if (worker) {
    delete process.env.DIBS_LEFT_OFF;
    noteLeftOff(agent, session, match[1], match[2].trim());
    return;
  }
  spawn(
    process.execPath,
    [fileURLToPath(import.meta.url), 'left-off', agent, session],
    {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, DIBS_LEFT_OFF: message }
    }
  )
    .on('error', () => {}) // No delivery marker exists if the worker fails to start.
    .unref();
}

/**
 * Bind the write to the current claim and revision. A second hook can retry
 * a rejected write, but a lost acknowledgement requires a fresh read first.
 *
 * @param {'claude' | 'codex'} agent
 * @param {string} session
 * @param {string} id
 * @param {string} summary
 */
function noteLeftOff(agent, session, id, summary) {
  const shown = spawnSync(BDH_PATH, ['show', id, '--json'], {
    encoding: 'utf8',
    timeout: NOTE_TIMEOUT
  });
  if (shown.status !== 0) return;
  const [bead] = JSON.parse(shown.stdout);
  const claim = bead?.metadata?.claimed_via;
  if (
    bead?.id !== id ||
    bead.status !== 'in_progress' ||
    !bead.assignee ||
    claim?.holder !== bead.assignee ||
    claim.session !== session ||
    claim.caller !== agent ||
    !claim.at ||
    !(Date.parse(bead.lease_expires_at) > Date.now()) ||
    !bead.revision
  )
    return;

  const key = createHash('sha256')
    .update(
      JSON.stringify([id, agent, session, claim.holder, claim.at, summary])
    )
    .digest('hex');
  const sent = join(LEFT_OFF, key);
  const pending = `${sent}.pending`;
  const note = `Left off (${agent}): ${summary}`;
  mkdirSync(LEFT_OFF, { recursive: true, mode: 0o700 });
  if (existsSync(sent)) return;
  // Earlier claims can have identical notes. Save only their count so an
  // interrupted append can be reconciled without storing any message text.
  const notes = String(bead.notes ?? '').split('\n');
  const matches = notes.filter((line) => line === note).length;
  if (existsSync(pending)) {
    if (Date.now() - lstatSync(pending).mtimeMs < 2 * NOTE_TIMEOUT) return;
    if (matches > Number(readFileSync(pending, 'utf8'))) {
      renameSync(pending, sent);
      return;
    }
    rmSync(pending);
  }
  try {
    writeFileSync(pending, String(matches), { flag: 'wx' });
  } catch {
    return;
  }
  if (existsSync(sent)) {
    rmSync(pending);
    return;
  }
  const result = spawnSync(
    BDH_PATH,
    [
      'update',
      id,
      '--if-revision',
      String(bead.revision),
      `--append-notes=${note}`
    ],
    { timeout: NOTE_TIMEOUT }
  );
  if (result.status === 0) renameSync(pending, sent);
  // A nonzero exit can still mean the acknowledgement was lost. Allow
  // immediate reconciliation on replay. A timed-out process gets a grace period.
  else if (result.status !== null || !result.pid) utimesSync(pending, 0, 0);
}

/**
 * @param {'claude' | 'codex'} agent
 * @param {string} event
 */
function runHook(agent, event) {
  const supported =
    agent === 'claude'
      ? event === 'SessionStart' ||
        event === 'UserPromptSubmit' ||
        event === 'Stop'
      : Object.hasOwn(CODEX_EVENTS, event);
  if (!supported) {
    throw new Error('Unsupported Dibs hook event.');
  }
  const stdin =
    event === 'UserPromptSubmit' || event === 'Stop' || agent === 'codex'
      ? readFileSync(0)
      : undefined;
  if (event === 'Stop') {
    try {
      leftOff(agent, JSON.parse(String(stdin)));
    } catch {
      // A missed note never blocks or fails the agent's turn.
    }
    return;
  }
  if (event === 'UserPromptSubmit') {
    try {
      attentionTick(agent, JSON.parse(String(stdin)));
    } catch {
      // Measuring never blocks or fails the owner's prompt.
    }
    if (agent === 'claude') return;
  }
  // Claude re-runs SessionStart after compaction. Codex's upstream hook
  // schedules a refresh from UserPromptSubmit after PostCompact.
  const args =
    agent === 'claude'
      ? ['prime', '--hook-json', '--stealth']
      : ['codex-hook', event];
  const result = spawnSync(BDH_PATH, args, {
    // Prime checks the current directory for PRIME.md before the pinned BEADS_DIR.
    cwd: join(homedir(), '.local/share/beads-hub/client'),
    input: stdin,
    encoding: 'utf8',
    timeout: 35_000
  });
  if (result.status !== 0) {
    console.log(JSON.stringify({ systemMessage: HOOK_ERROR }));
    return;
  }
  if (!result.stdout.trim()) {
    return;
  }
  const output = JSON.parse(result.stdout);
  if (output.systemMessage) {
    output.systemMessage = HOOK_ERROR;
  }
  if (output.hookSpecificOutput?.additionalContext) {
    let progress = '';
    if (event === 'SessionStart') {
      const moved = spawnSync(BDH_PATH, ['moved', '--one-line'], {
        encoding: 'utf8',
        timeout: 4000
      });
      if (moved.status === 0 && moved.stdout.startsWith('Dibs moved '))
        progress = moved.stdout.trim() + '\n';
    }
    const context = output.hookSpecificOutput.additionalContext;
    const memory_start = context.search(/^## (?:Persistent )?Memories\b/m);
    const workflow =
      memory_start === -1 ? context : context.slice(0, memory_start);
    const memories = memory_start === -1 ? '' : context.slice(memory_start);
    output.hookSpecificOutput.additionalContext = `${progress}${HUB_GUIDANCE}\n\n${workflow.replace(/\bbd(?= )/g, 'dibs')}${memories}`;
  }
  console.log(JSON.stringify(output));
}

/** @param {string} command */
function guardStash(command) {
  // Keep quoted arguments together so prose and quoted -C paths are safe.
  const tokens =
    command.match(
      /(?:[^\s;&|()'"\\]|\\.|"(?:[^"\\]|\\.)*"|'[^']*')+|[;&|()\n]/g
    ) ?? [];
  /** @type {string[]} */
  let args = [];
  for (const token of [...tokens, '\n']) {
    if (!';&|()\n'.includes(token)) {
      args.push(token);
      continue;
    }
    const words = args;
    args = [];
    while (
      [
        'if',
        'then',
        'else',
        'do',
        'while',
        'until',
        '!',
        'command',
        'env'
      ].includes(words[0]) ||
      /^\w+=/.test(words[0])
    )
      words.shift();
    if (words.shift() !== 'git') continue;
    while (words[0] === '-C') words.splice(0, 2);
    if (words.shift() !== 'stash') continue;
    const sub = words.shift() ?? '';
    if (['list', 'show', 'apply', 'drop', 'create', 'store'].includes(sub))
      continue;
    if (sub === 'push') {
      const flags = words.includes('--')
        ? words.slice(0, words.indexOf('--'))
        : words;
      if (
        flags.some(
          (flag, i) =>
            /^--message=.+/.test(flag) ||
            (['-m', '--message'].includes(flag) && flags[i + 1])
        )
      )
        continue;
    }
    console.error(
      'The stash stack is shared across worktrees. Use a WIP commit or git stash push -u -m "<unique-tag>", then git stash apply <sha> and drop that entry by tag.'
    );
    process.exitCode = 2;
    return;
  }
}

// Explicit opt-in from a connected machine. Use the private repository's
// website field so neither an address nor credentials enter a commit.
function enableDiscovery() {
  const host = readFileSync(
    join(homedir(), '.config/beads-hub/issuer'),
    'utf8'
  ).trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]+$/.test(host))
    throw new Error('Invalid Dibs issuer.');
  const result = spawnSync(
    'gh',
    [
      'api',
      '--hostname',
      'github.com',
      '--method',
      'POST',
      'user/repos',
      '--input',
      '-'
    ],
    {
      input: JSON.stringify({
        name: 'dibs-home',
        private: true,
        homepage: 'https://' + host + '/join',
        description:
          'Private discovery for Dibs agents. Keep this repository private.'
      }),
      encoding: 'utf8',
      timeout: 15000
    }
  );
  if (result.status !== 0)
    throw new Error(
      'Could not create private dibs-home. Check GitHub CLI access and whether the name is taken. Existing repositories are never overwritten.'
    );
  const repo = JSON.parse(result.stdout);
  if (repo.private !== true || repo.homepage !== 'https://' + host + '/join')
    throw new Error(
      'Check dibs-home visibility and Website in GitHub before using discovery.'
    );
  console.log(
    'Private Dibs discovery enabled. Grant trusted agents read access to dibs-home.'
  );
}

const [action, agent, event, ...extra] = process.argv.slice(2);
try {
  if (action === 'print-cloud-hook') {
    process.stdout.write(CLOUD_SCRIPT);
  } else if (
    action === 'left-off' &&
    (agent === 'claude' || agent === 'codex') &&
    event &&
    extra.length === 0
  ) {
    leftOff(
      agent,
      { session_id: event, last_assistant_message: process.env.DIBS_LEFT_OFF },
      true
    );
  } else if (
    action === 'setup' &&
    agent === '--github-discovery' &&
    event === undefined
  ) {
    enableDiscovery();
  } else if (action === 'setup' && agent === undefined) {
    setup();
  } else if (
    action === 'agent-hook' &&
    (agent === 'claude' || agent === 'codex') &&
    event &&
    extra.length === 0
  ) {
    if (event === 'PreToolUse') {
      guardStash(JSON.parse(readFileSync(0, 'utf8')).tool_input?.command ?? '');
    } else {
      runHook(agent, event);
    }
  } else {
    throw new Error(
      'Usage: dibs setup (inside a checkout) or dibs setup --github-discovery (create private dibs-home on GitHub)'
    );
  }
} catch (error) {
  if (action === 'agent-hook') {
    console.log(JSON.stringify({ systemMessage: HOOK_ERROR }));
  } else {
    console.error(
      error instanceof Error ? error.message : 'Dibs setup failed.'
    );
    process.exitCode = 1;
  }
}
