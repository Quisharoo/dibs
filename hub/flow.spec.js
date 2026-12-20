import assert from 'node:assert/strict';
import { test } from 'node:test';
import { flowStats, hours } from './flow.js';

const at = (/** @type {number} */ h) =>
  new Date(Date.UTC(2026, 11, 20) + h * 3600000).toISOString();

test('measures wait, work and total per label, for any kind of work', () => {
  const closed = [
    {
      id: 'a',
      labels: ['app', 'repo:x'],
      created_at: at(0),
      started_at: at(1),
      closed_at: at(3)
    },
    {
      id: 'b',
      labels: ['app'],
      created_at: at(0),
      started_at: at(3),
      closed_at: at(4)
    },
    { id: 'c', labels: ['personal'], created_at: at(0), closed_at: at(10) },
    {
      id: 'g',
      issue_type: 'gate',
      labels: ['app'],
      created_at: at(0),
      closed_at: at(5)
    },
    {
      id: 'old',
      labels: ['app'],
      created_at: at(-100),
      started_at: at(-99),
      closed_at: at(-90)
    }
  ];
  const flows = flowStats(closed, Date.parse(at(-1)));
  assert.deepEqual(
    flows.map((f) => [f.group, f.done]),
    [
      ['all', 3],
      ['app', 2],
      ['personal', 1],
      ['gates', 1]
    ]
  );
  const app = flows.find((f) => f.group === 'app');
  assert.deepEqual(app?.wait, { count: 2, median: 1, p90: 3 });
  assert.deepEqual(app?.work, { count: 2, median: 1, p90: 2 });
  const personal = flows.find((f) => f.group === 'personal');
  assert.deepEqual(
    personal?.wait,
    { count: 0 },
    'never claimed: no wait to measure'
  );
  assert.equal(personal?.total.median, 10);
  assert.equal(flows.find((f) => f.group === 'gates')?.total.median, 5);
  assert.equal(
    flows.some((f) => f.group.startsWith('repo:')),
    false
  );
});

test('formats durations for a phone', () => {
  assert.deepEqual(
    [hours(undefined), hours(0.25), hours(1.5), hours(3), hours(72)],
    ['–', '15m', '1.5h', '3h', '3d']
  );
});
