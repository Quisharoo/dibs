import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { EXAMPLES, parseGate } from '../hub/human-gate.js';
import { UNQUEUED_NOTE, refusal } from '../hub/policy.js';

const script = new URL('./beads-attribution.py', import.meta.url).pathname;

/** @param {...string} args */
function run(...args) {
  const dir = mkdtempSync(join(tmpdir(), 'bdh-'));
  const fake = join(dir, 'bd');
  writeFileSync(fake, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
  try {
    const out = execFileSync('python3', [script, fake, ...args], {
      env: { ...process.env, BEADS_HUB_MACHINE: 'test' },
      encoding: 'utf8'
    });
    return out.trim().split('\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('ready leaves epics out by default', () => {
  assert.deepEqual(run('ready', '--json'), [
    'ready',
    '--json',
    '--exclude-type=epic',
    '--exclude-label=parked'
  ]);
});

test('list applies ready defaults only when enabled and keeps explicit filters', () => {
  for (const flags of [[], ['--ready', '--ready=false'], ['--', '--ready']]) {
    const args = ['list', '--json', ...flags];
    assert.deepEqual(run(...args), args);
  }
  const ready = ['list', '--json', '--ready=true'];
  assert.deepEqual(run(...ready), [
    ...ready,
    '--exclude-type=epic',
    '--exclude-label=parked'
  ]);
  const explicit = [...ready, '-t', 'epic', '--label', 'parked'];
  assert.deepEqual(run(...explicit), explicit);
});

test('ready shows parked work only when a filter names it', () => {
  assert.deepEqual(run('ready', '--label', 'parked'), [
    'ready',
    '--label',
    'parked',
    '--exclude-type=epic'
  ]);
});

test('ready keeps an explicit type filter', () => {
  assert.deepEqual(run('ready', '-t', 'epic'), [
    'ready',
    '-t',
    'epic',
    '--exclude-label=parked'
  ]);
  assert.deepEqual(run('ready', '--type=bug'), [
    'ready',
    '--type=bug',
    '--exclude-label=parked'
  ]);
  assert.deepEqual(run('ready', '--exclude-type', 'chore'), [
    'ready',
    '--exclude-type',
    'chore',
    '--exclude-label=parked'
  ]);
});

test('other commands are unchanged', () => {
  assert.deepEqual(run('update', 'hub-1', '--status', 'open'), [
    'update',
    'hub-1',
    '--status',
    'open'
  ]);
});

test('shortcuts the hub cannot serve run as their supported equivalents (hub-98ax)', () => {
  const created = run('q', 'Fix login', '-l', 'ops', '--acceptance', 'done');
  assert.deepEqual(created.slice(0, 7), [
    'create',
    'Fix login',
    '-l',
    'ops',
    '--acceptance',
    'done',
    '--silent'
  ]);
  assert.deepEqual(run('priority', 'hub-1', '3'), [
    'update',
    'hub-1',
    '--priority',
    '3'
  ]);
  assert.deepEqual(run('tag', 'hub-1', 'ops'), [
    'label',
    'add',
    'hub-1',
    'ops'
  ]);
  assert.deepEqual(run('note', 'hub-1', 'ran', 'the', 'check'), [
    'update',
    'hub-1',
    '--append-notes',
    'ran the check'
  ]);
  const dir = mkdtempSync(join(tmpdir(), 'bdh-note-'));
  try {
    writeFileSync(join(dir, 'n.txt'), 'from a file\n');
    assert.deepEqual(run('note', 'hub-1', '--file', join(dir, 'n.txt')), [
      'update',
      'hub-1',
      '--append-notes',
      'from a file'
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(run('note', '--help'), ['note', '--help']);
});

test('gate create help shows valid decision and task commands (hub-cn5rf)', () => {
  const help = run('gate', 'create', '--help');
  for (const example of EXAMPLES) {
    const json = JSON.stringify(example);
    assert.ok(
      help.some((line) =>
        line
          .trim()
          .endsWith(
            `dibs gate create --type=human --blocks hub-123 --reason '${json}'`
          )
      ),
      `Missing ${example.kind} example`
    );
    assert.equal(parseGate(json).data?.kind, example.kind);
  }
});

test('gate create builds a valid human-gate reason from flags (hub-ngbhz)', () => {
  /** @param {string[]} argv */
  const reason = (argv) => {
    const out = run('gate', 'create', '--blocks', 'hub-x', ...argv);
    assert.deepEqual(out.slice(0, 3), ['gate', 'create', '--blocks']);
    const json = out[out.indexOf('--reason') + 1];
    assert(json);
    return JSON.parse(json);
  };
  /** @param {unknown} ask */
  const refused = (ask) =>
    refusal({ require_acceptance: false }, 'issues.create', {
      issue_type: 'gate',
      await_type: 'human',
      description:
        'Ad-hoc gate blocking hub-x\n\nReason: ' + JSON.stringify(ask)
    });
  const decision = reason([
    '--authority',
    'money',
    '--question',
    'Renew the subscription?',
    '--why=Access ends on Friday.',
    '--option',
    'Cancel=Access ends on Friday.',
    '--option',
    'Renew=We pay €10 for another month.',
    '--detail',
    'https://example.test/billing'
  ]);
  assert.equal(refused(decision), undefined);
  assert.deepEqual(decision.options[0], {
    label: 'Cancel',
    outcome: 'Access ends on Friday.',
    recommended: true
  });
  assert.equal(decision.you_do, 'nothing, just decide');
  const picked = reason([
    '--authority=taste',
    '--question=Which name?',
    '--why=It ships today.',
    '--option=Alpha=Short.',
    '--option=Beta=Clear.',
    '--recommend=Beta',
    '--you-do',
    'Read the draft in the app.'
  ]);
  assert.equal(refused(picked), undefined);
  assert.deepEqual(
    picked.options.map((/** @type {any} */ o) => o.recommended),
    [false, true]
  );
  const task = reason([
    '--what',
    'Sign in to the app.',
    '--when-where',
    'Laptop, about 2 minutes',
    '--step',
    'Open Settings.',
    '--step',
    'Choose Sign in.',
    '--done-when',
    'Your name appears in Settings.'
  ]);
  assert.equal(refused(task), undefined);
  // Without builder flags the native command is untouched.
  assert.deepEqual(
    run('gate', 'create', '--blocks', 'hub-x', '--reason', '{}'),
    ['gate', 'create', '--blocks', 'hub-x', '--reason', '{}']
  );
  /** @type {[string[], RegExp][]} */
  const failures = [
    [['--question', 'Go?'], /Missing --authority, --why, --option/],
    [['--what', 'x', '--question', 'y'], /not both/],
    [
      [
        '--authority',
        'money',
        '--question',
        'Go?',
        '--why',
        'Now.',
        '--option',
        'Yes'
      ],
      /<label>=<outcome>/
    ],
    [
      ['--question', 'Go?', '--reason', '{}'],
      /either --reason JSON or the builder flags/
    ]
  ];
  for (const [argv, message] of failures) {
    const done = spawnSync(
      'python3',
      [script, '/bin/echo', 'gate', 'create', '--blocks', 'hub-x', ...argv],
      { env: { ...process.env, BEADS_HUB_MACHINE: 'test' }, encoding: 'utf8' }
    );
    assert.equal(done.status, 2, done.stderr);
    assert.match(done.stderr, message);
  }
});

test('wait blocks until the named beads close, then names each (hub-asra)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bdh-wait-'));
  const fake = join(dir, 'bd');
  // hub-1 closes on the second read, hub-2 on the third.
  writeFileSync(
    fake,
    `#!/bin/sh
n=$(cat "${dir}/n" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "${dir}/n"
s1=open; s2=open; [ $n -ge 2 ] && s1=closed; [ $n -ge 3 ] && s2=closed
echo "[{\\"id\\":\\"hub-1\\",\\"status\\":\\"$s1\\",\\"close_reason\\":\\"merged #9\\"},{\\"id\\":\\"hub-2\\",\\"status\\":\\"$s2\\",\\"close_reason\\":null}]"
`,
    { mode: 0o755 }
  );
  /** @param {...string} args */
  const wait = (...args) => {
    rmSync(join(dir, 'n'), { force: true });
    try {
      return {
        status: 0,
        out: execFileSync('python3', [script, fake, 'wait', ...args], {
          env: { ...process.env, BEADS_HUB_MACHINE: 'test' },
          encoding: 'utf8',
          stdio: 'pipe'
        })
      };
    } catch (error) {
      const failed =
        /** @type {{ status: number, stdout: string, stderr: string }} */ (
          error
        );
      return { status: failed.status, out: failed.stdout + failed.stderr };
    }
  };
  try {
    assert.deepEqual(wait('hub-1', 'hub-2', '--every', '0s'), {
      status: 0,
      out: 'hub-1 closed: merged #9\nhub-2 closed: (no reason)\n'
    });
    assert.deepEqual(wait('hub-1', 'hub-2', '--any', '--every', '0s'), {
      status: 0,
      out: 'hub-1 closed: merged #9\n'
    });
    const late = wait('hub-1', 'hub-2', '--timeout', '0s');
    assert.equal(late.status, 8);
    assert.match(late.out, /timeout: still open hub-1 hub-2/);
    const typo = wait('hub-1', 'hub-3');
    assert.equal(typo.status, 2);
    assert.match(typo.out, /Cannot read hub-3: check the ids with dibs show/);
    assert.match(
      wait('hub-1', '--timeout', 'soon').out,
      /not a duration such as 30m/
    );
    assert.match(wait('--help').out, /Usage: dibs wait/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('every command passes the native error exit code through (hub-8yz.4)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bdh-'));
  const fake = join(dir, 'bd');
  // Fail every call, including the claim path's follow-up reads.
  writeFileSync(fake, '#!/bin/sh\necho "Error: fake failure" >&2\nexit 3\n', {
    mode: 0o755
  });
  const commands = [
    ['show', 'hub-missing'],
    ['update', 'hub-missing', '--status', 'bogus'],
    ['update', 'hub-missing', '--claim'],
    ['ready', '--json'],
    ['list', '--status', 'bogus'],
    ['search', 'nothing'],
    ['create', 'title', '--acceptance', 'done'],
    ['close', 'hub-missing', '--reason', 'x']
  ];
  try {
    for (const args of commands) {
      let status = 0;
      try {
        execFileSync('python3', [script, fake, ...args], {
          env: { ...process.env, BEADS_HUB_MACHINE: 'test', BEADS_DIR: dir },
          stdio: 'pipe'
        });
      } catch (error) {
        status = /** @type {{ status: number }} */ (error).status;
      }
      assert.notEqual(status, 0, `bdh ${args.join(' ')} exited 0 on error`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Process holders must use their own CPU activity even when the test runner
// belongs to a Codex thread. Transcript tests supply their own thread explicitly.
const processHolderEnv = { ...process.env, CODEX_THREAD_ID: '' };

/** @param {string} source */
function python(source) {
  return execFileSync(
    'python3',
    [
      '-c',
      `import json, runpy, sys
m = runpy.run_path(sys.argv[1])
${source}`,
      script
    ],
    { encoding: 'utf8', env: processHolderEnv }
  ).trim();
}

test('derives distinct actors from tool sessions, Rex labels and shell processes', () => {
  const identities = JSON.parse(
    python(`
identity, Process = m["identity"], m["Process"]
envs = [
    {"CODEX_THREAD_ID": "01a2672a-a554-7731-85c4-1d6d2e9b1ec5"},
    {"CODEX_THREAD_ID": "01a2672a-a554-7731-85c4-1d6d2e9b1ec6"},
    {"CLAUDE_CODE_SESSION_ID": "abc", "REX_SESSION_LABEL": "my-agent"},
    {"AGY_SESSION_ID": "abcdef"},
    {"GROK_SESSION_ID": "abcdef"},
    {},
    {"BEADS_ACTOR": "other", "CODEX_THREAD_ID": "abc", "GROK_CLI": "1"},
]
p = Process(100, 1, "start", "S", "bash")
actors = [identity("desk", env, p, "grok" if i == 6 else None)[0] for i, env in enumerate(envs)]
assert m["owner"](103, {103: Process(103, 102, "start", "S", "sh"),
                       102: Process(102, 101, "start", "S", "grok"),
                       101: Process(101, 100, "start", "S", "codex")})[1] == "grok"
print(json.dumps(actors))
`)
  );
  assert.match(identities[0], /^desk\/codex\/[a-f0-9]{12}$/);
  assert.notEqual(identities[0], identities[1]);
  assert.equal(identities[2], 'desk/claude/my-agent');
  assert.match(identities[3], /^desk\/agy\//);
  assert.match(identities[4], /^desk\/grok\//);
  assert.match(identities[5], /^desk\/shell\//);
  assert.match(identities[6], /^desk\/grok\//);
});

test('recognises Pi by its process and session, and a nearer agent inside it', () => {
  python(`
identity, owner, Process = m["identity"], m["owner"], m["Process"]
tree = {103: Process(103, 102, "start", "S", "bash"),
        102: Process(102, 101, "start", "S", "pi"),
        101: Process(101, 100, "start", "S", "claude")}
process, tool = owner(103, tree)
assert (process.pid, tool) == (102, "pi"), (process, tool)
env = {"PI_SESSION_ID": "one", "CLAUDE_CODE_SESSION_ID": "outer"}
actor, metadata = identity("desk", env, process, tool)
assert actor.startswith("desk/pi/") and metadata == {"machine": "desk", "caller": "pi", "session": "one"}
assert actor != identity("desk", {**env, "PI_SESSION_ID": "two"}, process, tool)[0]
tree[104] = Process(104, 103, "start", "S", "claude")
assert owner(104, tree)[1] == "claude"
`);
});

test('a Pi Roam session keeps one identity across restarts and never shares it', () => {
  python(`
identity, Process = m["identity"], m["Process"]
one, two = "01a2a1e8-9e13-759b-9808-4baa1aa4288f", "01a2a1fc-bdb1-759b-9808-51a08d583c5d"
stores = {10: one, 11: two, 12: one}
read = m["roam_session"]
identity.__globals__["roam_session"] = lambda process: read(
    process, lambda pid: ["/dev/null", f"/data/workers/{stores[pid]}/store.sqlite"] if pid in stores else [])
# Everything here is inherited from the shell that started the shared server.
env = {"REX_LABEL": "shared", "REX_SESSION": "shared", "PI_SESSION_ID": "outer", "CLAUDE_CODE_SESSION_ID": "outer"}
def actor(pid):
    return identity("desk", env, Process(pid, 1, "start", "S", "node"), "pi")
assert actor(10)[1] == {"machine": "desk", "caller": "pi", "session": one}
assert actor(10)[0].startswith("desk/pi/")
assert actor(10)[0] != actor(11)[0]
assert actor(10)[0] == actor(12)[0]
# With no readable store, each worker still has its own identity.
assert len({actor(pid)[0] for pid in (10, 11, 20, 21)}) == 4
env["BEADS_CALLER"], env["BEADS_CALLER_SESSION"] = "grok", "job-42"
assert actor(10)[1]["session"] == "job-42"
`);
});

test('an agent holds its claim across separate terminal calls', (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bdh-agent-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const session = '01a2a1e8-9e13-759b-9808-4baa1aa4288f';
  const store = join(dir, 'workers', session, 'store.sqlite');
  const roam = join(dir, 'pi-roam', 'dist', 'worker.js');
  const unknown = join(dir, 'unknown-agent.js');
  const probe = join(dir, 'probe.py');
  mkdirSync(dirname(store), { recursive: true });
  mkdirSync(dirname(roam), { recursive: true });
  writeFileSync(store, '');
  writeFileSync(
    probe,
    `import json, os, runpy, sys
m = runpy.run_path(sys.argv[1])
process, tool = m["owner"](os.getppid(), m["processes"]("-ax"), caller=os.environ.get("BEADS_CALLER"))
actor, metadata = m["identity"]("desk", os.environ, process, tool)
print(json.dumps([process.pid, actor, metadata.get("session")]))
`
  );
  // The trailing command keeps each shell alive as the probe's parent.
  const agent = `const { execFileSync } = require('node:child_process');
require('node:fs').openSync(${JSON.stringify(store)}, 'r');
const run = () => JSON.parse(execFileSync('bash', ['-c', 'python3 "$0" "$1"; true', ${JSON.stringify(probe)}, ${JSON.stringify(script)}]));
console.log(JSON.stringify([process.pid, run(), run()]));
`;
  writeFileSync(roam, agent);
  writeFileSync(unknown, agent);
  /**
   * @param {string} file
   * @param {Record<string, string>} env
   */
  const holder = (file, env) => {
    const [pid, first, second] = JSON.parse(
      execFileSync(process.execPath, [file], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH, ...env }
      })
    );
    assert.deepEqual(first, second);
    assert.equal(first[0], pid);
    return first.slice(1);
  };
  const [actor, found] = holder(roam, { REX_LABEL: 'shared' });
  assert.match(actor, /^desk\/pi\/[a-f0-9]{12}$/);
  assert.equal(found, session);
  const named = () => holder(unknown, { BEADS_CALLER: 'new-agent' })[0];
  const one = named();
  assert.match(one, /^desk\/new-agent\/[a-f0-9]{12}$/);
  assert.notEqual(one, named());
});

test('ties a claim to what launched a one-off shell, and warns when it must guess', () => {
  python(`
owner, warning, P = m["owner"], m["claim_warning"], m["Process"]
def held(*chain):
    tree = {100 - n: P(100 - n, 99 - n, "start", "S", name) for n, (name, _) in enumerate(chain)}
    lines = {100 - n: line for n, (_, line) in enumerate(chain)}
    process, tool = owner(100, tree, lambda pids: lines)
    return process.executable, process.pid, warning(process, tool, {}, lambda pids: lines) or ""
once, node, terminal = ("bash", "/bin/bash -c dibs ready; true"), ("node", "node agent.js"), ("zsh", "-zsh")
assert held(once, node, terminal)[:2] == ("node", 99)
assert "node" in held(once, node, terminal)[2]
assert held(("sh", "sh --norc -lc x"), once, node)[:2] == ("node", 98)
assert held(("python3", "python3 tool.py"), once, node)[:2] == ("node", 98)
# A terminal, and a script with its own shell, hold their claims as before.
assert held(terminal, ("login", "login"), ("Terminal", "Terminal")) == ("zsh", 100, "")
assert held(once, terminal) == ("zsh", 99, "")
assert held(("bash", "bash job.sh -c"), node) == ("bash", 100, "")
# An agent that names itself is not its outer agent, unless that ran the command.
inner = {100: P(100, 99, "s", "S", "bash"), 99: P(99, 98, "s", "S", "node"), 98: P(98, 97, "s", "S", "claude")}
lines = lambda pids: {100: once[1], 99: node[1], 98: "claude"}
assert owner(100, inner, lines)[1] == "claude"
assert owner(100, inner, lines, "claude")[1] == "claude"
assert owner(100, inner, lines, "new-agent") == (inner[99], None)
direct = {100: P(100, 98, "s", "S", "bash"), 98: inner[98]}
assert owner(100, direct, lines, "new-agent") == (inner[98], None)
name, pid, text = held(once)
assert (name, pid) == ("bash", 100) and "no lasting process" in text
assert "no lasting process" in warning(None, None, {})
assert warning(P(9, 1, "start", "S", "node"), None, {"session": "one"}, lambda pids: {}) is None
`);
});

test('rewrites implicit and self-assigned in-progress updates as leased claims', () => {
  const output = JSON.parse(
    python(`
machine, actor = "desk", "desk/codex/thread"
cases = [
    ["update", "hub-1", "--status", "in_progress"],
    ["update", "hub-1", "--status=in_progress", "--assignee=desk"],
    ["update", "hub-1", "-sin_progress", "-a", actor],
    ["update", "hub-1", "-s", "in_progress", "-a", "elsewhere"],
    ["update", "hub-1", "--status", "in_progress", "--assignee", ""],
    ["update", "hub-1", "--title", "--status=in_progress"],
    ["update", "hub-1", "--status", "in_progress", "--", "hub-2"],
]
print(json.dumps([m["update_arguments"](a, machine, actor) for a in cases]))
`)
  );
  assert.deepEqual(
    output.slice(0, 3),
    Array(3).fill(['update', 'hub-1', '--claim'])
  );
  assert.deepEqual(output[3], [
    'update',
    'hub-1',
    '-s',
    'in_progress',
    '-a',
    'elsewhere'
  ]);
  assert.deepEqual(output[4], ['update', 'hub-1', '--claim']);
  assert.deepEqual(output[5], [
    'update',
    'hub-1',
    '--title',
    '--status=in_progress'
  ]);
  assert.deepEqual(output[6], ['update', 'hub-1', '--claim', '--', 'hub-2']);
});

test('starts one detached heartbeat and releases its lock when the holder exits', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bdh-heartbeat-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = join(dir, 'bd');
  writeFileSync(
    fake,
    '#!/bin/sh\n[ "$1" = heartbeat ] || exit 2\nprintf "%s\\n" "$BEADS_ACTOR" >> "$BEADS_DIR/beats"\n',
    {
      mode: 0o755
    }
  );
  execFileSync(
    'python3',
    [
      '-c',
      `import fcntl, os, runpy, subprocess, sys, time
from pathlib import Path
m = runpy.run_path(sys.argv[1])
# Use a dedicated process as lease holder so it can exit independently.
with subprocess.Popen(["sleep", "30"]) as holder:
    try:
        process = m["processes"]("-p", str(holder.pid))[holder.pid]
        row = {"id": "test-1"}
        m["start_heartbeat"](sys.argv[2], process, row)
        m["start_heartbeat"](sys.argv[2], process, row)
        state = Path(os.environ["BEADS_DIR"])
        beats = state / "beats"
        for _ in range(50):
            if beats.exists() and beats.read_text():
                break
            time.sleep(.1)
        assert beats.read_text().splitlines() == ["test/shell/lane"]
        lock, = (state / "heartbeats").iterdir()
        with lock.open("r+") as fd:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                pass
            else:
                raise AssertionError("worker did not hold the lock")
            holder.terminate()
            holder.wait()
            for _ in range(60):
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    time.sleep(.1)
            else:
                raise AssertionError("worker kept running after the holder exited")
    finally:
        if holder.poll() is None:
            holder.terminate()
`,
      script,
      fake
    ],
    {
      env: {
        ...processHolderEnv,
        BEADS_ACTOR: 'test/shell/lane',
        BEADS_DIR: dir
      },
      timeout: 16000
    }
  );
});

test('a busy descendant keeps any holder active, but unrelated and worker CPU do not', () => {
  python(`
import os, tempfile
from contextlib import ExitStack
from subprocess import CompletedProcess
from unittest.mock import patch
heartbeat = m["heartbeat"]
P = m["Process"]
for name in ("codex", "unlisted-agent"):
    now = [0]
    beats = []
    def snapshot(*args):
        tick = str(now[0])
        return {
            10: P(10, 1, "start", "S", name, "0"),
            11: P(11, 10, "start", "S", "sh", "0"),
            12: P(12, 11, "start", "R", "build", str(min(now[0], 120))),
            13: P(13, 1, "start", "R", "other", tick),
            14: P(14, 10, "start", "R", "worker", tick),
            15: P(15, 14, "start", "R", "ps", tick),
        }
    def advance(seconds):
        now[0] += seconds
        assert now[0] <= 240, "unrelated CPU kept the lease alive"
    def renew(*args, **kwargs):
        beats.append(now[0])
        return CompletedProcess(args, 0)
    with tempfile.NamedTemporaryFile() as lock, ExitStack() as stack:
        stack.enter_context(patch.dict(os.environ, BEADS_HUB_IDLE_SECONDS="120"))
        stack.enter_context(patch.dict(heartbeat.__globals__, processes=snapshot))
        stack.enter_context(patch("os.getpid", return_value=14))
        stack.enter_context(patch("time.monotonic", side_effect=lambda: now[0]))
        stack.enter_context(patch("time.sleep", side_effect=advance))
        stack.enter_context(patch("subprocess.run", side_effect=renew))
        heartbeat("fake", lock.fileno(), 10, "start", "test")
    assert beats == [0, 60, 120, 180], (name, beats)
`);
});

test('an idle agent whose tree still ticks loses its claim; a working one keeps it (hub-eaas7)', () => {
  python(`
import os, tempfile
from contextlib import ExitStack
from subprocess import CompletedProcess
from unittest.mock import patch
heartbeat = m["heartbeat"]
P = m["Process"]
# Measured 2026-12-15: an idle Claude Code tree used about 0.01 CPU s/min,
# a working one about 1.5 CPU s/min.
for rate, kept in ((0.01, False), (1.5, True)):
    now = [0]
    beats = []
    def snapshot(*args):
        cpu = "%.2f" % (rate * now[0] / 60)
        return {
            10: P(10, 1, "start", "S", "claude", cpu),
            11: P(11, 10, "start", "S", "mcp-server", cpu),
        }
    def advance(seconds):
        now[0] += seconds
        if now[0] > 1200:
            raise StopIteration
    def renew(*args, **kwargs):
        beats.append(now[0])
        return CompletedProcess(args, 0)
    with tempfile.NamedTemporaryFile() as lock, ExitStack() as stack:
        stack.enter_context(patch.dict(os.environ, BEADS_HUB_IDLE_SECONDS="600"))
        stack.enter_context(patch.dict(heartbeat.__globals__, processes=snapshot))
        stack.enter_context(patch("time.monotonic", side_effect=lambda: now[0]))
        stack.enter_context(patch("time.sleep", side_effect=advance))
        stack.enter_context(patch("subprocess.run", side_effect=renew))
        try:
            heartbeat("fake", lock.fileno(), 10, "start", "test")
            stopped = True
        except StopIteration:
            stopped = False
    assert stopped != kept, (rate, beats)
    assert kept or beats[-1] < 660, (rate, beats)
`);
});

test('short-lived children of an idle agent do not keep its claim (hub-k039v)', () => {
  python(`
import os, tempfile
from contextlib import ExitStack
from subprocess import CompletedProcess
from unittest.mock import patch
heartbeat = m["heartbeat"]
P = m["Process"]
# Measured 2026-12-17: an idle desktop Claude session used 0.01 CPU s/min but
# kept starting git children, so its claim never expired. A real build child
# still counts.
for child_cpu, kept in ((0.03, False), (30.0, True)):
    now = [0]
    beats = []
    def snapshot(*args):
        processes = {10: P(10, 1, "start", "S", "claude", "%.2f" % (0.01 * now[0] / 60))}
        pid = 1000 + now[0]
        processes[pid] = P(pid, 10, "start-%d" % now[0], "S", "git", str(child_cpu))
        return processes
    def advance(seconds):
        now[0] += seconds
        if now[0] > 1200:
            raise StopIteration
    def renew(*args, **kwargs):
        beats.append(now[0])
        return CompletedProcess(args, 0)
    with tempfile.NamedTemporaryFile() as lock, ExitStack() as stack:
        stack.enter_context(patch.dict(os.environ, BEADS_HUB_IDLE_SECONDS="600"))
        stack.enter_context(patch.dict(heartbeat.__globals__, processes=snapshot))
        stack.enter_context(patch("time.monotonic", side_effect=lambda: now[0]))
        stack.enter_context(patch("time.sleep", side_effect=advance))
        stack.enter_context(patch("subprocess.run", side_effect=renew))
        try:
            heartbeat("fake", lock.fileno(), 10, "start", "test")
            stopped = True
        except StopIteration:
            stopped = False
    assert stopped != kept, (child_cpu, beats)
    assert kept or beats[-1] < 660, (child_cpu, beats)
`);
});

test('parses ps CPU time on macOS and Linux', () => {
  const parsed = JSON.parse(
    python(`print(json.dumps([m["cpu_seconds"](v) for v in
    ("3:04.29", "226:47.12", "00:03:04", "1-02:03:04", "120")]))`)
  );
  assert.deepEqual(parsed, [184.29, 13607.12, 184, 93784, 120]);
});

test('a running worker re-execs when its script is replaced, keeping its lock (hub-eaas7)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bdh-upgrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = join(dir, 'bd');
  writeFileSync(fake, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const copy = join(dir, 'beads-attribution.py');
  writeFileSync(copy, readFileSync(script));
  execFileSync(
    'python3',
    [
      '-c',
      `import fcntl, os, subprocess, sys, time
from pathlib import Path
copy, fake = sys.argv[1:]
state = Path(os.environ["BEADS_DIR"])
marker = state / "upgraded"
with subprocess.Popen(["sleep", "60"]) as holder:
    try:
        started = subprocess.check_output(["ps", "-o", "lstart=", "-p", str(holder.pid)],
                                          text=True, env={**os.environ, "LC_ALL": "C"}).strip()
        started = " ".join(started.split())
        lock = state / "lock"
        fd = os.open(lock, os.O_CREAT | os.O_RDWR, 0o600)
        fcntl.flock(fd, fcntl.LOCK_EX)
        worker = subprocess.Popen([sys.executable, copy, "--heartbeat-worker", fake, str(fd),
                                   str(holder.pid), started, "test-1"], pass_fds=(fd,))
        os.close(fd)
        source = Path(copy).read_text()
        new = Path(copy + ".new")
        # The worker compares against the script it saw at startup. A slow start
        # can see the first replacement as its baseline (hub-teg57), so keep
        # replacing (a new inode each time) until the marker shows a re-exec.
        for _ in range(100):
            assert worker.poll() is None, "worker exited instead of re-executing"
            if marker.exists():
                break
            new.write_text(f"open({str(marker)!r}, 'a').write('x')\\n" + source)
            os.replace(new, copy)
            time.sleep(.2)
        assert marker.exists(), "worker kept running the old script"
        assert worker.poll() is None, "worker exited instead of re-executing"
        with lock.open("r+") as check:
            try:
                fcntl.flock(check, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                pass
            else:
                raise AssertionError("the re-executed worker lost the lock")
        lock.unlink()
        assert worker.wait(timeout=10) == 0
    finally:
        holder.terminate()
`,
      copy,
      fake
    ],
    {
      env: {
        ...processHolderEnv,
        BEADS_ACTOR: 'test/shell/lane',
        BEADS_DIR: dir
      },
      timeout: 30000
    }
  );
});

test('an idle sleep process loses its heartbeat while still alive (hub-segw.25)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bdh-idle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = join(dir, 'bd');
  writeFileSync(
    fake,
    '#!/bin/sh\n[ "$1" = heartbeat ] || exit 2\necho beat >> "$BEADS_DIR/beats"\n',
    { mode: 0o755 }
  );
  execFileSync(
    'python3',
    [
      '-c',
      `import os, runpy, subprocess, sys, time
from pathlib import Path
m = runpy.run_path(sys.argv[1])
state = Path(os.environ["BEADS_DIR"])
beats = state / "beats"
with subprocess.Popen(["sleep", "60"]) as server:
    try:
        process = m["processes"]("-p", str(server.pid))[server.pid]
        def worker(bead):
            fd = os.open(state / bead, os.O_CREAT | os.O_RDWR, 0o600)
            return subprocess.Popen([sys.executable, sys.argv[1], "--heartbeat-worker", sys.argv[2],
                                     str(fd), str(process.pid), process.started, bead],
                                    pass_fds=(fd,))
        live = worker("live")
        for _ in range(50):
            if beats.exists():
                break
            time.sleep(.1)
        assert beats.exists(), "a new holder's claim was not renewed"
        assert live.poll() is None, "worker stopped while the holder was active"
        released = worker("released")
        (state / "released").unlink()
        assert released.wait(timeout=10) == 0
        assert live.poll() is None, "release stopped another bead's heartbeat"
        assert live.wait(timeout=10) == 0
        assert server.poll() is None
    finally:
        server.terminate()
`,
      script,
      fake
    ],
    {
      env: {
        ...processHolderEnv,
        BEADS_ACTOR: 'test/custom/session',
        BEADS_DIR: dir,
        BEADS_HUB_IDLE_SECONDS: '6'
      },
      timeout: 30000
    }
  );
});

test('a later claim by the same holder replaces stale merge evidence', () => {
  python(`
from unittest.mock import patch
holder = "test/codex/thread"
old = {"holder": holder, "at": "2026-12-10T00:00:00Z"}
row = dict(id="hub-x", status="in_progress", assignee=holder, revision=42,
           heartbeat_at="2026-12-15T00:00:00Z", metadata={"claimed_via": old})
def bd(args, **kw):
    if args[1] == "update":
        assert args[3:5] == ["--if-revision", "42"]
        row["metadata"] = json.loads(args[args.index("--metadata") + 1])
    return json.dumps([row])
with patch("subprocess.check_output", side_effect=bd) as calls:
    m["record_claim"]("bd", row, {"caller": "codex"})
    assert row["metadata"]["claimed_via"] == dict(old, caller="codex", at=row["heartbeat_at"])
    m["record_claim"]("bd", row, {"caller": "codex"})
    assert calls.call_count == 3  # read/write, then read only for an identical retry
`);
});

test('re-arms an idempotent native claim that has an assignee but no lease', () => {
  const calls = JSON.parse(
    python(`
import os
from unittest.mock import patch
actor = "test/codex/thread"
os.environ["BEADS_ACTOR"] = actor
row = {"id": "test-1", "assignee": actor}
current = {**row, "lease_expires_at": "2026-12-11T22:30:00Z"}
with patch("subprocess.run") as beat, patch("subprocess.check_output", return_value=json.dumps([current])) as show:
    m["rearm_claim"]("/test/bd", row)
assert row == current
print(json.dumps([beat.call_args.args[0], show.call_args.args[0]]))
`)
  );
  assert.deepEqual(calls, [
    ['/test/bd', 'heartbeat', 'test-1', '--json'],
    ['/test/bd', 'show', 'test-1', '--json']
  ]);
});

test('the startup hook preserves the captured holder when detaching its claim', () => {
  const logged = JSON.parse(
    python(`
import tempfile
from pathlib import Path
from unittest.mock import patch
holder = m["Process"](100, 1, "start", "S", "codex")
with tempfile.TemporaryDirectory() as tmp:
    log = str(Path(tmp) / "claims.log")
    with patch("os.fork", return_value=0), patch("os.setsid"), patch("os.dup2"), patch("builtins.print"):
        with patch.dict(m["hook_claim"].__globals__, {"claim": lambda *args, **kw: [*args, kw]}):
            args = m["hook_claim"]("/test/bd", "hub-1", log, {"caller": "codex"}, holder)
    assert args[3] is holder
    print(json.dumps(args[:3] + args[4:]))
`)
  );
  assert.deepEqual(logged, [
    '/test/bd',
    ['update', 'hub-1', '--claim'],
    { caller: 'codex' },
    { timeout: 10 }
  ]);
});

test('retains the original local close identity only for this session’s pinned claims', () => {
  python(`
from pathlib import Path
from tempfile import TemporaryDirectory
with TemporaryDirectory() as directory:
    path = Path(directory) / "holders.json"
    actor = "desk/codex/prior"
    prior = m["closing_prior_claim"]
    assert not prior(["close", "job-1"], actor, path)
    path.write_text(json.dumps({"job-1": actor, "job-2": "desk/codex/other"}))
    assert prior(["close", "job-1", "--reason", "done"], actor, path)
    assert prior(["done", "-r", "done", "job-1"], actor, path)
    assert not prior(["close", "--reason", "job-1", "job-3"], actor, path)
    assert not prior(["close", "job-2"], actor, path)
    assert not prior(["close", "job-3"], actor, path)
    assert not prior(["update", "job-1", "--claim"], actor, path)
`);
});

test('explicit caller metadata wins over nested agents and names the holder', () => {
  python(`
env = {"BEADS_CALLER":"grok","BEADS_CALLER_SESSION":"job-42","CODEX_THREAD_ID":"outer","REX_LABEL":"shared"}
actor, metadata = m["identity"]("desk",env,None,"codex")
assert actor.startswith("desk/grok/")
assert metadata == {"machine":"desk","caller":"grok","session":"job-42"}
env["BEADS_CALLER"] = "custom-service"
actor, metadata = m["identity"]("desk",env,None,"codex")
assert actor.startswith("desk/custom-service/") and metadata["caller"] == "custom-service"
for name, shown in (("Grok Bot", "grok-bot"), ("a/b.c", "a-b-c"), ("x" * 40, "x" * 32), ("2fast", "shell"), ("../", "shell")):
    actor, metadata = m["identity"]("desk",{**env, "BEADS_CALLER": name},None,"codex")
    assert actor.split("/")[1] == shown and actor.count("/") == 2 and metadata["caller"] == name, actor
del env["BEADS_CALLER_SESSION"]
assert "session" not in m["identity"]("desk",env,None,"codex")[1]
`);
});

test('a busy holder loses a claim it stopped naming; naming the bead keeps it (hub-ieeym)', () => {
  python(`
import os, tempfile, time
from contextlib import ExitStack
from subprocess import CompletedProcess
from unittest.mock import patch
heartbeat = m["heartbeat"]
P = m["Process"]
# hub-aki, 2026-12-19: the holding Codex thread moved on to other work, so its
# tree stayed busy and the claim renewed for days after its PR merged.
for named, kept in ((False, False), (True, True)):
    now = [0]
    beats = []
    with tempfile.NamedTemporaryFile() as lock, ExitStack() as stack:
        def snapshot(*args):
            return {10: P(10, 1, "start", "S", "codex", "%.2f" % (1.5 * now[0] / 60))}
        def advance(seconds):
            now[0] += seconds
            if named:
                os.utime(lock.name)  # a bdh command naming the bead
            if now[0] > 1200:
                raise StopIteration
        def renew(*args, **kwargs):
            beats.append(now[0])
            return CompletedProcess(args, 0)
        stack.enter_context(patch.dict(os.environ, BEADS_HUB_IDLE_SECONDS="600",
                                       BEADS_HUB_ISSUE_IDLE_SECONDS="300"))
        stack.enter_context(patch.dict(heartbeat.__globals__, processes=snapshot))
        stack.enter_context(patch("time.monotonic", side_effect=lambda: now[0]))
        stack.enter_context(patch("time.time", side_effect=lambda: 1e9 + now[0]))
        stack.enter_context(patch("time.sleep", side_effect=advance))
        stack.enter_context(patch("subprocess.run", side_effect=renew))
        real_utime = os.utime
        # Stamp the lock in the patched clock, as a real touch would be.
        stack.enter_context(patch("os.utime", side_effect=lambda f, *a, **k: real_utime(f, (1e9 + now[0],) * 2)))
        try:
            heartbeat("fake", lock.fileno(), 10, "start", "test")
            stopped = True
        except StopIteration:
            stopped = False
    assert stopped != kept, (named, beats)
    assert kept or beats[-1] < 360, (named, beats)
`);
});

test('a worker re-executed after a script update keeps both idle clocks', () => {
  // Every deploy reinstalls the script. Restarting the windows there kept
  // abandoned claims renewed for as long as deploys kept coming.
  python(
    `
import os, tempfile
from contextlib import ExitStack
from subprocess import CompletedProcess
from unittest.mock import patch
heartbeat = m["heartbeat"]
for resumed, lock_age, idle_so_far, stops in ((True, 400, 0, True), (False, 400, None, False),
                                              (True, 0, 590, True), (True, 0, 0, False)):
    now = [0]
    with tempfile.NamedTemporaryFile() as lock, ExitStack() as stack:
        os.utime(lock.name, (1e9 - lock_age,) * 2)
        def snapshot(*args):
            # A busy tree on the first sample only, then idle.
            return {10: m["Process"](10, 1, "start", "S", "codex", "0.00")}  # idle tree
        def advance(seconds):
            now[0] += seconds
            if now[0] > 120:
                raise StopIteration
        stack.enter_context(patch.dict(os.environ, BEADS_HUB_IDLE_SECONDS="600",
                                       BEADS_HUB_ISSUE_IDLE_SECONDS="300"))
        stack.enter_context(patch.dict(heartbeat.__globals__, processes=snapshot))
        stack.enter_context(patch("time.monotonic", side_effect=lambda: now[0]))
        stack.enter_context(patch("time.time", side_effect=lambda: 1e9 + now[0]))
        stack.enter_context(patch("time.sleep", side_effect=advance))
        stack.enter_context(patch("subprocess.run", side_effect=lambda *a, **k: CompletedProcess(a, 0)))
        real_utime = os.utime
        stack.enter_context(patch("os.utime", side_effect=lambda f, *a, **k: real_utime(f, (1e9 + now[0],) * 2)))
        try:
            heartbeat("fake", lock.fileno(), 10, "start", "test", idle_so_far)
            stopped = True
        except StopIteration:
            stopped = False
    assert stopped == stops, (resumed, lock_age, idle_so_far, stopped)
`
  );
});

test('a Codex claim follows its own thread, not the shared app server (hub-p0eh5)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bdh-codex-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  python(
    `
import os, tempfile
from contextlib import ExitStack
from pathlib import Path
from subprocess import CompletedProcess
from unittest.mock import patch
heartbeat = m["heartbeat"]
thread = "01a10b14-b791-79f2-b2f0-7610a679e241"
home = Path(${JSON.stringify(dir)})
day = home / "sessions" / "2026" / "10" / "05"
day.mkdir(parents=True)
rollout = day / f"rollout-2026-10-05T09-01-09-{thread}.jsonl"
rollout.write_text("{}")
found = m["codex_transcript"]({"CODEX_THREAD_ID": thread, "CODEX_HOME": str(home)})
assert found == rollout, found
assert m["codex_transcript"]({"CODEX_THREAD_ID": "../../x", "CODEX_HOME": str(home)}) is None
assert m["codex_transcript"]({}) is None
# The app server stays busy throughout; only the thread's transcript decides.
for writing, kept in ((False, False), (True, True)):
    now = [0]
    os.utime(rollout, (1e9,) * 2)
    with tempfile.NamedTemporaryFile() as lock, ExitStack() as stack:
        def snapshot(*args):
            return {10: m["Process"](10, 1, "start", "S", "codex", "%.2f" % (60.0 * now[0]))}
        def advance(seconds):
            now[0] += seconds
            os.utime(lock.name, (1e9 + now[0],) * 2)  # the holder keeps naming the bead
            if writing:
                os.utime(rollout, (1e9 + now[0],) * 2)
            if now[0] > 1200:
                raise StopIteration
        stack.enter_context(patch.dict(os.environ, BEADS_HUB_IDLE_SECONDS="600", CODEX_THREAD_ID=thread,
                                       CODEX_HOME=str(home)))
        stack.enter_context(patch.dict(heartbeat.__globals__, processes=snapshot))
        stack.enter_context(patch("time.monotonic", side_effect=lambda: now[0]))
        stack.enter_context(patch("time.time", side_effect=lambda: 1e9 + now[0]))
        stack.enter_context(patch("time.sleep", side_effect=advance))
        stack.enter_context(patch("subprocess.run", side_effect=lambda *a, **k: CompletedProcess(a, 0)))
        try:
            heartbeat("fake", lock.fileno(), 10, "start", "test")
            stopped = True
        except StopIteration:
            stopped = False
    assert stopped != kept, (writing, now[0])
    assert kept or now[0] < 700, now[0]
`
  );
});

test('a bdh command naming a held bead marks its claim worked on, without creating locks', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bdh-touch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  python(
    `
import os
from pathlib import Path
os.environ.update(BEADS_DIR=${JSON.stringify(dir)}, BEADS_ACTOR="test/codex/abc")
lock = m["heartbeat_lock"]
(Path(os.environ["BEADS_DIR"]) / "heartbeats").mkdir()
held = lock("hub-aki")
held.touch()
os.utime(held, (1, 1))
m["touch_named_claims"](["hub-aki", "--append-notes", "x"])
assert held.stat().st_mtime > 1
m["touch_named_claims"](["hub-other", "a,hub-x9"])
assert sorted(p.name for p in held.parent.iterdir()) == [held.name]
`
  );
});

test('a refused unclaim names the holder and never suggests --force', () => {
  python(`
import io, os
from contextlib import redirect_stderr
from subprocess import CompletedProcess
from unittest.mock import patch
native = ("Error unclaiming hub-aki: issue claimed by a different actor: hub-aki is held by desk/claude/a; "
          "coordinate with the holder — pass --force only if their claim is abandoned (crashed agent, expired lease)")
with patch.dict(os.environ, BEADS_ACTOR="desk/shell/abc", BEADS_DIR="/nonexistent"), \\
     patch("subprocess.run", return_value=CompletedProcess([], 1, None, native.encode())), \\
     redirect_stderr(io.StringIO()) as err:
    assert m["end_claims"]("bd", ["unclaim", "hub-aki"]) == 1
assert "held by desk/claude/a" in err.getvalue() and "/admin" in err.getvalue(), err.getvalue()
assert "--force" not in err.getvalue(), err.getvalue()
`);
});

test('filing a bug nobody will take tells its filer and keeps the native output', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bdh-'));
  const fake = join(dir, 'bd');
  const note = `${UNQUEUED_NOTE} no worker takes it.`;
  /**
   * @param {string} notes
   * @param {string[]} args
   * @param {number} [status]
   */
  const file = (notes, args, status = 0) => {
    const row = JSON.stringify([{ id: 'hub-x1', notes }]);
    writeFileSync(
      fake,
      `#!/bin/sh
if [ "$1" = show ]; then [ -n "$NO_SHOW" ] && exit 1; printf '%s' '${row}'; exit; fi
case "$*" in *--json*) printf '%s' '${row}';; *) echo '✓ Created issue: hub-x1 — A re-run fails';; esac
exit ${status}
`,
      { mode: 0o755 }
    );
    return spawnSync('python3', [script, fake, 'create', 'A bug', ...args], {
      env: { ...process.env, BEADS_HUB_MACHINE: 'test' },
      encoding: 'utf8'
    });
  };
  try {
    for (const args of [
      ['--type', 'bug'],
      ['--type=bug'],
      ['-t', 'bug'],
      ['-tbug', '--json']
    ]) {
      const told = file(`Seen twice.\n${note}`, args);
      assert.equal(told.status, 0);
      assert.equal(told.stderr, `hub-x1: ${note}\n`, args.join(' '));
      if (args.includes('--json'))
        assert.equal(JSON.parse(told.stdout)[0].id, 'hub-x1');
      else assert.match(told.stdout, /^✓ Created issue: hub-x1/);
    }
    assert.equal(file('Seen twice.', ['-t', 'bug']).stderr, '');
    assert.equal(file(note, ['-t', 'bug'], 3).status, 3);
    process.env.NO_SHOW = '1';
    const unread = file(note, ['-t', 'bug']);
    assert.equal(unread.status, 0, 'a failed hint never fails the create');
  } finally {
    delete process.env.NO_SHOW;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a refused claim prints one line naming the holder and leaves them a comment', () => {
  python(`
import io, os
from contextlib import redirect_stderr
from subprocess import CompletedProcess, TimeoutExpired
from unittest.mock import patch
row = dict(id="hub-x", status="in_progress", assignee="first", revision=8)
comments = []
refused = CompletedProcess([], 3, b"[]", b'Error: 409 already_claimed: held\\nError: 409 conflict: Claim changed.\\n')
def run(args, **kwargs):
    if args[:2] == ["bd", "comment"]:
        comments.append(dict(text=args[3]))
        return CompletedProcess(args, 0)
    return refused
def check_output(args, **kwargs):
    if args[:2] == ["bd", "comments"]:
        return json.dumps(comments)
    return json.dumps([row])
with patch.dict(os.environ, BEADS_ACTOR="second"), \\
     patch("subprocess.run", side_effect=run), \\
     patch("subprocess.check_output", side_effect=check_output):
    def attempt():
        with redirect_stderr(io.StringIO()) as errors:
            assert m["claim"]("bd", ["update", "hub-x", "--claim"], {}, None) == 3
        return errors.getvalue()
    said = attempt()
    assert said.strip().splitlines() == [
        "hub-x is held by first. Leave it with them; run dibs ready to find another task."], said
    assert comments == [dict(text="Competing claim by second while held by first.")]
    attempt()
    assert len(comments) == 1, "a repeat attempt does not repeat the comment"
    row.update(assignee="second")
    assert "already_claimed" in attempt(), "no holder to name: the native error stays"
    row.update(assignee="first")
    comments.clear()
    def broken(args, **kwargs):
        raise TimeoutExpired("comment", 5)
    with patch("subprocess.run", side_effect=lambda a, **k: refused if a[1] == "update" else broken(a)):
        said = attempt()
    assert said.strip().splitlines() == [
        "hub-x is held by first. Leave it with them; run dibs ready to find another task."], said
`);
});

test('a claim that fails for another reason keeps the native error', () => {
  python(`
import io, os
from contextlib import redirect_stderr
from subprocess import CompletedProcess
from unittest.mock import patch
row = dict(id="hub-x", status="in_progress", assignee="first", revision=8)
with patch.dict(os.environ, BEADS_ACTOR="second"), \\
     patch("subprocess.run", return_value=CompletedProcess([], 1, b"", b"Error: 503 hub unavailable\\n")), \\
     patch("subprocess.check_output", side_effect=lambda *a, **k: json.dumps([row] if a[0][1] == "show" else [])):
    with redirect_stderr(io.StringIO()) as errors:
        assert m["claim"]("bd", ["update", "hub-x", "--claim"], {}, None) == 1
    assert "503 hub unavailable" in errors.getvalue()
`);
});

test('groom bounds a mixed backlog and verifies exact results on resume', () => {
  python(String.raw`
from subprocess import CompletedProcess
from unittest.mock import patch
import io
from contextlib import redirect_stdout, redirect_stderr

rows = {f"demo-{i}": dict(id=f"demo-{i}", status="open", revision="10", priority=2,
                         notes="source: https://example.org/item", labels=["repo:demo"])
        for i in range(134)}
plan = [dict(before=row.copy(), changes=dict(priority=3, append_notes="triaged"))
        for row in rows.values()]
plan[1]["changes"]["labels"] = ["repo:demo", "dispatch"]
plan[2]["changes"]["parent"] = "demo-99"
rows["demo-3"].update(revision="11", priority=1)
rows["demo-4"].update(assignee="someone")
writes = []
reads = []
def run(args, **kwargs):
    binary, op, bead, *flags = args
    row = rows[bead]
    if op == "show":
        reads.append(bead)
        return CompletedProcess(args, 0, json.dumps([row]), "")
    assert flags == ["--if-revision", "10", "--priority=3", "--append-notes=triaged", "--json"]
    writes.append(bead)
    if bead == "demo-5":
        row.update(assignee="other", status="in_progress", revision="11")
        return CompletedProcess(args, 13, "", "stale")
    row.update(priority=3, revision="11")
    if bead != "demo-6":
        row["notes"] += "\ntriaged"
    return CompletedProcess(args, 0, "", "")

def window(offset, expected, *args):
    out = io.StringIO()
    with patch("pathlib.Path.read_text", return_value=json.dumps(plan)), patch("subprocess.run", side_effect=run), redirect_stdout(out), redirect_stderr(io.StringIO()):
        assert m["groom"]("bd", ["plan", "--offset", str(offset), *args]) == expected
    return [json.loads(line)["state"] for line in out.getvalue().splitlines()]

assert window(0, 1)[0] == "ready" and not writes and len(reads) == 10
states = window(0, 1, "--apply")
assert states[:7] == ["verified", "unguarded", "unguarded", "conflict", "claimed", "claimed", "conflict"], states
assert writes == ["demo-0", "demo-5", "demo-6", "demo-7", "demo-8", "demo-9"]
assert window(0, 1, "--apply")[6] == "conflict" and len(writes) == 6
for offset in range(10, 134, 10):
    assert window(offset, 0, "--apply") == ["verified"] * min(10, 134-offset)
assert len(writes) == 130
plan.append(plan[0])
assert window(0, 2, "--apply") == [] and len(writes) == 130
`);
});

test('groom stops on throttling and reads back an ambiguous write before retry', () => {
  python(`
from subprocess import CompletedProcess
from unittest.mock import patch
before = dict(id="demo-1", status="open", revision="1", priority=2)
item = m["groom_item"]
for error, seconds in [("429 Retry-After: 75", 75), ("rate limit", 60)]:
    with patch("time.sleep") as sleep, patch("subprocess.run", side_effect=[
        CompletedProcess([], 0, json.dumps([before]), ""),
        CompletedProcess([], 1, "", error),
        CompletedProcess([], 0, json.dumps([dict(before, priority=1, revision="2")]), "")
    ]) as run:
        try:
            item("bd", before, {"priority": 1}, True)
            assert False
        except ValueError as exc:
            assert "rate limited" in str(exc)
        sleep.assert_called_once_with(seconds)
        assert item("bd", before, {"priority": 1}, True) == "verified"
        assert run.call_count == 3
`);
});

test('interactive repo claims isolate edits, reuse only the same claim and preserve changed branches', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dibs-checkouts-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, 'demo');
  const env = {
    ...process.env,
    HOME: home,
    BEADS_DIR: home,
    BEADS_HUB_MACHINE: 'test',
    BEADS_CALLER: 'codex',
    BEADS_CALLER_SESSION: 'example',
    BEADS_HUB_SESSION_TOKEN: ''
  };
  const opts = { cwd, env, encoding: /** @type {const} */ ('utf8') };
  execFileSync('git', ['init', '-q', '-b', 'trunk', cwd]);
  /** @param {...string} args */
  const git = (...args) => execFileSync('git', args, opts).trim();
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-qm',
    'initial',
    '--allow-empty'
  );
  git('remote', 'add', 'origin', cwd);
  const fake = join(home, 'bd');
  writeFileSync(
    fake,
    `#!/bin/sh
printf '[{"id":"%s","labels":[ "repo:%s" ],"assignee":"%s","status":"in_progress","started_at":"%s","lease_expires_at":"%s"}]' "$2" "$REPO" "\${HOLDER:-$BEADS_ACTOR}" "$START" "$END"
`,
    { mode: 0o755 }
  );
  /**
   * @param {string} id
   * @param {NodeJS.ProcessEnv} [extra]
   */
  const run = (id, extra = {}) =>
    spawnSync('python3', [script, fake, 'worktree', id], {
      ...opts,
      env: {
        ...env,
        REPO: 'demo',
        START: 'one',
        END: '2099-01-01T00:00:00Z',
        ...extra
      }
    });
  /**
   * @param {string} id
   * @param {NodeJS.ProcessEnv} [extra]
   */
  const tree = (id, extra = {}) => {
    const r = run(id, extra);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const first = tree('hub-a');
  assert.equal(first.includes('\n'), false);
  writeFileSync(join(first, 'draft'), 'pending');
  assert.equal(tree('hub-a'), first);
  assert.notEqual(tree('hub-b'), first);
  assert.notEqual(tree('hub-a', { START: 'two' }), first);
  assert.equal(git('branch', '--show-current'), 'trunk');
  for (const extra of [
    { REPO: 'elsewhere' },
    { REPO: '' },
    { HOLDER: 'other' },
    { END: '2000-01-01T00:00:00Z' }
  ])
    assert.notEqual(run('hub-a', extra).status, 0);
  git('-C', first, 'switch', '-qc', 'other');
  assert.notEqual(run('hub-a').status, 0);
  assert.equal(readFileSync(join(first, 'draft'), 'utf8'), 'pending');
});

test('worktree --done removes a worktree only once GitHub has its work (hub-s6ypu)', (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'dibs-done-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const main = join(home, 'demo');
  const tree = join(home, 'tree');
  const pulls = join(home, 'pulls.json');
  mkdirSync(join(home, 'bin'));
  writeFileSync(join(home, 'bin/gh'), `#!/bin/sh\ncat "${pulls}"\n`, {
    mode: 0o755
  });
  const env = {
    ...process.env,
    PATH: join(home, 'bin') + ':' + process.env.PATH,
    HOME: home,
    BEADS_DIR: home,
    BEADS_HUB_MACHINE: 'test',
    BEADS_HUB_SESSION_TOKEN: ''
  };
  execFileSync('git', ['init', '-q', '-b', 'trunk', main]);
  /** @param {...string} args */
  const git = (...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args],
      { cwd: main, env, encoding: 'utf8' }
    ).trim();
  writeFileSync(join(main, '.gitignore'), '.env.local\n');
  git('add', '.');
  git('commit', '-qm', 'initial');
  git('worktree', 'add', '-q', '-b', 'work', tree);
  /**
   * @param {string} cwd
   * @param {...string} rest
   */
  const done = (cwd, ...rest) =>
    spawnSync(
      'python3',
      [script, '/usr/bin/false', 'worktree', '--done', ...rest],
      { cwd, env, encoding: 'utf8' }
    );
  /** @param {RegExp} why */
  const kept = (why) => {
    const result = done(tree);
    assert.equal(result.status, 1);
    assert.match(result.stderr, why);
    assert.ok(existsSync(tree));
  };
  writeFileSync(pulls, '[]');
  kept(/Push it and open the PR first/);
  writeFileSync(pulls, '[{"state":"closed","merged_at":null}]');
  kept(/Push it and open the PR first/);
  writeFileSync(pulls, '[{"state":"open"}]');
  writeFileSync(join(tree, 'draft'), 'pending');
  kept(/uncommitted changes/);
  rmSync(join(tree, 'draft'));
  writeFileSync(join(tree, '.env.local'), 'secret');
  kept(/\.env\.local is ignored/);
  rmSync(join(tree, '.env.local'));
  assert.match(done(main).stderr, /main checkout/);
  const result = done(tree);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(`Continue from ${main}`));
  assert.equal(existsSync(tree), false);
  git('worktree', 'add', '-q', tree, 'work');
  assert.equal(done(main, tree).status, 0);
  assert.equal(existsSync(tree), false);
  assert.ok(git('rev-parse', 'work'));
});

test('a new task worktree installs locked dependencies and keeps stdout to the path (hub-yse68)', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dibs-deps-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, 'demo');
  const bin = join(home, 'bin');
  mkdirSync(bin);
  // A fake npm records where it ran and prints to stdout like the real one.
  writeFileSync(
    join(bin, 'npm'),
    `#!/bin/sh
echo "npm $*" >> "$HOME/npm.log"
echo "added 1 package"
case "$*" in */hub) exit 1 ;; esac
`,
    { mode: 0o755 }
  );
  const env = {
    ...process.env,
    PATH: bin + ':' + process.env.PATH,
    HOME: home,
    BEADS_DIR: home,
    BEADS_HUB_MACHINE: 'test',
    BEADS_CALLER: 'codex',
    BEADS_CALLER_SESSION: 'example',
    BEADS_HUB_SESSION_TOKEN: ''
  };
  const opts = { cwd, env, encoding: /** @type {const} */ ('utf8') };
  execFileSync('git', ['init', '-q', '-b', 'trunk', cwd]);
  mkdirSync(join(cwd, 'hub'));
  writeFileSync(join(cwd, 'package-lock.json'), '{}');
  writeFileSync(join(cwd, 'hub/package-lock.json'), '{}');
  /** @param {...string} args */
  const git = (...args) => execFileSync('git', args, opts).trim();
  git('add', '.');
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-qm',
    'initial'
  );
  git('remote', 'add', 'origin', cwd);
  const fake = join(home, 'bd');
  writeFileSync(
    fake,
    `#!/bin/sh
printf '[{"id":"%s","labels":["repo:demo"],"assignee":"%s","status":"in_progress","started_at":"one","lease_expires_at":"2099-01-01T00:00:00Z"}]' "$2" "$BEADS_ACTOR"
`,
    { mode: 0o755 }
  );
  const run = () =>
    spawnSync('python3', [script, fake, 'worktree', 'hub-a'], opts);
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /^\S+\n$/);
  assert.match(first.stderr, /Dependency install failed .*npm run setup/);
  const log = readFileSync(join(home, 'npm.log'), 'utf8').trim().split('\n');
  assert.equal(log.length, 2);
  assert.match(log[0], /^npm ci --ignore-scripts .* --prefix \S+$/);
  assert.doesNotMatch(log[0], /\/hub$/);
  assert.match(log[1], /--prefix \S+\/hub$/);
  // Resuming reuses the checkout and installs nothing again.
  assert.equal(run().status, 0);
  assert.equal(
    readFileSync(join(home, 'npm.log'), 'utf8').trim().split('\n').length,
    2
  );
});

test('ready hides the native setup tip and preserves task titles and errors', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dibs-ready-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = join(dir, 'bd');
  writeFileSync(
    fake,
    `#!/bin/sh
echo "hub-1 Tip: document bd setup"
echo "💡 Tip: Run 'bd setup claude'"
echo "Tip: Run 'bd setup claude'" >&2
echo "warning" >&2
exit 3
`,
    { mode: 0o755 }
  );
  const result = spawnSync('python3', [script, fake, 'ready'], {
    env: { ...process.env, BEADS_HUB_MACHINE: 'test' },
    encoding: 'utf8'
  });
  assert.equal(result.status, 3);
  assert.equal(result.stdout, 'hub-1 Tip: document bd setup\n');
  assert.equal(result.stderr, 'warning\n');
});

test('create help gives a retry-safe graph example before native help', () => {
  for (const args of [
    ['create', '--help'],
    ['help', 'create'],
    ['new', '-h']
  ]) {
    const result = spawnSync('python3', [script, '/bin/echo', ...args], {
      env: { ...process.env, BEADS_HUB_MACHINE: 'test' },
      encoding: 'utf8'
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /dibs create --graph plan.json/);
    const example = JSON.parse(
      result.stdout.split('\n').find((line) => line.startsWith('{')) ?? '{}'
    );
    assert.ok(example.nodes[0].id);
    assert.equal(example.nodes[1].deps[0].target, example.nodes[0].key);
    assert.ok(result.stdout.endsWith(args.join(' ') + '\n'));
  }
});

test('gate and help output name dibs, never a bare bd, and keep task ids and paths', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dibs-gate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = join(dir, 'bd');
  writeFileSync(
    fake,
    `#!/bin/sh
echo "Created gate bd-1x"
echo "Resolve with: bd gate resolve bd-1x"
echo "Usage: bd gate [command]  (see /usr/bin/bd show)"
echo "Run 'bd gate --help' for details" >&2
`,
    { mode: 0o755 }
  );
  for (const args of [['gate', 'create'], ['gate', '--help'], ['help']]) {
    const result = spawnSync('python3', [script, fake, ...args], {
      env: { ...process.env, BEADS_HUB_MACHINE: 'test' },
      encoding: 'utf8'
    });
    assert.equal(result.status, 0, args.join(' '));
    assert.equal(
      result.stdout,
      'Created gate bd-1x\nResolve with: dibs gate resolve bd-1x\nUsage: dibs gate [command]  (see /usr/bin/bd show)\n'
    );
    assert.equal(result.stderr, "Run 'dibs gate --help' for details\n");
  }
});

test('heartbeat exits on confirmed close, release or local launcher exit while holder lives', () => {
  python(`
import os, tempfile
from subprocess import CompletedProcess
from unittest.mock import patch
heartbeat = m["heartbeat"]
holder = m["Process"](10, 1, "start", "S", "bash")
for ended in ("closed", "open", None):
    with tempfile.TemporaryDirectory() as state, patch.dict(os.environ,
            BEADS_DIR=state, BEADS_ACTOR="actor", DIBS_LOCAL_LAUNCHER="99"):
        lock = m["heartbeat_lock"]("hub-1")
        lock.parent.mkdir()
        other = m["heartbeat_lock"]("hub-2")
        other.touch()
        def finish(seconds):
            assert sleep.call_count == 1
            if ended:
                def show(argv, **kwargs):
                    bead = argv[2]
                    status = ended if bead == "hub-1" else "in_progress"
                    return json.dumps([dict(id=bead, status=status)])
                with patch("subprocess.check_output", side_effect=show):
                    assert m["end_claims"]("bd", ["close" if ended == "closed" else "unclaim", "hub-1", "--reason", "hub-2"]) == 0
            else:
                launcher.side_effect = ProcessLookupError
        with lock.open("w") as fd, patch.dict(heartbeat.__globals__, processes=lambda *a: {10: holder}), \\
                patch("os.kill") as launcher, patch("time.sleep", side_effect=finish) as sleep, \\
                patch("subprocess.run", return_value=CompletedProcess([], 0)):
            heartbeat("bd", fd.fileno(), 10, "start", "hub-1")
            assert sleep.call_count == 1 and other.exists()
            launcher.assert_called_with(99, 0)
`);
});

test('one bot job keeps its holder across shells while independent jobs stay isolated', () => {
  python(`
from types import SimpleNamespace
def holder(pid, **env):
    process = SimpleNamespace(pid=pid, started="today")
    return m["identity"]("desk", {"BEADS_CALLER":"bot", **env}, process, None)[0]
assert holder(1) != holder(2)
claim = holder(1, BEADS_CALLER_SESSION="run-1")
assert claim == holder(2, BEADS_CALLER_SESSION="run-1")
assert claim != holder(2, BEADS_CALLER_SESSION="run-2")
`);
});

test('a refused close says how to keep one session, not to force it (hub-jl5g8)', () => {
  python(`
import os
os.environ["BEADS_ACTOR"] = "bot/shell/b"
said = lambda holder: m["HELD_CLOSE"].sub(m["explain_held_close"],
    f'cannot close hub-x: assignee is "{holder}", and the server did not accept this caller as the assignee; reclaim or use --force to override')
same = said("bot/shell/a")
assert "BEADS_CALLER_SESSION=" in same and "BEADS_CALLER=" in same, same
assert "--force" not in same and "dibs show hub-x" in same, same
other = said("server/claude/a")
assert other == "cannot close hub-x: server/claude/a holds it. Leave it with them.", other
`);
});

test('pickup starts the agent only for waiting work, then blocks a task it cannot finish (hub-4xl42)', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'pickup-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const fake = join(home, 'bd');
  writeFileSync(
    fake,
    '#!/bin/sh\necho "$@" >> "$HOME/calls"\n[ "$1" = ready ] && cat "$HOME/ready"\nexit 0\n',
    { mode: 0o755 }
  );
  const agent = join(home, 'agent');
  writeFileSync(
    agent,
    '#!/bin/sh\ncat >> "$HOME/prompts"\nenv | grep "^BEADS_" >> "$HOME/leaked"\nexit 1\n',
    { mode: 0o755 }
  );
  python(
    `
import os
from pathlib import Path
from unittest.mock import patch
home = Path(${JSON.stringify(home)})
clock = [1_000_000]
def run(*flags):
    return m["pickup"](${JSON.stringify(fake)}, [*flags, "--", ${JSON.stringify(agent)}], now=lambda: clock[0])
prompts = lambda: (home / "prompts").read_text().count("hub-a") if (home / "prompts").exists() else 0
with patch.dict(os.environ, HOME=str(home), BEADS_ACTOR="server/shell/x", BEADS_HUB_MACHINE="server"):
    (home / "ready").write_text("[]")
    assert run("--label", "handoff-claude") == 0 and prompts() == 0, "nothing waiting"
    (home / "ready").write_text('[{"id": "hub-a"}]')
    for n in (1, 2, 3):
        assert run("--label", "handoff-claude") == 1 and prompts() == n
        assert run("--label", "handoff-claude") == 0 and prompts() == n, "backs off"
        clock[0] += 600 * n
    assert run("--label", "handoff-claude") == 0 and prompts() == 3, "stops after three"
    assert "update hub-a --status blocked --append-notes" in (home / "calls").read_text()
    assert "--exclude-type=epic --exclude-label=parked" in (home / "calls").read_text(), "same rules as dibs ready"
    leaked = (home / "leaked").read_text().split()
    assert len(set(leaked)) == 3 and all(l.startswith("BEADS_CALLER_SESSION=") for l in leaked), "each run gets its own identity"
    assert run("--label", "handoff-claude") == 1 and prompts() == 4, "reopening tries again"
    with patch.dict(os.environ, DIBS_PICKUP="handoff-claude"):
        try:
            run("--label", "handoff-other")
            raise SystemExit("an agent escaped its allowed commands")
        except ValueError as error:
            assert "cannot run inside" in str(error)
    for bad in (["--label", "ops"], [], ["--label", "handoff-claude", "--wat", "1"]):
        try:
            run(*bad)
            raise SystemExit("accepted " + str(bad))
        except ValueError as error:
            assert "Usage: dibs pickup" in str(error)
`
  );
});

test('pickup frees what its dead agent held and restarts at once, only the first time (hub-h3p95)', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'pickup-dead-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const fake = join(home, 'bd');
  writeFileSync(
    fake,
    '#!/bin/sh\necho "$BEADS_CALLER $BEADS_CALLER_SESSION $@" >> "$HOME/calls"\n[ -f "$HOME/$1" ] && cat "$HOME/$1"\nexit 0\n',
    { mode: 0o755 }
  );
  const agent = join(home, 'agent');
  writeFileSync(
    agent,
    '#!/bin/sh\necho "$BEADS_CALLER_SESSION" >> "$HOME/started"\n',
    {
      mode: 0o755
    }
  );
  python(
    `
import fcntl, json, os
from pathlib import Path
from unittest.mock import patch
home = Path(${JSON.stringify(home)})
(home / "heartbeats").mkdir()
clock = [1_000_000]
holder = "server/claude/abc"
def run():
    assert m["pickup"](${JSON.stringify(fake)}, ["--label", "handoff-claude", "--", ${JSON.stringify(agent)}], now=lambda: clock[0]) == 0
    clock[0] += 60
sessions = lambda: (home / "started").read_text().split()
released = lambda: (home / "calls").read_text().count(" unclaim hub-a")
def claimed(session, status="in_progress"):
    (home / "ready").write_text("[]")
    (home / "show").write_text(json.dumps([{"id": "hub-a", "status": status, "assignee": holder,
        "metadata": {"claimed_via": {"caller": "claude", "session": session, "holder": holder}}}]))
waiting = lambda: (home / "ready").write_text('[{"id": "hub-a"}]')
with patch.dict(os.environ, HOME=str(home), BEADS_DIR=str(home), BEADS_ACTOR="server/shell/x", BEADS_HUB_MACHINE="server"):
    os.environ.pop("BEADS_HUB_SESSION_TOKEN", None)
    beat = m["heartbeat_lock"]("hub-a", holder)
    waiting(); run()
    first = sessions()[0]
    claimed(first); run()
    assert released() == 0, "no heartbeat to judge by: leave it to the lease"
    with open(beat, "w") as alive:
        fcntl.flock(alive, fcntl.LOCK_EX)
        run()
        assert released() == 0, "a live agent keeps its claim"
    claimed("someone-else"); run()
    assert released() == 0, "another session's claim is not ours to free"
    clock[0] += 600; waiting(); run()
    second = sessions()[1]
    state = home / ".local/state/dibs/pickup/handoff-claude.json"
    state.write_text(json.dumps({"hub-a": {"count": 1, "at": clock[0], "session": second}}))
    claimed(second); waiting(); run()
    assert released() == 1 and "claude " + second + " unclaim hub-a" in (home / "calls").read_text()
    assert len(sessions()) == 3, "first restart is immediate"
    claimed(sessions()[2]); waiting(); run()
    assert released() == 2 and len(sessions()) == 3, "the second waits, so a crash loop cannot spend"
`
  );
});
