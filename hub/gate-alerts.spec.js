import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gateAlerts } from './gate-alerts.js';

test('release symlink reports missing inbox config once before contacting core', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'gates-link-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await symlink(
    fileURLToPath(new URL('.', import.meta.url)),
    join(directory, 'current')
  );
  for (const configured of [false, true]) {
    if (configured) {
      const config = join(directory, '.config/beads-hub');
      await mkdir(config, { recursive: true });
      await writeFile(
        join(config, 'inbox-app.env'),
        'INBOX_APP_ID=42\nINBOX_REPO=owner/inbox\n'
      );
    }
    const run = spawnSync(
      process.execPath,
      [join(directory, 'current', 'gate-alerts.js')],
      { env: { HOME: directory }, encoding: 'utf8' }
    );
    assert.equal(run.status, 0);
    assert.equal(run.stderr.trim().split('\n').length, 1);
    assert.match(
      run.stderr,
      /No decision channel.*channels\.json.*github \(inbox-app\.env, inbox-app\.pem\), telegram \(telegram\.env\), matrix \(matrix\.env\)/
    );
  }
});

test('the missing-config line names a channel file that channels.json leaves out (hub-utj99)', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'gates-telegram-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'telegram.env'), 'TELEGRAM_BOT_TOKEN=x\n');
  /** @type {string[]} */
  const errors = [];
  const original = console.error;
  console.error = (/** @type {string} */ line) => errors.push(line);
  try {
    await gateAlerts({ directory, inboxFile: join(directory, 'inbox.json') });
  } finally {
    console.error = original;
  }
  assert.equal(errors.length, 1);
  assert.match(errors[0], /telegram\.env is present, so list "telegram"/);
  assert.doesNotMatch(errors[0], /matrix\.env is present/);
});

test('with the inbox set up, each external gate becomes one assigned issue and closing it answers the gate', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'gates-inbox-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'gateway-token'), 'token\n');
  await writeFile(
    join(directory, 'inbox-app.env'),
    'INBOX_APP_ID=42\nINBOX_REPO=owner/inbox\n'
  );
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  await writeFile(
    join(directory, 'inbox-app.pem'),
    privateKey.export({ type: 'pkcs1', format: 'pem' })
  );
  /** @type {{id:string,status:string,await_type:string,description?:string}[]} */
  let items = [];
  /** @type {{state:string, state_reason?:string, comments:{body:string,user:{login:string}}[], closed_by?:string}[]} */
  const issues = [];
  let assignees = ['owner'];
  /** @type {string[]} */
  const calls = [];
  /** @type {[string,string][]} */
  const resolved = [];
  const run = () =>
    gateAlerts({
      directory,
      inboxFile: join(directory, 'inbox.json'),
      resolve: async (id, reason, receipt) => {
        assert.match(
          receipt,
          /Closed 2026-12-17T08:55:54Z.*owner\/inbox\/issues\/\d/
        );
        resolved.push([id, reason]);
      },
      send: async (url, options) => {
        const u = String(url);
        const method = options?.method ?? 'GET';
        if (u.endsWith('?include_dependents=true'))
          return Response.json({
            dependents: [{ id: 'hub-x', dependency_type: 'blocks' }]
          });
        if (u.endsWith('/issues/hub-x'))
          return Response.json({
            id: 'hub-x',
            metadata: { inbox_follow_up: 'external' }
          });
        if (u.startsWith('http://127.0.0.1:18131/'))
          return Response.json({ has_more: false, items });
        assert.ok(u.startsWith('https://api.github.com/'));
        const path = u.slice('https://api.github.com'.length);
        calls.push(method + ' ' + path);
        if (path === '/repos/owner/inbox/installation') {
          assert.match(
            String(
              options?.headers &&
                /** @type {any} */ (options.headers).Authorization
            ),
            /^Bearer ey/
          );
          return Response.json({ id: 7 });
        }
        if (path === '/app/installations/7/access_tokens') {
          assert.deepEqual(JSON.parse(String(options?.body)), {
            repositories: ['inbox'],
            permissions: { issues: 'write' }
          });
          return Response.json({ token: 'ghs_test' });
        }
        const match = path.match(
          /^\/repos\/owner\/inbox\/issues(?:\/(\d+))?(\/comments)?/
        );
        assert.ok(match, path);
        if (method === 'POST') {
          const body = JSON.parse(String(options?.body));
          assert.deepEqual(body.assignees, assignees);
          if (!/^approval: deploy/.test(body.title))
            assert.match(body.body, /Close when done/);
          assert.match(body.body, /Beads gate: `hub-g\d`/);
          issues.push({ state: 'open', comments: [] });
          return Response.json({ number: issues.length });
        }
        const issue = issues[Number(match[1]) - 1];
        if (match[2]) return Response.json(issue.comments);
        if (method === 'PATCH') {
          const patch = JSON.parse(String(options?.body));
          issue.state = patch.state;
          if (patch.state === 'closed') issue.closed_by = 'inbox-app[bot]';
        }
        return Response.json({
          closed_by:
            issue.state === 'closed'
              ? { login: issue.closed_by ?? 'owner' }
              : null,
          state: issue.state,
          state_reason: issue.state_reason ?? null,
          closed_at: issue.state === 'closed' ? '2026-12-17T08:55:54Z' : null
        });
      }
    });
  const gate = {
    id: 'hub-g1',
    status: 'open',
    await_type: 'human',
    description:
      'Ad-hoc gate blocking hub-x\n\nReason: approval: deploy abc. Recommend: approve'
  };

  assert.equal(await run(), 0, 'nothing open, no GitHub calls');
  assert.deepEqual(calls, []);
  items = [gate];
  assert.equal(await run(), 1, 'opens one issue');
  assert.equal(await run(), 0, 'no second issue while it stays open');
  assert.equal(issues.length, 1);
  issues[0].state = 'closed';
  await run();
  assert.deepEqual(resolved, [
    [
      'hub-g1',
      'Accepted the recommendation (inbox issue closed without a comment). (answered by owner)'
    ]
  ]);

  // A comment answers differently; only the owner's comments are answers.
  items = [{ ...gate, id: 'hub-g2' }];
  assert.equal(await run(), 1);
  issues[1].comments.push(
    { body: 'Hold until Monday', user: { login: 'Owner' } },
    { body: 'automated note', user: { login: 'inbox-app[bot]' } },
    { body: 'Ship it now', user: { login: 'collaborator' } }
  );
  issues[1].state = 'closed';
  await run();
  assert.deepEqual(resolved.at(-1), [
    'hub-g2',
    'Owner answered: Hold until Monday (answered by Owner)'
  ]);

  // Answered in Beads instead: the issue closes itself.
  items = [{ ...gate, id: 'hub-g3' }];
  await run();
  items = [];
  await run();
  assert.equal(issues[2].state, 'closed');
  assert.equal(resolved.length, 2);
  items = [
    {
      ...gate,
      id: 'hub-g4',
      description: JSON.stringify({
        kind: 'task',
        what: 'Sign in.',
        when_where: 'Laptop, 2 minutes',
        steps: ['Open Settings.'],
        done_when: 'Name appears.'
      })
    }
  ];
  await run();
  issues[3].state = 'closed';
  issues[3].comments.push({ body: 'Finished', user: { login: 'owner' } });
  await run();
  assert.match(resolved[2][1], /Verify in the system.*Name appears.*Finished/);

  // Closed as not planned is a no, never the recommendation or a finished task.
  items = [{ ...gate, id: 'hub-g5' }];
  await run();
  Object.assign(issues[4], { state: 'closed', state_reason: 'not_planned' });
  await run();
  assert.match(
    resolved[resolved.length - 1][1],
    /^Declined the recommendation/
  );
  assert.doesNotMatch(resolved[resolved.length - 1][1], /Accepted/);
  items[0] = {
    ...gate,
    id: 'hub-g6',
    description: JSON.stringify({
      kind: 'task',
      what: 'Sign in.',
      when_where: 'Laptop, 2 minutes',
      steps: ['Open Settings.'],
      done_when: 'Name appears.'
    })
  };
  await run();
  Object.assign(issues[5], { state: 'closed', state_reason: 'not_planned' });
  await run();
  assert.match(resolved[resolved.length - 1][1], /not done/);
  assert.doesNotMatch(resolved[resolved.length - 1][1], /Verify in the system/);

  // Someone other than the owner closing the issue answers nothing: it reopens.
  items = [{ ...gate, id: 'hub-g7' }];
  await run();
  Object.assign(issues[6], { state: 'closed', closed_by: 'collaborator' });
  const before = resolved.length;
  await run();
  assert.equal(resolved.length, before, 'non-owner close does not resolve');
  assert.equal(issues[6].state, 'open', 'reopened for the owner');
  Object.assign(issues[6], { state: 'closed', closed_by: 'owner' });
  await run();
  assert.equal(resolved.at(-1)?.[0], 'hub-g7');

  // The explicit list replaces the repository owner, even on a private repo.
  assignees = ['first', 'second'];
  await writeFile(
    join(directory, 'inbox-app.env'),
    'INBOX_APP_ID=42\nINBOX_REPO=owner/inbox\nINBOX_APPROVERS=first, second\n'
  );
  items = [{ ...gate, id: 'hub-g8' }];
  await run();
  Object.assign(issues[7], { state: 'closed', closed_by: 'owner' });
  const beforeTeam = resolved.length;
  await run();
  assert.equal(resolved.length, beforeTeam, 'unlisted close does not resolve');
  assert.equal(issues[7].state, 'open', 'reopened for approvers');
  issues[7].comments.push(
    { body: 'Wait', user: { login: 'Second' } },
    { body: 'Ship', user: { login: 'owner' } }
  );
  Object.assign(issues[7], { state: 'closed', closed_by: 'SECOND' });
  await run();
  assert.deepEqual(resolved.at(-1), [
    'hub-g8',
    'Owner answered: Wait (answered by Second)'
  ]);

  items = [{ ...gate, id: 'hub-g9' }];
  await run();
  Object.assign(issues[8], { state: 'closed', closed_by: 'first' });
  await run();
  assert.equal(resolved.at(-1)?.[0], 'hub-g9');
});
