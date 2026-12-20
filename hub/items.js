import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { spaceIdentity } from './automation.js';
import { bearerToken } from './http.js';
import { serveMcp } from './mcp.js';
import { ToolError } from './tools.js';

/** @import {Gateway, CoreRequest} from './tools.js' */

const id = z.string().regex(/^[a-z][a-z0-9]{1,19}-[a-z0-9]+$/);
const title = z.string().trim().min(1).max(255);
const status = z.enum(['open', 'closed']);
const timestamp = z.iso.datetime({ offset: true });
const schedule = {
  due_at: timestamp
    .optional()
    .describe('Deadline with UTC offset. Does not send a reminder.'),
  remind_at: timestamp
    .optional()
    .describe(
      'Schedule a Dibs inbox reminder with UTC offset. Check list_items with inbox=true for delivery. The hub may also alert its configured decision chat.'
    )
};
const item = z.object({
  id,
  title,
  status,
  ...schedule,
  reminded_at: timestamp.optional(),
  close_reason: z.string().optional(),
  quantity: z.number().int().positive().optional(),
  description: z.string().optional(),
  labels: z.array(z.string()).optional()
});
const stored = item
  .extend({
    revision: z.string().optional(),
    metadata: z
      .object({
        quantity: item.shape.quantity,
        dibs_remind_at: timestamp.optional(),
        dibs_reminded_at: timestamp.optional()
      })
      .optional()
  })
  .transform(({ metadata, ...row }) => ({
    ...row,
    remind_at: metadata?.dibs_remind_at,
    reminded_at: metadata?.dibs_reminded_at,
    quantity: metadata?.quantity
  }));
const added = item.extend({ merged: z.boolean().optional() });
const changes = z
  .strictObject({
    id: id.optional(),
    title: title.optional(),
    new_title: title.optional(),
    due_at: schedule.due_at.nullable(),
    remind_at: schedule.remind_at.nullable(),
    reason: z.enum(['completed', 'removed']).optional(),
    reopen: z.literal(true).optional()
  })
  .refine(
    (a) =>
      !!a.id !== !!a.title &&
      (a.reason ||
        a.reopen ||
        a.new_title ||
        a.due_at !== undefined ||
        a.remind_at !== undefined) &&
      !(a.reason && a.reopen)
  );
const cursor = z.string().max(4096).optional();
const page = z.object({ items: z.array(item), next_cursor: cursor });
const keyConflict = 'Idempotency key already used for different input.';
const idempotency_key = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .optional()
  .describe(
    'Use a fresh key per request. Reuse it only for identical retries.'
  );
const tools = /** @type {const} */ ({
  add_items: [
    'Add one to-do or shopping item with title, or several with items (one title per entry). Set shopping=true for groceries. Repeating an open grocery increases its quantity.',
    z
      .strictObject({
        title: title.optional(),
        items: z.array(title).min(1).max(40).optional(),
        shopping: z.boolean().default(false),
        ...schedule,
        idempotency_key
      })
      .refine(
        (a) => !a.shopping || !(a.due_at || a.remind_at),
        'Schedule to-dos separately from shopping.'
      )
      .refine((a) => !!a.title !== !!a.items, 'Supply either title or items.'),
    z.object({ items: z.array(added), candidates: z.array(item).optional() })
  ],
  list_items: [
    'List items. inbox=true returns delivered reminders on open items. due_before and due_after filter deadlines. Defaults to open unless looking up ids. Search matches part of a title or description.',
    z
      .strictObject({
        cursor,
        ids: z.array(id).min(1).max(40).optional(),
        kind: z.enum(['todo', 'shopping', 'meal']).optional(),
        status: status.optional(),
        inbox: z.boolean().optional(),
        due_before: timestamp.optional(),
        due_after: timestamp.optional(),
        search: title.optional()
      })
      .refine((a) => !a.cursor || !a.ids),
    page
  ],
  update_items: [
    'Change one or more items together. Use exact id or exact title (case insensitive, open first). Set reason completed for bought/done or removed for cancelled. Set due_at or remind_at to null to clear it. Use reopen to undo and new_title to rename, together if needed. If ambiguous ask which candidate and retry the whole batch by ID.',
    z.strictObject({ items: z.array(changes).min(1).max(40) }),
    z.object({ items: z.array(item), candidates: z.array(item).optional() })
  ],
  plan_meal: [
    'Plan one meal with a date and optional ingredients.',
    z.strictObject({
      date: z.iso.date(),
      title,
      ingredients: z
        .array(title.regex(/^[^\r\n]+$/))
        .max(40)
        .default([]),
      idempotency_key
    }),
    item
  ],
  shopping_list: [
    'Show items to buy and ingredients for planned meals. Combine quantities when useful.',
    z.strictObject({ cursor }),
    z.object({
      items: z.array(
        z.object({
          title,
          quantity: item.shape.quantity,
          id: id.optional(),
          meal_id: id.optional()
        })
      ),
      next_cursor: cursor
    })
  ]
});

/** @typedef {keyof typeof tools} Name */
/** @typedef {(request:CoreRequest)=>Promise<unknown>} Call */
export const itemTools = /** @type {Name[]} */ (Object.keys(tools));
/** @param {string[]} tools */
export function usesItems(tools) {
  return itemTools.some((tool) => tools.includes(tool));
}

/** Item tools that change nothing. */
export const itemReadTools = ['list_items', 'shopping_list'];

/** @param {unknown} value */
function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** @typedef {z.output<typeof item>} Item */
/** @param {string[]} grants */
function permitted(grants) {
  return itemTools.filter(
    (name) =>
      grants.includes(name) ||
      (name === 'add_items' && grants.includes('add')) ||
      (name === 'list_items' && grants.includes('list')) ||
      (name === 'update_items' &&
        ['done', 'edit', 'reopen'].some((t) => grants.includes(t)))
  );
}

/**
 * @param {Call} call
 * @param {string} id
 */
async function lookup(call, id) {
  const row = stored.parse(
    await call({ method: 'GET', path: '/issues/' + id })
  );
  if (row.id !== id || !row.revision) throw new ToolError('Invalid item', 502);
  return row;
}

/**
 * @param {Call} call
 * @param {string} [cursor]
 * @param {string} [status]
 * @param {{due_before?:string,due_after?:string,inbox?:boolean}} [filters]
 */
async function readPage(call, cursor, status = 'open', filters = {}) {
  return page.extend({ items: z.array(stored) }).parse(
    await call({
      method: 'GET',
      path: '/issues',
      params: {
        status,
        limit: 100,
        cursor,
        due_before: filters.due_before,
        due_after: filters.due_after,
        has_metadata_key: filters.inbox ? 'dibs_reminded_at' : undefined
      }
    })
  );
}

/**
 * @param {Call} call
 * @param {boolean} [includeClosed]
 */
function resolver(call, includeClosed = true) {
  const pages = new Map();
  /**
   * @param {string} title
   * @param {boolean} [shopping]
   */
  return async (title, shopping = false) => {
    for (const state of shopping || !includeClosed
      ? ['open']
      : ['open', 'closed']) {
      if (!pages.has(state)) {
        const rows = [];
        const seen = new Set();
        let cursor;
        do {
          const result = await readPage(call, cursor, state);
          rows.push(...result.items);
          cursor = result.next_cursor;
          if (seen.has(cursor)) throw new ToolError('Repeated cursor', 502);
          seen.add(cursor);
        } while (cursor);
        pages.set(state, rows);
      }
      /** @type {Item[]} */
      const rows = pages.get(state);
      const matches = rows.filter(
        (i) =>
          i.title.toLowerCase() === title.toLowerCase() &&
          (!shopping || i.labels?.includes('shopping'))
      );
      if (matches.length) return matches;
    }
    return [];
  };
}

/**
 * @param {Call} call
 * @param {string} actor
 * @param {object[]} items
 * @param {string[]} ids
 */
async function apply(call, actor, items, ids) {
  const result = z
    .object({
      items: z
        .array(z.object({ issue_id: id, changed: z.boolean() }))
        .length(ids.length)
    })
    .parse(
      await call({
        method: 'POST',
        path: '/issues:batchApply',
        body: { actor, items }
      })
    );
  if (
    result.items.some(
      (r, i) => r.issue_id !== ids[i] || (!r.changed && 'create' in items[i])
    )
  )
    throw new ToolError('Invalid receipt', 502);
}

/**
 * @param {Call} call
 * @param {string} actor
 * @param {z.output<typeof tools.update_items[1]>} args
 * @param {string[]} grants
 */
async function update(call, actor, args, grants) {
  if (
    !grants.includes('update_items') &&
    args.items.some(
      (a) =>
        a.due_at !== undefined ||
        a.remind_at !== undefined ||
        (a.reason && !grants.includes('done')) ||
        (a.new_title && !grants.includes('edit')) ||
        (a.reopen && !grants.includes('reopen')) ||
        (a.title &&
          !grants.includes('done') &&
          !permitted(grants).includes('list_items'))
    )
  )
    throw new ToolError('Permission required', 403);
  const resolve = resolver(
    call,
    grants.includes('update_items') || permitted(grants).includes('list_items')
  );
  const writes = [],
    ids = /** @type {string[]} */ ([]),
    items = [];
  for (const a of args.items) {
    const matches = a.title ? await resolve(a.title) : [];
    if (matches.length > 1)
      return { items: [], candidates: matches.map((i) => item.parse(i)) };
    const targetId = a.id ?? matches[0]?.id;
    if (!targetId) throw new ToolError('Missing item', 404);
    if (ids.includes(targetId)) throw new ToolError('Duplicate target', 400);
    const current = await lookup(call, targetId);
    if (
      a.title &&
      (current.status !== matches[0].status ||
        current.title.toLowerCase() !== a.title.toLowerCase())
    )
      throw new ToolError('Changed', 409);
    const target = { id: targetId };
    const expected_version = current.revision;
    if (a.remind_at && (a.reason || (current.status === 'closed' && !a.reopen)))
      throw new ToolError('Open item required', 400);
    const reminder =
      a.reason && (current.remind_at || current.reminded_at)
        ? null
        : a.remind_at;
    const change =
      a.new_title ||
      a.reopen ||
      a.due_at !== undefined ||
      reminder !== undefined;
    if (change) {
      writes.push({
        kind: 'update',
        update: {
          target,
          expected_version,
          patch: {
            ...(a.due_at === undefined ? {} : { due_at: a.due_at }),
            ...(reminder === undefined
              ? {}
              : {
                  metadata: reminder
                    ? {
                        set: { dibs_remind_at: reminder },
                        unset: ['dibs_reminded_at']
                      }
                    : { unset: ['dibs_remind_at', 'dibs_reminded_at'] }
                }),
            title: a.new_title,
            status: a.reopen ? 'open' : undefined
          }
        }
      });
      ids.push(targetId);
    }
    if (a.reason) {
      writes.push({
        kind: 'close',
        close: {
          target,
          expected_version: change ? undefined : expected_version,
          reason: a.reason
        }
      });
      ids.push(targetId);
    }
    items.push(
      item.parse({
        ...current,
        title: a.new_title ?? current.title,
        due_at:
          a.due_at === undefined ? current.due_at : (a.due_at ?? undefined),
        remind_at:
          reminder === undefined ? current.remind_at : (reminder ?? undefined),
        reminded_at: reminder === undefined ? current.reminded_at : undefined,
        status: a.reopen ? 'open' : a.reason ? 'closed' : current.status,
        close_reason: a.reopen
          ? undefined
          : current.status === 'closed'
            ? current.close_reason
            : a.reason
      })
    );
  }
  await apply(call, actor, writes, ids);
  return { items };
}

// Automation and the optional public gateway share a state directory. Use
// SQLite only for its OS lock. No rows, stale lock cleanup or blocking waits.
/**
 * @template T
 * @param {string|undefined} path
 * @param {()=>Promise<T>} run
 */
async function serialized(path, run) {
  if (!path) return run();
  const lock = new DatabaseSync(path);
  try {
    const deadline = Date.now() + 15000;
    for (;;) {
      try {
        lock.exec('BEGIN IMMEDIATE');
        break;
      } catch (error) {
        // SQLITE_BUSY. Yield so another request here can finish its core call.
        if (
          !(
            error instanceof Error &&
            'errcode' in error &&
            error.errcode === 5
          ) ||
          Date.now() >= deadline
        )
          throw error;
        await delay(25);
      }
    }
    return await run();
  } finally {
    lock.close();
  }
}

/**
 * @param {Call} call
 * @param {string} actor
 * @param {z.output<typeof tools.add_items[1]> | z.output<typeof tools.plan_meal[1]>} args
 */
async function create(call, actor, args, prefix = 'home') {
  const meal = 'date' in args;
  const shopping = !meal && args.shopping;
  const titles = meal
    ? [args.title]
    : (args.items ?? [title.parse(args.title)]);
  const rows = titles.map((title) => ({
    title,
    issue_type: 'task',
    due_at: meal ? undefined : args.due_at,
    priority: 2,
    labels: [meal ? 'meal' : shopping ? 'shopping' : 'todo'],
    description: meal ? [args.date, ...args.ingredients].join('\n') : ''
  }));
  const key = args.idempotency_key;
  const request_hash = digest(
    !meal && args.remind_at ? [rows, args.remind_at] : rows
  );
  const tag = 'receipt_' + digest([actor, key, 0]).slice(0, 32);
  const receipt = z.object({ request_hash: z.string(), items: z.array(added) });
  if (key) {
    // A merge has no new ID. Keep the receipt on the first affected row.
    for (const status of ['open', 'closed']) {
      const previous = z
        .object({
          items: z.array(
            z.object({ metadata: z.record(z.string(), z.unknown()) })
          )
        })
        .parse(
          await call({
            method: 'GET',
            path: '/issues',
            params: { status, has_metadata_key: tag, limit: 1 }
          })
        );
      if (previous.items.length) {
        const saved = receipt.parse(previous.items[0].metadata[tag]);
        if (saved.request_hash !== request_hash)
          throw new ToolError(keyConflict, 409);
        return { items: saved.items };
      }
    }
    // v2 keyed creates used deterministic IDs and stored only the hash.
    try {
      const prior = z
        .object({ metadata: z.object({ request_hash: z.string() }).optional() })
        .parse(
          await call({
            method: 'GET',
            path:
              '/issues/' + prefix + '-' + digest([actor, key, 0]).slice(0, 32)
          })
        );
      if (prior.metadata?.request_hash !== request_hash)
        throw new ToolError(keyConflict, 409);
      return {
        items: rows.map((row, i) =>
          added.parse({
            ...row,
            id: prefix + '-' + digest([actor, key, i]).slice(0, 32),
            status: 'open'
          })
        )
      };
    } catch (error) {
      if (!(error instanceof ToolError && error.status === 404)) throw error;
    }
  }
  const resolve = resolver(call);
  /** @type {z.output<typeof added>[]} */
  const items = [];
  const writes = [];
  const first = /** @type {Record<string,unknown>} */ ({});
  for (const row of rows) {
    const lower = row.title.toLowerCase();
    if (shopping && items.some((i) => i.title.toLowerCase() === lower))
      continue;
    const count = shopping
      ? titles.filter((t) => t.toLowerCase() === lower).length
      : 1;
    const matches = shopping ? await resolve(row.title, true) : [];
    if (matches.length > 1)
      return { items: [], candidates: matches.map((i) => item.parse(i)) };
    const metadata = items.length
      ? /** @type {Record<string,unknown>} */ ({})
      : first;
    if (matches.length) {
      const current = await lookup(call, matches[0].id);
      if (
        current.status !== 'open' ||
        current.title.toLowerCase() !== lower ||
        !current.labels?.includes('shopping')
      )
        throw new ToolError('Changed', 409);
      const quantity = (current.quantity ?? 1) + count;
      metadata.quantity = quantity;
      writes.push({
        kind: 'update',
        update: {
          target: { id: current.id },
          expected_version: current.revision,
          patch: { metadata: { set: metadata } }
        }
      });
      items.push(added.parse({ ...current, quantity, merged: true }));
    } else {
      const id =
        prefix +
        '-' +
        (key
          ? digest([actor, key, items.length]).slice(0, 32)
          : randomUUID().replaceAll('-', ''));
      if (!meal && args.remind_at) metadata.dibs_remind_at = args.remind_at;
      if (count > 1) metadata.quantity = count;
      writes.push({
        kind: 'create',
        create: { ...row, id, metadata, owner: actor }
      });
      items.push(
        added.parse({
          ...row,
          id,
          status: 'open',
          remind_at: meal ? undefined : args.remind_at,
          quantity: count > 1 ? count : undefined,
          merged: count > 1 ? true : undefined
        })
      );
    }
  }
  if (key) first[tag] = { request_hash, items };
  await apply(
    call,
    actor,
    writes,
    items.map((i) => i.id)
  );
  return { items };
}

/**
 * @param {Gateway & {itemLock?:string,itemPrefix?:string}} gateway
 * @param {string} actor
 * @param {Name} name
 * @param {unknown} input
 * @param {string[]} grants
 */
async function invoke(gateway, actor, name, input, grants) {
  /** @type {Call} */
  const call = (req) => {
    if (
      req.path.startsWith('/issues/') &&
      !req.path.startsWith('/issues/' + (gateway.itemPrefix ?? 'home') + '-')
    )
      throw new ToolError('Wrong space', 400);
    return gateway(name, actor, req);
  };
  if (name === 'add_items' || name === 'plan_meal') {
    const args = tools[name][1].parse(input);
    // Old add-only clients never had permission to look up existing groceries.
    if (
      'shopping' in args &&
      !grants.includes('add_items') &&
      (args.due_at ||
        args.remind_at ||
        (args.shopping && !permitted(grants).includes('list_items')))
    )
      throw new ToolError('Permission required', 403);
    const receipt = await serialized(gateway.itemLock, () =>
      create(call, actor, args, gateway.itemPrefix)
    );
    return 'date' in args ? item.parse(receipt.items[0]) : receipt;
  }
  if (name === 'update_items')
    return update(call, actor, tools.update_items[1].parse(input), grants);
  if (name === 'list_items') {
    const args = tools.list_items[1].parse(input);
    const result = args.ids
      ? { items: /** @type {Item[]} */ ([]) }
      : await readPage(call, args.cursor, args.status, args);
    for (const id of args.ids ?? []) result.items.push(await lookup(call, id));
    const search = args.search?.toLowerCase();
    return page.parse({
      ...result,
      items: result.items.filter(
        (i) =>
          (!args.inbox || (i.reminded_at && i.status === 'open')) &&
          (!args.due_before ||
            (i.due_at && Date.parse(i.due_at) < Date.parse(args.due_before))) &&
          (!args.due_after ||
            (i.due_at && Date.parse(i.due_at) > Date.parse(args.due_after))) &&
          (!args.status || args.status === i.status) &&
          (!args.kind || i.labels?.includes(args.kind)) &&
          (!search ||
            [i.title, i.description].some((s) =>
              s?.toLowerCase().includes(search)
            ))
      )
    });
  }
  const result = await readPage(
    call,
    tools.shopping_list[1].parse(input).cursor
  );
  return {
    ...result,
    items: result.items.flatMap(
      /** @returns {{title:string,id?:string,quantity?:number,meal_id?:string}[]} */
      (i) =>
        i.labels?.includes('meal')
          ? (i.description ?? '')
              .split('\n')
              .slice(1)
              .filter(Boolean)
              .map((title) => ({ title, meal_id: i.id }))
          : i.labels?.includes('shopping')
            ? [{ title: i.title, id: i.id, quantity: i.quantity }]
            : []
    )
  };
}

/** @param {unknown} error */
function failure(error) {
  const status = error instanceof ToolError ? error.status : 503;
  if (
    status === 403 &&
    error instanceof ToolError &&
    error.message === 'Permission required'
  )
    return error;
  if (status === 404) return new ToolError('Item not found.', 404);
  if (status === 400 || status === 422)
    return new ToolError('Invalid item input. Check the tool arguments.', 400);
  if (status === 409 || status === 412)
    return new ToolError(
      error instanceof ToolError && error.message === keyConflict
        ? error.message
        : 'Item changed. Check it before retrying.',
      409
    );
  return new ToolError(
    'Dibs service unavailable. Try later. For uncertain adds or meals, reuse the same key or check the list first.',
    503
  );
}
/**
 * @param {import('express').Express} app
 * @param {Gateway & {itemLock?:string,itemPrefix?:string}} gateway
 * @param {string} file
 * @param {string} space
 */
export function mountItems(app, gateway, file, space) {
  const base = '/' + space;
  app.all([base + '/tools/:tool', base + '/mcp'], async (req, res) => {
    const identity = await spaceIdentity(file, bearerToken(req), space, true);
    if (!identity) return res.set('WWW-Authenticate', 'Bearer').sendStatus(401);
    const { actor } = identity;
    const allowed = permitted(identity.tools);
    if (req.params.tool !== undefined) {
      if (req.method !== 'POST')
        return res.set('Allow', 'POST').sendStatus(405);
      const name = allowed.find((n) => n === req.params.tool);
      if (!name) return res.sendStatus(403);
      try {
        const input = JSON.parse(res.locals.raw_body.toString('utf8'));
        if (!tools[name][1].safeParse(input).success)
          throw new ToolError('Invalid input', 400);
        res.json(await invoke(gateway, actor, name, input, identity.tools));
      } catch (error) {
        const problem = failure(
          error instanceof SyntaxError
            ? new ToolError('Invalid JSON', 400)
            : error
        );
        res.status(problem.status).json({ error: problem.message });
      }
      return;
    }
    await serveMcp(req, res, (server) =>
      registerItems(server, gateway, actor, identity.tools)
    );
  });
}

/**
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {Gateway & {itemLock?:string,itemPrefix?:string}} gateway
 * @param {string} actor
 * @param {string[]} [allowed]
 * @param {string} [prefix]
 */
export function registerItems(
  server,
  gateway,
  actor,
  allowed = itemTools,
  prefix = ''
) {
  for (const name of permitted(allowed)) {
    const [summary, inputSchema, outputSchema] = tools[name];
    const description =
      name === 'update_items' && !allowed.includes(name)
        ? summary +
          ' This connection permits only: ' +
          ['done', 'edit', 'reopen']
            .filter((t) => allowed.includes(t))
            .join(', ') +
          '.'
        : summary;
    server.registerTool(
      prefix + name,
      {
        description,
        inputSchema,
        outputSchema,
        annotations: {
          readOnlyHint: itemReadTools.includes(name),
          destructiveHint: false,
          openWorldHint: false
        }
      },
      /**
       * @param {unknown} input
       * @returns {Promise<import('@modelcontextprotocol/sdk/types.js').CallToolResult>}
       */
      async (input) => {
        try {
          const result = await invoke(gateway, actor, name, input, allowed);
          return {
            structuredContent: result,
            content: [
              {
                type: 'text',
                text:
                  'candidates' in result
                    ? 'Several items match. Nothing changed. Ask which one.'
                    : 'items' in result &&
                        result.items.some((i) => 'merged' in i && i.merged)
                      ? 'Merged matching groceries and increased quantity.'
                      : 'items' in result
                        ? result.items.length + ' items returned.'
                        : 'Item confirmed.'
              }
            ]
          };
        } catch (error) {
          return {
            isError: true,
            content: [{ type: 'text', text: failure(error).message }]
          };
        }
      }
    );
  }
}
