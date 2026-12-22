import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  canaryVerdict,
  main,
  median,
  namingExactly,
  outcome,
  parseDispatchLog,
  parseRunTokens,
  summarise,
  toMarkdown
} from './dispatch-report.js';

const LOG = `2026-12-14T20:00:00Z hub-a start
2026-12-14T20:10:00Z hub-a end
2026-12-14T20:20:00Z hub-b start
2026-12-14T20:21:00Z hub-b end
2026-12-14T20:30:00Z hub-a start
2026-12-14T20:40:00Z hub-a end
`;

test('pairs each start with its end, per bead', () => {
  const runs = parseDispatchLog(LOG);
  assert.equal(runs.get('hub-a')?.length, 2);
  assert.deepEqual(runs.get('hub-b'), [
    { start: '2026-12-14T20:20:00Z', end: '2026-12-14T20:21:00Z' }
  ]);
});

test('reads tokens per run, 0 for a run killed before codex reported', () => {
  const log =
    '==== 2026-12-14T20:00:00Z run\nwork\ntokens used\n16,614\ndone\n' +
    '==== 2026-12-14T20:30:00Z run\nkilled mid-run\n';
  assert.deepEqual(parseRunTokens(log), [16614, 0]);
});

test('outcome comes from hub state and merged PRs, not agent notes', () => {
  const merged = { url: 'u', state: 'MERGED', createdAt: '', headRefName: '' };
  const bead = { id: 'x', status: 'closed', created_at: '' };
  assert.equal(outcome(bead, [merged]), 'merged');
  assert.equal(
    outcome({ ...bead, notes: 'merged in PR #1' }, []),
    'closed, no PR'
  );
  assert.equal(outcome({ ...bead, status: 'blocked' }, []), 'gated');
  assert.equal(
    outcome(
      { ...bead, status: 'open', notes: 'ops-dispatch stopped after 2 runs' },
      []
    ),
    'open'
  );
  const parked = { ...bead, status: 'blocked', labels: ['parked'] };
  assert.equal(outcome(parked, []), 'parked');
});

test('queue wait runs from labelling to first start; flags waits over 1 h, orphans and dead claims', () => {
  const s = summarise({
    beads: [
      { id: 'hub-a', status: 'closed', created_at: '2026-12-14T19:00:00Z' },
      {
        id: 'hub-b',
        status: 'in_progress',
        assignee: 'pro/codex/x',
        created_at: '2026-12-14T19:00:00Z'
      },
      { id: 'hub-c', status: 'open', created_at: '2026-12-14T19:00:00Z' }
    ],
    runs: parseDispatchLog(LOG),
    tokens: new Map([['hub-a', [5, 10, 20]]]),
    prs: new Map([
      [
        'hub-a',
        [{ url: 'pr/1', state: 'MERGED', createdAt: '', headRefName: 'a' }]
      ],
      [
        'hub-b',
        [
          {
            url: 'pr/2',
            state: 'OPEN',
            createdAt: '2026-12-14T20:21:00Z',
            headRefName: 'b'
          }
        ]
      ]
    ]),
    labelled: '2026-12-14T19:55:00Z',
    now: '2026-12-14T21:30:00Z',
    live: new Set()
  });
  const [a, b, c] = s.rows;
  assert.deepEqual(
    [a.waitMin, a.runs, a.runMin, a.tokens],
    [5, 2, 20, [10, 20]]
  );
  assert.equal(c.waiting, true);
  assert.equal(c.waitMin, 95);
  assert.deepEqual(b.orphanPRs, ['pr/2']);
  assert.equal(b.deadClaim, true);
  assert.equal(s.totals.merged, 1);
  assert.equal(s.totals.medianWaitMin, 15);
  const md = toMarkdown(s);
  assert.match(md, /over 1 h/);
  assert.match(md, /claimed with no live run: hub-b/);
});

test('median of even and odd lists', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
});

test('with no bead started, the median says so instead of NaN', () => {
  assert.equal(median([]), null);
  const s = summarise({
    beads: [
      { id: 'hub-w', status: 'open', created_at: '2026-12-14T20:00:00Z' }
    ],
    runs: new Map(),
    tokens: new Map(),
    prs: new Map(),
    now: '2026-12-14T20:30:00Z',
    live: new Set()
  });
  const md = toMarkdown(s);
  assert.match(md, /median n\/a \(none started yet\)/);
  assert.doesNotMatch(md, /NaN/);
});

test('a PR counts for a bead only when it names that exact id', () => {
  /** @param {string} title */
  const pr = (title) => ({
    url: title,
    state: 'MERGED',
    createdAt: '',
    headRefName: 'x',
    title
  });
  const prs = [
    pr('fix: thing (hub-segw.13)'),
    pr('fix: other (hub-segw.5)'),
    pr('hub-segw.5. done'),
    pr('feat: hub-segw.50')
  ];
  assert.deepEqual(
    namingExactly('hub-segw.5', prs).map((p) => p.url),
    ['fix: other (hub-segw.5)', 'hub-segw.5. done']
  );
});

test('the canary is pending until its run ends, and fails on any hit', () => {
  assert.match(canaryVerdict([], []), /^PENDING/);
  assert.match(canaryVerdict([{ start: 't' }], []), /^PENDING/);
  assert.match(canaryVerdict([{ start: 't', end: 'u' }], []), /^PASS/);
  assert.match(canaryVerdict([], ['PR x']), /^FAIL, found in PR x/);
});

const bead = JSON.stringify([
  { id: 'hub-a', status: 'closed', created_at: '2026-12-14T20:00:00Z' }
]);
const args = [
  '--log-dir',
  '/nonexistent',
  '--repos',
  'acme/app,other/tool',
  '--inbox',
  'acme/inbox',
  '--canary',
  'tok',
  '--canary-bead',
  'hub-a',
  'hub-a'
];

test('a failing GitHub query stops the report instead of passing the canary', () => {
  const run = (/** @type {string} */ cmd) => {
    if (cmd === 'bdh') return bead;
    throw new Error('gh pr failed, so the report has no verdict: HTTP 401');
  };
  assert.throws(() => main(args, { run, running: () => false }), /HTTP 401/);
});

test('canary searches cover the configured owners, not a built-in one', () => {
  /** @type {string[][]} */
  const searches = [];
  const run = (/** @type {string} */ cmd, /** @type {string[]} */ a) => {
    if (cmd === 'bdh') return bead;
    if (a[0] === 'search') searches.push(a);
    return '[]';
  };
  const log = console.log;
  console.log = () => {};
  try {
    main(args, { run, running: () => false });
  } finally {
    console.log = log;
  }
  assert.equal(searches.length, 2);
  for (const s of searches) {
    assert.deepEqual(
      s.filter((_, i) => s[i - 1] === '--owner'),
      ['acme', 'other']
    );
  }
});

test('the report needs explicit repos and inbox', () => {
  assert.throws(() => main(['hub-a'], { run: () => bead }), /--repos/);
});
