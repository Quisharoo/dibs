import assert from 'node:assert/strict';
import test from 'node:test';
import { importIssues } from './import-github.js';

const url = 'https://github.com/example/project/issues/1';
const issue = {
  html_url: url,
  title: '--help',
  body: 'First line\nSecond line',
  labels: [{ name: 'dispatch' }, { name: 'a, b' }]
};

test('imports open issues across pages into one space and skips closed imports on rerun', () => {
  /** @type {string[][]} */
  const creates = [];
  /** @type {Parameters<typeof importIssues>[1]} */
  const execute = (command, args) => {
    if (command === 'gh') {
      assert.deepEqual(args, [
        'api',
        '--paginate',
        '--slurp',
        'repos/example/project/issues?state=open&per_page=100'
      ]);
      return JSON.stringify([
        [{ ...issue, html_url: url + '3', pull_request: {} }, issue],
        [issue, { ...issue, html_url: url + '2', body: null, labels: [] }]
      ]);
    }
    assert.equal(command, 'dibs');
    assert.deepEqual(args.slice(0, 2), ['--space', 'garden']);
    if (args[2] === 'list') {
      assert.deepEqual(args.slice(3), ['--all', '--limit=0', '--json']);
      return JSON.stringify(
        creates.map((call) => ({
          status: 'closed',
          external_ref: call
            .find((arg) => arg.startsWith('--external-ref='))
            ?.split('=')[1]
        }))
      );
    }
    assert.equal(args[2], 'create');
    creates.push(args);
    return 'task-id';
  };
  const args = ['example/project', 'garden'];
  assert.equal(importIssues(args, execute), 2);
  assert.equal(importIssues(args, execute), 0);
  assert.equal(creates.length, 2);
  assert.ok(creates[0].includes('--description=' + issue.body + '\n\n' + url));
  assert.ok(creates[0].includes('github:dispatch,github:a%2C%20b'));
  assert.deepEqual(creates[0].slice(-2), ['--', '--help']);
  assert.ok(creates[1].includes('--description=' + url + '2'));
});

test('a failed destination read prevents writes to the default queue', () => {
  assert.throws(
    () =>
      importIssues(['example/project'], (command, args) => {
        if (command === 'gh') return JSON.stringify([[issue]]);
        assert.equal(args[0], 'list');
        throw new Error('read failed');
      }),
    /read failed/
  );
});
