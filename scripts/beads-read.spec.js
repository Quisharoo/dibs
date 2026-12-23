import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const script = new URL('./beads-read.py', import.meta.url).pathname;

/**
 * @param {string[]} args - CLI arguments.
 * @param {string} [mode] - Simulated backend behavior.
 */
function run(args, mode = 'unsupported') {
  const dir = mkdtempSync(join(tmpdir(), 'beads-read-'));
  const fake = join(dir, 'bd');
  const calls = join(dir, 'calls');
  writeFileSync(
    fake,
    `#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
with open(os.environ['TEST_CALLS'], 'a') as f: f.write(json.dumps(args)+'\\n')
mode = os.environ['TEST_MODE']
if mode == 'no-comments':
    print('ListRequest.IncludeComments is not expressible on the v0 wire', file=sys.stderr)
    sys.exit(1)
if mode == 'native':
    print('native output'); sys.exit(0)
if mode == 'denied' or (mode == 'fallback-denied' and '--limit=0' in args):
    print('unauthorized', file=sys.stderr); sys.exit(7)
if args[0] == 'stale':
    msg = 'operation "GetStaleIssues" not supported by the http backend'
    if '--json' in args: print(json.dumps({'error':msg}))
    else: print(msg,file=sys.stderr)
    sys.exit(1)
if mode == 'ages':
    rows = [dict(id='test-1',priority=1,status='closed',updated_at='2000-01-01T00:00:00Z'),
            dict(id='test-2',priority=2,status='open',updated_at='2099-01-01T00:00:00Z'),
            dict(id='test-3',priority=2,title='Lease',status='in_progress',assignee='a',
                 metadata={'claimed_via':{'holder':'a','at':'2020-01-01T00:00:00Z'}},
                 updated_at='2020-01-02T00:00:00Z',heartbeat_at='2020-01-03T00:00:00Z',
                 lease_expires_at='2020-01-03T00:05:00Z')]
    print(json.dumps(rows) if '--json' in args else '├── ◐ test-3 P2 Lease')
    sys.exit(0)
if args[0] == 'search' or any(a.startswith('--title') for a in args):
    capability = 'search' if args[0] == 'search' else 'title'
    print(f'Error: operation "Reader.List" not supported by the http backend (capability "issues.list.{capability}" not advertised by bd serve)', file=sys.stderr); sys.exit(1)
rows = [
 {'id':'test-1','title':'Unrelated','status':'open','priority':1,'issue_type':'task'},
 {'id':'test-2','title':'Fixed SEARCH defect','status':'closed','priority':2,'issue_type':'bug'},
 {'id':'test-3','title':'Search incident','status':'open','priority':2,'issue_type':'bug'}]
if '--status' in args: rows = [r for r in rows if r['status'] == args[args.index('--status')+1]]
print(json.dumps(rows))
`,
    { mode: 0o700 }
  );
  try {
    const result = spawnSync('python3', [script, fake, ...args], {
      env: { ...process.env, TEST_MODE: mode, TEST_CALLS: calls },
      encoding: 'utf8'
    });
    return {
      ...result,
      calls: readFileSync(calls, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('search includes closed matches and applies its limit after matching', () => {
  const r = run(['search', 'search', '--json', '--limit', '1']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.deepEqual(
    JSON.parse(r.stdout).map((/** @type {{id: string}} */ row) => row.id),
    ['test-2']
  );
  assert.deepEqual(r.calls[1], ['list', '--all', '--limit=0', '--json']);
});

test('title filters retain explicit status and ID queries match prefixes', () => {
  const title = run(['list', '--title=SEARCH', '--status', 'open', '--json']);
  assert.deepEqual(
    JSON.parse(title.stdout).map((/** @type {{id: string}} */ row) => row.id),
    ['test-3']
  );
  const id = run(['search', '--query', 'test-2', '--json']);
  assert.deepEqual(
    JSON.parse(id.stdout).map((/** @type {{id: string}} */ row) => row.id),
    ['test-2']
  );
});

test('native success and unrelated failures are never replaced with local results', () => {
  const native = run(['search', 'search'], 'native');
  assert.equal(native.stdout, 'native output\n');
  assert.equal(native.calls.length, 1);
  for (const mode of ['denied', 'fallback-denied']) {
    const r = run(['search', 'search', '--json'], mode);
    assert.equal(r.status, 7);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, 'unauthorized\n');
  }
});

test('unlimited and readable search output work without mutating tasks', () => {
  const r = run(['search', 'SEARCH', '--limit=0']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(
    r.stdout,
    /test-2 \[P2\] \[bug\] \[closed\] Fixed SEARCH defect/
  );
  assert.match(r.stdout, /test-3/);
  assert.ok(r.calls.every((args) => ['search', 'list'].includes(args[0])));
});

test('compact limits and query flags filter before limiting', () => {
  const r = run(['search', '--query=SEARCH', '-n1', '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(
    JSON.parse(r.stdout).map((/** @type {{id: string}} */ row) => row.id),
    ['test-2']
  );
});

test('formatting modes the adapter cannot preserve retain the native failure', () => {
  const r = run(['search', 'search', '--long']);
  assert.equal(r.status, 1);
  assert.equal(r.calls.length, 1);
  assert.match(r.stderr, /not advertised/);
});

test('stale filters by timestamp and active status before limiting', () => {
  const r = run(['stale', '--days', '14', '-n1', '--json'], 'ages');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(
    JSON.parse(r.stdout).map((/** @type {{id:string}} */ row) => row.id),
    ['test-3']
  );
  assert.match(run(['stale', '-d14'], 'ages').stdout, /test-3.*updated/);
  assert.equal(run(['stale'], 'denied').status, 7);
});

test('both tree views show claim timing and expired leases without changing JSON', () => {
  for (const args of [['children', 'test-1'], ['list']]) {
    const r = run(args, 'ages');
    assert.match(
      r.stdout,
      /├── ◐ test-3 P2 Lease.*updated .*claimed .*lease renewed .*EXPIRED/
    );
    const raw = run([...args, '--json'], 'ages');
    assert.equal(raw.calls.length, 1);
    assert.equal(JSON.parse(raw.stdout).length, 3);
  }
});

test('hub list directs callers to the thread without silently dropping replies or fetching every issue', () => {
  const args = ['list', '--json', '--include-comments'];
  const r = run(args, 'no-comments');
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  assert.deepEqual(r.calls, [args]);
  assert.match(r.stderr, /ListRequest.IncludeComments/);
  assert.match(r.stderr, /dibs comments <id> --json/);
  assert.match(run(['list', '--help'], 'native').stdout, /comments_omitted/);
  assert.equal(run(args, 'native').stdout.trim(), 'native output');
  assert.equal(run(args, 'denied').stderr.trim(), 'unauthorized');
});

test('moved reports work since the last successful manual read', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'moved-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const binary = join(cwd, 'bd-hub');
  const owner = join(cwd, 'bdh');
  writeFileSync(
    owner,
    `#!/bin/sh
case "$*" in
  "open --print-only") echo https://hub.example/owner ;;
  conventions) echo '- One area: \`web\`, \`ops\`.' ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o700 }
  );
  writeFileSync(
    binary,
    `#!/bin/sh
case "$*" in
  "gate list --limit=0 --json") echo '[{"status":"open","await_type":"human"},{"status":"closed","await_type":"human"},{"status":"open","await_type":"timer"}]' ;;
  "list --status=closed --closed-after "*) echo '[
    {"id":"a","title":"First","status":"closed","closed_at":"2025-01-02T00:00:00Z","labels":["web"],"close_reason":"Merged org/project#42 (Bead: a)"},
    {"id":"b","title":"Second","status":"closed","closed_at":"2025-01-03T00:00:00Z","close_reason":"PR #3 opened"},
    {"id":"c","title":"Outside","status":"closed","closed_at":"2025-01-01T00:00:00Z"}]' ;;
  "list --status=in_progress --limit=0 --json") echo '[
    {"id":"d","title":"Build","status":"in_progress"},
    {"id":"f","title":"Expired","status":"in_progress","lease_expires_at":"2020-01-01T00:00:00Z"}]' ;;
  "list --status=blocked --limit=0 --json") echo '[{"id":"e","title":"Blocked","status":"blocked"}]' ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o700 }
  );
  const report = (/** @type {string[]} */ ...args) => {
    const result = spawnSync('python3', [script, binary, 'moved', ...args], {
      cwd,
      encoding: 'utf8'
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    return result.stdout;
  };
  const cursor = join(cwd, 'moved-since');
  writeFileSync(cursor, '2025-01-01T00:00:00Z');
  const summary =
    'Dibs moved since 2025-01-01T00:00:00Z · 2 closed (1 shipped) · 0 current (0 holders) · 1 expired · 1 without lease · 1 blocked · 1 waiting on you';
  const work = `Expired
  f Expired · unassigned  [updated unknown, started unknown, lease renewed unknown, EXPIRED]
No lease
  d Build · unassigned  [updated unknown, started unknown, no lease]
Blocked
  e Blocked
Waiting on you: 1 · https://hub.example/owner
`;
  assert.equal(
    report('--one-line'),
    summary + ' · https://hub.example/owner\n'
  );
  assert.equal(
    report(),
    summary +
      '\nShipped\n  web (1)\n    a First\nAlso closed: 1 closed without citing a landed PR\n' +
      work
  );
  assert.equal(
    report('--since', '2025-01-04'),
    'Dibs moved since 2025-01-04T00:00:00Z · 0 closed · 0 current (0 holders) · 1 expired · 1 without lease · 1 blocked · 1 waiting on you\n' +
      work
  );
  const saved = readFileSync(cursor, 'utf8');
  assert.notEqual(saved, '2025-01-01T00:00:00Z');
  // Claims must not need the owner link, gate permissions or closure history.
  writeFileSync(owner, '#!/bin/sh\nexit 1\n');
  writeFileSync(
    binary,
    `#!/bin/sh
echo "$*" >> calls
[ "$*" = "list --status=in_progress --limit=0 --json" ] || exit 1
echo '[{"id":"d","title":"Build","status":"in_progress","assignee":"worker","lease_expires_at":"2099-01-01T00:00:00Z"}]'
`
  );
  assert.match(
    report('--claims'),
    /1 current .*1 holder.*0 expired[\s\S]*d Build · worker/
  );
  assert.equal(
    readFileSync(join(cwd, 'calls'), 'utf8'),
    'list --status=in_progress --limit=0 --json\n'
  );
  assert.equal(readFileSync(cursor, 'utf8'), saved);
  writeFileSync(owner, '#!/bin/sh\necho https://hub.example/owner\n');
  writeFileSync(binary, '#!/bin/sh\nexit 1\n');
  assert.equal(report(), 'hub unreachable\n');
  assert.equal(readFileSync(cursor, 'utf8'), saved);
  // A hub that answers late is slow, not unreachable, and never reads every
  // open bead: the unfiltered list took 2.5s against the hub this shipped to.
  writeFileSync(binary, '#!/bin/sh\nsleep 5\n');
  assert.equal(report('--one-line'), 'hub did not answer within 3.5s\n');
  assert.equal(readFileSync(cursor, 'utf8'), saved);
});

test('moved names shipped work by project and keeps cleared alerts apart', () => {
  const result = spawnSync(
    'python3',
    [
      '-c',
      `
import runpy, sys
from datetime import datetime, timezone, timedelta
client = runpy.run_path(sys.argv[1])
report, areas = client["movement"], client["area_labels"]
now = datetime(2026, 12, 23, tzinfo=timezone.utc)
def task(id, priority, labels, reason, **extra):
    return dict(id=id, title="Task " + id, status="closed", closed_at=now.isoformat(),
                priority=priority, labels=labels, close_reason=reason, **extra)
rows = [
    task("t1", 2, ["ops", "repo:tool"], "Merged org/tool#1"),
    task("t2", 2, ["coach", "ci", "repo:site"], "Linked PRs merged: 2 (org/site)",
         metadata={"claimed_via": {"caller": "dispatch"}}),
    task("t3", 1, ["coach", "repo:site"], "Fixed in PR 3"),
    task("t4", 3, ["coach", "repo:site"], "https://github.com/org/site/pull/4 merged"),
    task("t5", 2, ["ci", "repo:site"], "ops-sync: merged. https://github.com/org/site/pull/5",
         external_ref="github:org/site:pr:5"),
    task("t7", 2, ["repo:site"], "Deployed #7"),
    task("t6", 2, ["ci", "repo:site"], "PR site#6 closed unmerged."),
]
def show(rows, conventions):
    print(report(rows, [], "https://hub.example/owner", now - timedelta(days=1), now, False, areas(conventions)))
show(rows, "# Labels\\n- One area: \`coach\`, \`ops\`.\\n")
# No PRs, projects or areas: the work is still named.
show([task("e1", 2, [], "Bought"), task("e2", 3, ["shopping"], "")], "No conventions")
`,
      script
    ],
    { encoding: 'utf8' }
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    `Dibs moved since 2026-12-22T00:00:00Z · 7 closed (5 shipped) · 0 current (0 holders) · 0 expired · 0 blocked · 0 waiting on you
Shipped
  site coach (3)
    t3 Task t3
    t2 Task t2 (dispatch)
    + 1 smaller
  tool ops (1)
    t1 Task t1
  site (1)
    t7 Task t7
Also closed: 1 alert cleared · 1 closed without citing a landed PR
Waiting on you: 0 · https://hub.example/owner
Dibs moved since 2026-12-22T00:00:00Z · 2 closed · 0 current (0 holders) · 0 expired · 0 blocked · 0 waiting on you
Done
  other (2)
    e1 Task e1
    + 1 smaller
Waiting on you: 0 · https://hub.example/owner
`
  );
});

test('claim snapshot counts each task once at the lease boundary and separates progress from renewal', () => {
  const result = spawnSync(
    'python3',
    [
      '-c',
      `
import runpy, sys
from datetime import datetime, timezone, timedelta
report = runpy.run_path(sys.argv[1])["movement"]
now = datetime(2026, 12, 22, 19, 55, tzinfo=timezone.utc)
def task(i):
    return dict(id=str(i), status="in_progress", title="Task", assignee=str(i%9),
                updated_at=(now-timedelta(hours=1)).isoformat(),
                heartbeat_at=(now-timedelta(seconds=10)).isoformat(),
                lease_expires_at=(now+timedelta(seconds=1 if i<13 else 0)).isoformat())
rows = [task(i) for i in range(16)]
def view():
    return report(rows, [], None, now, now, False)
assert "13 current (9 holders) · 3 expired" in view()
assert "updated 1h, started unknown, lease renewed 10s" in view()
rows.extend([dict(task(0), status="open", updated_at=now.isoformat()),
             dict(task(1), assignee="replacement", updated_at=now.isoformat()),
             dict(task(16), lease_expires_at=None)])
rows.reverse()
assert "12 current (10 holders) · 3 expired · 1 without lease" in view()
assert "replacement" in view()
assert rows[-1]["status"] == "in_progress"
`,
      script
    ],
    { encoding: 'utf8' }
  );
  assert.equal(result.status, 0, result.stderr);
});

test('recent closed reads bound the native walk and widen only on short pages', () => {
  const args = ['list', '--status', 'closed', '--sort=closed', '--json'];
  const hit = run([...args, '--limit', '1']);
  assert.equal(hit.calls.length, 1);
  assert.ok(hit.calls[0].includes('--closed-after'));
  assert.equal(JSON.parse(hit.stdout)[0].id, 'test-2');
  const short = run([...args, '--limit', '2']);
  assert.equal(short.calls.length, 2);
  assert.deepEqual(short.calls[1], [...args, '--limit', '2']);
  const denied = run([...args, '-n', '1'], 'denied');
  assert.equal(denied.status, 7);
  assert.equal(denied.calls.length, 1);
  for (const extra of [
    ['--reverse'],
    ['--closed-after', 'yesterday'],
    ['--limit=0'],
    ['--offset=1']
  ]) {
    const original = [...args, '--limit=1', ...extra];
    assert.deepEqual(run(original).calls, [original]);
  }
});

test('closed text keeps native layout and uses the probe for annotations', () => {
  const args = [
    'list',
    '--status',
    'closed',
    '--sort',
    'closed',
    '--limit',
    '2'
  ];
  const result = run(args, 'ages');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.calls.length, 2);
  assert.ok(result.calls[0].includes('--limit=3'));
  assert.ok(result.calls.every((call) => call.includes('--closed-after')));
  assert.match(result.stdout, /├── ◐ test-3 P2 Lease +\[updated/);
});
