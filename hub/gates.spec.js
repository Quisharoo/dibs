import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { administration } from './admin.js';
import { withGateLock } from './gates.js';
import { EXAMPLES } from './human-gate.js';
import { resolveWithCore } from './inbox.js';

/** @param {Parameters<typeof administration>[4]} gates */
async function page(gates) {
  let body = '';
  const res = {
    locals: {},
    type() {
      return this;
    },
    send(/** @type {string} */ value) {
      body = value;
    }
  };
  await administration(
    '/nonexistent',
    {},
    () => [],
    () => false,
    gates
  ).handle(/** @type {any} */ ({ method: 'GET' }), /** @type {any} */ (res));
  return body;
}

test('the admin page shows what is waiting on the owner, escaped', async () => {
  const shown = await page(async () => [
    { id: 'hub-a', description: 'Reason: decision: <b>?' }
  ]);
  assert.match(shown, /Needs your answer.*hub-a.*decision: &lt;b&gt;\?/s);
  assert.match(await page(async () => []), /Nothing waiting/);
  // The owner reads evidence on a phone, so its links open.
  const linked = await page(async () => [
    {
      id: 'hub-b',
      description: JSON.stringify({
        ...EXAMPLES[0],
        details: ['Screens: https://x.test/a?b=1&c=2. <i>', 'javascript:x']
      })
    }
  ]);
  assert.match(
    linked,
    /Screens: <a href="https:\/\/x\.test\/a\?b=1&amp;c=2">[^<]+<\/a>\. &lt;i&gt;/
  );
  assert.doesNotMatch(linked, /href="javascript/);
  assert.match(
    await page(() => Promise.reject(new Error('down'))),
    /Could not read gates/
  );
});

test('owner page validates the live gate and applies each answer once', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'gate-page-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const decision = {
    ...EXAMPLES[0],
    options: [
      { label: 'Cancel', outcome: 'Access ends.', recommended: true },
      { label: 'Skip', outcome: 'Stop work.', close: 'wont_do' }
    ]
  };
  const gate = {
    id: 'hub-g1',
    description: JSON.stringify(decision)
  };
  let open = true;
  const gates = async () => (open ? [gate] : []);
  /** @type {any[]} */
  const writes = [];
  /** @type {typeof fetch} */
  const send = async (url, init) => {
    if (String(url).endsWith('?include_dependents=true'))
      return Response.json({
        id: gate.id,
        dependents: [{ id: 'hub-t1', dependency_type: 'blocks' }]
      });
    if (!init?.body) return Response.json({ id: 'hub-t1' });
    writes.push(JSON.parse(String(init.body)));
    if (String(url).endsWith('/hub-g1:close')) open = false;
    return Response.json({});
  };
  const admin = administration(
    directory,
    {},
    () => [],
    () => false,
    gates,
    undefined,
    undefined,
    undefined,
    undefined,
    (_, ...args) => resolveWithCore({ token: 'test', send }, ...args)
  );
  const shown = await page(gates);
  assert.match(
    shown,
    /Renew the subscription\?<\/p><details><summary>Why and steps/
  );
  assert.match(
    shown,
    /class="go block" name="pick" value="0">Cancel · Recommended/
  );
  /** @param {string} markup */
  const version = (markup) =>
    markup.match(/name="version" value="(\w+)"/)?.[1] ?? '';
  /** @param {string} pick */
  async function post(pick, comment = '', member = false, markup = shown) {
    const raw_body = new URLSearchParams({
      action: 'answer',
      id: gate.id,
      version: version(markup),
      pick,
      comment
    });
    let status = 0;
    const res = {
      locals: { raw_body },
      status(/** @type {number} */ code) {
        status = code;
        return this;
      },
      send() {},
      sendStatus(/** @type {number} */ code) {
        status = code;
      },
      redirect(/** @type {number} */ code) {
        status = code;
      }
    };
    await admin.handle(
      /** @type {any} */ ({ method: 'POST' }),
      /** @type {any} */ (res),
      undefined,
      undefined,
      'alice',
      member
    );
    return status;
  }
  assert.equal(await post('0', '', true), 403);
  assert.equal(await post('5'), 409);
  assert.equal(await post('comment', '   '), 409);
  await withGateLock(directory, async () => {
    assert.equal(await post('0'), 409);
    return true;
  });
  assert.equal(writes.length, 0);
  assert.equal(await post('0'), 303);
  assert.equal(await post('0'), 409);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[0].patch.add_labels, ['dispatch']);
  assert.match(
    writes[0].patch.append_notes,
    /Accepted the recommendation: Cancel.*answered by alice/
  );
  open = true;
  assert.equal(await post('1'), 303);
  assert.equal(writes[2].force, true);
  assert.match(writes[2].reason, /Won't do/);
  open = true;
  assert.equal(await post('comment', 'Wait'), 303);
  assert.match(writes[4].patch.append_notes, /Owner answered: Wait/);
  open = true;
  gate.description = JSON.stringify(EXAMPLES[1]);
  assert.equal(await post('0'), 409);
  const task = await page(gates);
  assert.match(task, /Sign in to the app\.<\/p><details>.*Mark done/);
  assert.equal(await post('accept', '', false, task), 303);
  assert.match(
    writes[6].patch.append_notes,
    /Owner reports done.*Verify in the system/
  );
});
