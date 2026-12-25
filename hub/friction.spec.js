import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ToolError,
  createBatch,
  invokeTool,
  registerTools,
  toolIndex,
  toolSchemas
} from './tools.js';

// A synthetic copy of the session that prompted this (hub-04v3k): find a
// renamed project's tasks by repository, search "plan", read one busy task.
const OLD = 'repo:old-app';
const NEW = 'repo:app';
const POLICY = {
  require_acceptance: false,
  retired_labels: { [OLD]: NEW, stale: 'fresh' },
  project_repos: {
    [NEW]: ['Acme/app', 'acme/old-app'],
    'repo:one': ['acme/shared'],
    'repo:two': ['acme/shared']
  }
};
const NOW = Date.now();

/**
 * @param {number} n
 * @param {object} [extra]
 * @returns {Record<string, any>}
 */
const row = (n, extra) => ({
  id: 'hub-t' + String(n).padStart(3, '0'),
  title: 'Explanation ' + n,
  status: 'open',
  priority: 2,
  issue_type: 'task',
  labels: [NEW],
  owner: 'pro/agent/0123456789ab',
  created_by: 'pro/agent/0123456789ab',
  // Pairs share a second, as in core, so the ID has to break ties.
  created_at: new Date(1.7e12 + Math.floor(n / 2) * 1000).toISOString(),
  updated_at: new Date(1.7e12).toISOString(),
  metadata: { created_via: { session: 's'.repeat(36), machine: 'pro' } },
  dependencies: Array.from({ length: 4 }, (_, i) => ({
    issue_id: 'hub-t' + n,
    depends_on_id: 'hub-d' + i,
    type: 'blocks',
    created_by: 'pro/agent/0123456789ab',
    metadata: '{}'
  })),
  dependency_count: 4,
  dependent_count: 0,
  comment_count: 0,
  ...extra
});

/**
 * Core as far as these reads need it: label and title filters before paging,
 * newest first, with its own cursor.
 *
 * @param {Record<string, any>[]} rows
 * @param {object} [policy]
 */
function core(rows, policy = POLICY) {
  /** @type {import('./tools.js').CoreRequest[]} */
  const requests = [];
  const gateway = Object.assign(
    async (
      /** @type {string} */ _name,
      /** @type {string} */ _actor,
      /** @type {import('./tools.js').CoreRequest} */ request
    ) => {
      requests.push(request);
      if (request.method !== 'GET')
        return { id: 'hub-new', ...(request.body ?? {}) };
      const id = request.path.match(/^\/issues\/(.+)$/)?.[1];
      if (id) {
        const found = rows.find((r) => r.id === id);
        if (!found) throw new ToolError('Beads returned HTTP 404', 404);
        return found;
      }
      const p = /** @type {any} */ (request.params);
      const matches = rows
        .filter(
          (r) =>
            (!p.label ||
              p.label.every((/** @type {string} */ l) =>
                r.labels.includes(l)
              )) &&
            (!p.label_any ||
              p.label_any.some((/** @type {string} */ l) =>
                r.labels.includes(l)
              )) &&
            (!p.q ||
              (r.id + ' ' + r.title).toLowerCase().includes(p.q.toLowerCase()))
        )
        .sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
      const start = Number(p.cursor ?? 0);
      const end = start + p.limit;
      return {
        items: matches.slice(start, end),
        has_more: end < matches.length,
        ...(end < matches.length ? { next_cursor: String(end) } : {})
      };
    },
    { createPolicy: async () => /** @type {any} */ (policy) }
  );
  return { gateway, requests };
}
/** @param {any} page
 * @returns {string[]} */
const ids = (page) => page.items.map((/** @type {any} */ item) => item.id);
/** @param {unknown} value */
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
/** @param {RegExp} pattern */
const refused = (pattern) => (/** @type {unknown} */ error) =>
  error instanceof ToolError &&
  error.status === 400 &&
  pattern.test(error.message);

test('one project name finds tasks under its current and former labels', async () => {
  const rows = [
    row(1),
    row(2, { labels: [OLD, 'ops'] }),
    row(3, { labels: ['repo:one', 'ops'] })
  ];
  const { gateway, requests } = core(rows);
  /** @param {string} tool
   * @param {object} args */
  const read = async (tool, args) =>
    ids(await invokeTool(gateway, /** @type {any} */ (tool), 'a', args)).sort();
  for (const tool of ['list', 'ready'])
    for (const name of [
      'Acme/app',
      'repo:Acme/app',
      'ACME/Old-App',
      'repo:acme/old-app',
      NEW,
      OLD
    ])
      for (const key of ['label', 'label_any'])
        assert.deepEqual(
          await read(tool, { [key]: [name] }),
          ['hub-t001', 'hub-t002'],
          `${tool} ${key} ${name}`
        );
  // The call that failed: both names of one repository together.
  assert.deepEqual(
    await read('list', { label_any: ['repo:acme/old-app', 'repo:Acme/app'] }),
    ['hub-t001', 'hub-t002']
  );
  assert.deepEqual(await read('list', { label: ['acme/app', 'ops'] }), [
    'hub-t002'
  ]);
  // Labels that name no project, and unlinked project labels, stay as sent.
  requests.length = 0;
  await read('list', { label: ['stale', 'repo:other'] });
  assert.deepEqual(requests[0].params?.label, ['stale', 'repo:other']);
  assert.equal(requests[0].params?.label_any, undefined);
});

test('a filter that cannot cover a former label says so', async () => {
  const rows = [
    row(1, { labels: [NEW, 'ops'] }),
    row(2, { labels: [OLD, 'ops'] })
  ];
  for (const tool of /** @type {const} */ (['list', 'ready'])) {
    const page = /** @type {any} */ (
      await invokeTool(core(rows).gateway, tool, 'a', {
        label: [NEW],
        label_any: ['ops', 'ci']
      })
    );
    assert.deepEqual(ids(page), ['hub-t001']);
    assert.match(page.note, /repo:old-app are not included/);
  }
});

test('unknown and ambiguous repositories are refused with the labels to use', async () => {
  const { gateway, requests } = core([]);
  for (const tool of /** @type {const} */ (['list', 'ready', 'create'])) {
    /** @param {string} name */
    const call = (name) =>
      invokeTool(
        gateway,
        tool,
        'a',
        tool === 'create' ? { title: 'T', labels: [name] } : { label: [name] }
      );
    await assert.rejects(
      call('acme/shared'),
      refused(/several projects: repo:one, repo:two/)
    );
    // Another owner's repository of the same name is suggested, never assumed.
    await assert.rejects(call('other/app'), refused(/Did you mean repo:app\?/));
    await assert.rejects(
      call('acme/none'),
      refused(/Linked projects: repo:app, repo:one, repo:two/)
    );
  }
  assert.equal(requests.length, 0);
  await assert.rejects(
    invokeTool(gateway, 'list', 'a', { label: ['a/b/c'] }),
    /owner\/name/
  );
});

test('repository names stay inside their space', async () => {
  const other = core([row(1)], {
    project_repos: { 'repo:garden': ['me/garden'] }
  });
  await assert.rejects(
    invokeTool(other.gateway, 'list', 'a', { label: ['acme/app'] }),
    (error) =>
      error instanceof ToolError &&
      /repo:garden/.test(error.message) &&
      !/repo:app/.test(error.message)
  );
  // A space without the setting, or with an unreadable policy, keeps labels.
  const { gateway } = core([row(1)]);
  for (const createPolicy of [
    undefined,
    async () => {
      throw new ToolError('invalid policy', 503);
    }
  ]) {
    const plain = Object.assign(
      (/** @type {Parameters<typeof gateway>} */ ...args) => gateway(...args),
      createPolicy ? { createPolicy } : {}
    );
    assert.deepEqual(
      ids(await invokeTool(plain, 'list', 'a', { label: [NEW] })),
      ['hub-t001']
    );
    await assert.rejects(
      invokeTool(plain, 'list', 'a', { label: ['acme/app'] }),
      refused(/project_repos in the write policy/)
    );
  }
});

test('create files under the current label, and a batch keeps its retry identity', async () => {
  const { gateway, requests } = core([]);
  await invokeTool(gateway, 'create', 'a', {
    title: 'T',
    parent: 'hub-p',
    labels: ['acme/old-app', OLD, NEW, 'ops']
  });
  const body = /** @type {any} */ (requests[0].body);
  assert.deepEqual(body.labels, [NEW, 'ops']);
  assert.deepEqual(body.dependencies, [
    { target_id: 'hub-p', type: 'parent-child' }
  ]);
  const { create } = await toolSchemas(
    Object.assign(gateway, {
      createPolicy: async () => ({
        ...POLICY,
        projects: ['repo:*']
      })
    })
  );
  assert(create);
  assert(create.safeParse({ title: 'T', labels: ['acme/app'] }).success);

  /** @param {object} policy */
  const batch = async (policy) => {
    const target = core([], policy);
    const { ids } = await createBatch(target.gateway, 'a', 'a', 'hub', {
      idempotency_key: 'k',
      items: [{ key: 'one', title: 'T', labels: ['repo:app'] }]
    });
    const write = target.requests.find((r) => r.method === 'POST');
    assert(write);
    return { ids, create: /** @type {any} */ (write.body).items[0].create };
  };
  const before = await batch({});
  // Renaming the project between a write and its retry must not look like
  // different items under the same key.
  const after = await batch({ retired_labels: { 'repo:app': 'repo:next' } });
  assert.deepEqual(after.create.labels, ['repo:next']);
  assert.deepEqual(after.ids, before.ids);
  assert.deepEqual(after.create.metadata, before.create.metadata);
});

test('brief search ranks the best match first and pages without gaps or repeats', async () => {
  const rows = Array.from({ length: 230 }, (_, i) => row(i));
  rows[3].title = 'Plan';
  rows[9].title = 'Plan the launch';
  rows[20].title = 'Agree the PLAN, then ship';
  rows[40].title = 'Airplane mode';
  rows[60].id = 'hub-plan';
  const { gateway, requests } = core(rows);
  const all = { q: 'plan', brief: true, limit: 100 };
  const first = /** @type {any} */ (
    await invokeTool(gateway, 'list', 'a', all)
  );
  assert.deepEqual(
    first.items.slice(0, 3).map((/** @type {any} */ r) => r.title),
    ['Plan', 'Plan the launch', 'Agree the PLAN, then ship']
  );
  assert.equal(
    ids(await invokeTool(gateway, 'list', 'a', { ...all, q: 'HUB-plan' }))[0],
    'hub-plan'
  );
  assert(requests.every((r) => r.params?.brief === 'true'));

  /** @type {string[]} */
  const seen = [];
  /** @type {string | undefined} */
  let cursor;
  let page = 0;
  do {
    const result = /** @type {any} */ (
      await invokeTool(gateway, 'list', 'a', { ...all, limit: 17, cursor })
    );
    seen.push(...ids(result));
    assert.equal(result.has_more, !!result.next_cursor);
    cursor = result.next_cursor;
    // Work moves on between pages: one new match, and a row already shown goes.
    if (page++ === 2) {
      rows.push(row(900));
      rows.splice(
        rows.indexOf(rows.find((r) => r.id === seen[5]) ?? rows[0]),
        1
      );
    }
  } while (cursor);
  assert.equal(new Set(seen).size, seen.length);
  assert.deepEqual(
    seen.filter((id) => id !== 'hub-t900').length,
    230,
    'every match present throughout is listed once'
  );

  const { next_cursor } = first;
  for (const bad of [
    { ...all, q: 'other', cursor: next_cursor },
    { ...all, label: ['repo:one'], cursor: next_cursor },
    { ...all, cursor: 'ranked.garbage' }
  ])
    await assert.rejects(
      invokeTool(gateway, 'list', 'a', bad),
      refused(/belongs to another search/)
    );
});

test('a search too broad to rank keeps core order and its cursor', async () => {
  const rows = Array.from({ length: 640 }, (_, i) => row(i));
  const { gateway } = core(rows);
  const args = { q: 'explanation', brief: true, limit: 100 };
  const seen = [];
  /** @type {any} */
  let page = await invokeTool(gateway, 'list', 'a', args);
  assert.match(page.note, /Too many matches to rank/);
  for (;;) {
    seen.push(...ids(page));
    if (!page.next_cursor) break;
    page = await invokeTool(gateway, 'list', 'a', {
      ...args,
      cursor: page.next_cursor
    });
  }
  assert.equal(new Set(seen).size, 640);
  assert.equal(seen.length, 640);
});

test('brief rows keep state and counts and drop the payload', async () => {
  const lease = (/** @type {number} */ ms) => new Date(NOW + ms).toISOString();
  const held = { status: 'in_progress', assignee: 'pro/x' };
  const { gateway } = core([
    row(8, { ...held, lease_expires_at: lease(60000) }),
    row(6, { ...held, lease_expires_at: lease(-60000) }),
    row(4, held),
    row(2, { parent: 'hub-p', due_at: lease(0) })
  ]);
  for (const tool of /** @type {const} */ (['list', 'ready'])) {
    const { items } = /** @type {any} */ (
      await invokeTool(gateway, tool, 'a', { brief: true })
    );
    assert.deepEqual(
      items.map((/** @type {any} */ i) => i.claim),
      ['active', 'expired', 'unleased', undefined]
    );
    assert.deepEqual(items[3], {
      id: 'hub-t002',
      title: 'Explanation 2',
      status: 'open',
      priority: 2,
      issue_type: 'task',
      labels: [NEW],
      parent: 'hub-p',
      due_at: lease(0),
      dependency_count: 4,
      dependent_count: 0,
      comment_count: 0
    });
  }
  const full = /** @type {any} */ (await invokeTool(gateway, 'list', 'a', {}));
  assert.equal(full.items[3].dependencies.length, 4);
  assert(full.items[3].metadata && full.items[3].updated_at);
});

/** A busy task: every text long, 14 comments, finished and open blockers. */
const busy = () =>
  row(1, {
    status: 'in_progress',
    assignee: 'pro/x',
    lease_expires_at: new Date(NOW + 60000).toISOString(),
    revision: '7',
    description: 'START ' + '🙂'.repeat(5000),
    acceptance_criteria: 'Short and whole',
    design: 'd'.repeat(9000),
    notes: 'n'.repeat(6000) + ' LATEST',
    dependencies: Array.from({ length: 25 }, (_, i) => ({
      id: 'hub-d' + i,
      title: 'Blocker ' + i,
      status: i === 24 ? 'open' : 'closed',
      description: 'x'.repeat(500),
      dependency_type: 'blocks'
    })),
    comment_count: 14,
    comments: Array.from({ length: 14 }, (_, i) => ({
      id: 'c' + i,
      issue_id: 'hub-t001',
      author: 'pro/x',
      created_at: new Date(1.7e12 + i * 1000).toISOString(),
      text: `comment ${i} ` + 'y'.repeat(i === 13 ? 9000 : 1500)
    })),
    future_field: 'new in core'
  });

test('compact show states what matters and names every cut', async () => {
  const issue = busy();
  const { gateway } = core([issue]);
  const show = async (/** @type {object} */ args) =>
    /** @type {any} */ (
      await invokeTool(gateway, 'show', 'a', { id: issue.id, ...args })
    );
  assert.deepEqual(await show({}), issue, 'the default stays the full task');
  assert.deepEqual(await show({ view: 'full' }), issue);

  const compact = await show({ view: 'compact' });
  assert.equal(compact.revision, '7');
  assert.equal(compact.claim, 'active');
  assert.equal(compact.lease_expires_at, issue.lease_expires_at);
  assert.equal(compact.comment_count, 14);
  assert.equal(compact.acceptance_criteria, 'Short and whole');
  assert(compact.description.startsWith('START '));
  assert.doesNotMatch(compact.description, /[\ud800-\udbff]$/u);
  assert(compact.notes.endsWith(' LATEST'));
  assert.deepEqual(compact.dependencies[0], {
    id: 'hub-d24',
    title: 'Blocker 24',
    status: 'open',
    dependency_type: 'blocks'
  });
  assert.deepEqual(
    compact.recent_comments.map((/** @type {any} */ c) => c.id),
    ['c13', 'c12', 'c11']
  );
  assert.deepEqual(Object.keys(compact.truncated).sort(), [
    'comments',
    'dependencies',
    'description',
    'design',
    'notes'
  ]);
  assert.equal(compact.truncated.notes.shown, 'end');
  assert.equal(compact.truncated.comments.total, 14);
  assert.match(compact.read_more, /section/);
  // Nothing core returns disappears without a trace, new fields included.
  for (const key of Object.keys(issue))
    assert(
      key === 'comments' ||
        key in compact ||
        compact.omitted_fields.includes(key),
      key
    );

  const small = row(2, { description: 'Short', revision: '1' });
  const whole = /** @type {any} */ (
    await invokeTool(core([small]).gateway, 'show', 'a', {
      id: small.id,
      view: 'compact'
    })
  );
  assert.equal(whole.description, 'Short');
  assert(!('truncated' in whole) && !('read_more' in whole));
});

test('sections page through the complete text and history', async () => {
  const issue = busy();
  const { gateway } = core([issue]);
  /** @param {string} section */
  async function pages(section) {
    const found = [];
    /** @type {string | undefined} */
    let cursor;
    do {
      const page = /** @type {any} */ (
        await invokeTool(gateway, 'show', 'a', {
          id: issue.id,
          section,
          cursor
        })
      );
      assert.equal(page.revision, '7');
      assert(bytes(page) < 35000);
      found.push(page);
      cursor = page.next_cursor;
      // A comment that arrives mid-read neither repeats nor hides another.
      if (section === 'comments' && found.length === 1)
        issue.comments.push({ ...issue.comments[0], id: 'late' });
    } while (cursor);
    return found;
  }
  for (const key of ['description', 'acceptance_criteria', 'design', 'notes'])
    assert.equal(
      (await pages(key)).map((page) => page.text).join(''),
      issue[key]
    );
  const comments = (await pages('comments')).flatMap((page) => page.comments);
  assert.deepEqual(
    comments.map((c) => c.id),
    Array.from({ length: 14 }, (_, i) => 'c' + (13 - i))
  );
  assert.equal(comments[0].text, issue.comments[13].text);

  const { next_cursor } = /** @type {any} */ (
    await invokeTool(gateway, 'show', 'a', { id: issue.id, section: 'design' })
  );
  issue.design = 'e' + issue.design;
  for (const [args, pattern] of /** @type {[object, RegExp][]} */ ([
    [{ section: 'design', cursor: next_cursor }, /design changed/],
    [{ section: 'comments', cursor: 'gone' }, /Start again without cursor/],
    [{ cursor: next_cursor }, /Pass section as well/]
  ]))
    await assert.rejects(
      invokeTool(gateway, 'show', 'a', { id: issue.id, ...args }),
      refused(pattern)
    );
  assert.deepEqual(
    /** @type {any} */ (
      await invokeTool(core([row(3)]).gateway, 'show', 'a', {
        id: 'hub-t003',
        section: 'notes'
      })
    ).text,
    ''
  );
});

test('the observed session takes two calls and under a fifth of the bytes', async () => {
  const rows = Array.from({ length: 120 }, (_, i) => row(i + 2));
  rows[0].title = 'Plan';
  rows.push(busy());
  const { gateway } = core(rows);
  // Before: a refused filter, an unranked unfiltered search, then a full show.
  const before =
    bytes(
      await gateway('list', 'a', {
        method: 'GET',
        path: '/issues',
        params: { q: 'plan', limit: 100, brief: 'true' }
      })
    ) + bytes(busy());
  const found = await invokeTool(gateway, 'list', 'a', {
    label_any: ['repo:acme/old-app', 'repo:Acme/app'],
    q: 'plan',
    brief: true
  });
  assert.equal(ids(found)[0], 'hub-t002');
  const task = await invokeTool(gateway, 'show', 'a', {
    id: 'hub-t001',
    view: 'compact'
  });
  const after = bytes(found) + bytes(task);
  assert(after < before / 5, `${before} bytes became ${after}`);
});

test('activity takes repository names and explains a refusal', async () => {
  const { gateway, requests } = core([row(1)]);
  /** @type {Map<string, (input: any) => Promise<any>>} */
  const handlers = new Map();
  await registerTools(
    /** @type {any} */ ({
      registerTool: (
        /** @type {string} */ name,
        /** @type {unknown} */ _,
        /** @type {any} */ handler
      ) => handlers.set(name, handler)
    }),
    gateway,
    'a',
    ['list', 'ready', 'show']
  );
  const activity = handlers.get('activity');
  assert(activity);
  const good = await activity({ label: ['acme/app'] });
  assert(!good.isError);
  assert(requests.length);
  assert(
    requests.every((r) => String(r.params?.label_any) === `${NEW},${OLD}`)
  );
  const bad = await activity({ label: ['acme/shared'] });
  assert(bad.isError);
  assert.match(bad.content[0].text, /several projects/);
});

test('tool descriptions lead with the concise reads', () => {
  const [list, show, ready] = toolIndex(['list', 'show', 'ready']);
  assert.match(list.description, /q with brief true/);
  for (const { description } of [list, ready])
    assert.match(description, /show and view "compact"/);
  assert.match(show.description, /Start with view "compact"/);
  assert.match(JSON.stringify(list.inputSchema), /owner\/name/);
});
