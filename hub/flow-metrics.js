// Operator-owned flow-metrics.json holds the HTTPS log ingest URL, source
// token and a dedicated Better Stack heartbeat. Allow several missed ticks
// for reclaim and route incidents only to ops-sync (betterstack_repos).
import { existsSync } from 'node:fs';
import {
  mkdir,
  readFile,
  readdir,
  rename,
  unlink,
  writeFile
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const https = z.string().url().startsWith('https://');
const config = z.object({
  ingest: https,
  token: z.string().min(1),
  heartbeat: https
});
const page = z.object({
  has_more: z.boolean(),
  next_cursor: z.string().nullish(),
  items: z.array(
    z.object({
      id: z.string(),
      status: z.string(),
      issue_type: z.string().optional(),
      assignee: z.string().nullish(),
      ephemeral: z.boolean().nullish(),
      lease_expires_at: z.string().nullish(),
      created_at: z.string().nullish(),
      closed_at: z.string().nullish(),
      metadata: z
        .object({
          claimed_via: z.object({ at: z.string() }).optional().catch(undefined)
        })
        .nullish()
    })
  )
});
const merge = z.object({
  dt: z.string(),
  stage: z.literal('dispatch_to_merge'),
  dispatch_cycles: z.number().int().positive(),
  duration_seconds: z.number().nonnegative()
});
const checkpoint = z.object({ through: z.number(), seen: z.array(z.string()) });
const overlap = 120000;

/**
 * @param {string} home
 * @param {typeof fetch} send
 * @param {number} now
 */
export async function collect(home, send = fetch, now = Date.now()) {
  const dir = join(home, '.config/beads-hub');
  const state = join(home, '.local/state/beads-hub/flow');
  await mkdir(state, { recursive: true, mode: 0o700 });
  const file = join(state, 'checkpoint');
  const saved = existsSync(file)
    ? checkpoint.parse(JSON.parse(await readFile(file, 'utf8')))
    : { through: now - 7 * 86400000, seen: [] };
  const settings = config.parse(
    JSON.parse(await readFile(join(dir, 'flow-metrics.json'), 'utf8'))
  );
  const token = (await readFile(join(dir, 'gateway-token'), 'utf8')).trim();
  /** @param {string} url
   * @param {RequestInit} options */
  async function request(url, options) {
    const response = await send(url, {
      ...options,
      signal: AbortSignal.timeout(10000),
      redirect: 'error'
    });
    if (!response.ok)
      throw new Error('Flow request failed: ' + response.status);
    return response;
  }
  /** @param {URLSearchParams} query */
  async function* issues(query) {
    query.set('limit', '500');
    for (;;) {
      const res = await request(
        'http://127.0.0.1:18131/v0/beads/issues?' + query,
        { headers: { Authorization: 'Bearer ' + token } }
      );
      const body = page.parse(await res.json());
      yield* body.items;
      if (!body.has_more) return;
      if (!body.next_cursor || body.next_cursor === query.get('cursor'))
        throw new Error('Missing issue cursor');
      query.set('cursor', body.next_cursor);
    }
  }
  let count = 0;
  const active = new URLSearchParams([
    ['status', 'open'],
    ['status', 'in_progress']
  ]);
  for await (const row of issues(active)) {
    if (
      row.assignee &&
      !row.ephemeral &&
      row.issue_type !== 'gate' &&
      !(Date.parse(row.lease_expires_at ?? '') > now)
    )
      count++;
  }
  if (!count) await request(settings.heartbeat, {});
  const seen = new Set(saved.seen);
  const recent = new Set();
  /** @type {object[]} */
  const events = [
    { dt: new Date(now).toISOString(), stage: 'claims_without_lease', count }
  ];
  for (const gate of [false, true]) {
    const query = new URLSearchParams({
      all: 'true',
      updated_after: new Date(saved.through - overlap).toISOString()
    });
    if (gate) query.set('type', 'gate');
    for await (const row of issues(query)) {
      if (!gate && row.issue_type === 'gate') continue;
      const created = Date.parse(row.created_at ?? '');
      const claimed = Date.parse(row.metadata?.claimed_via?.at ?? '');
      const closed =
        row.status === 'closed' ? Date.parse(row.closed_at ?? '') : NaN;
      /** @param {string} stage
       * @param {number} start
       * @param {number} end */
      function record(stage, start, end) {
        if (!(start <= end && end >= saved.through - overlap && end <= now))
          return;
        const key = JSON.stringify([row.id, stage, end]);
        if (end >= now - overlap) recent.add(key);
        if (seen.has(key)) return;
        seen.add(key);
        events.push({
          dt: new Date(end).toISOString(),
          stage,
          duration_seconds: (end - start) / 1000
        });
      }
      if (gate) record('gate_wait', created, closed);
      else {
        record('created_to_claim', created, claimed);
        record('claim_to_close', claimed, closed);
      }
    }
  }
  const pending = (await readdir(state)).filter((name) =>
    name.endsWith('.json')
  );
  for (const name of pending)
    events.push(
      merge.parse(JSON.parse(await readFile(join(state, name), 'utf8')))
    );
  for (let i = 0; i < events.length; i += 500) {
    await request(settings.ingest, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + settings.token,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(events.slice(i, i + 500))
    });
  }
  await writeFile(
    file + '.tmp',
    JSON.stringify({ through: now, seen: [...recent] }),
    { mode: 0o600 }
  );
  await rename(file + '.tmp', file);
  for (const name of pending) await unlink(join(state, name));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  collect(homedir()).catch(() => {
    console.error(
      'Flow metrics failed. Check core, flow-metrics.json (ingest, token, heartbeat) and Better Stack connectivity.'
    );
    process.exitCode = 1;
  });
}
