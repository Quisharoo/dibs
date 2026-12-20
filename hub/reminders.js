import { z } from 'zod';
import { configuredChannels } from './channels.js';

/** @import {Space} from './spaces.js' */
const pending = 'dibs_remind_at';
const delivered = 'dibs_reminded_at';
const row = z.object({
  id: z.string().regex(/^[a-z][a-z0-9]*-[a-z0-9]+$/),
  title: z.string(),
  status: z.string(),
  metadata: z.record(z.string(), z.unknown()).optional()
});
const actor = 'dibs-reminder';
/** @param {Space} space
 * @param {string} key */
async function entries({ gateway }, key) {
  const all = [];
  let cursor;
  const seen = new Set();
  do {
    const result = z
      .object({ items: z.array(row), next_cursor: z.string().optional() })
      .parse(
        await gateway('list_items', actor, {
          method: 'GET',
          path: '/issues',
          params: { limit: 100, status: 'open', has_metadata_key: key, cursor }
        })
      );
    all.push(...result.items);
    cursor = result.next_cursor;
    if (seen.has(cursor)) throw new Error('Repeated cursor');
    seen.add(cursor);
  } while (cursor);
  return all;
}
/** @param {Space[]} spaces */
export async function inbox(spaces) {
  const messages = [];
  for (const space of spaces) {
    for (const item of await entries(space, delivered)) {
      const at = item.metadata?.[delivered];
      if (typeof at === 'string' && item.status === 'open')
        messages.push(at + ' · ' + space.name + ' · ' + item.title);
    }
  }
  return messages.sort().reverse();
}
/** @typedef {{directory:string, stateDir:string, send?:typeof fetch}} PushConfig */

// The versioned write moves a pending item into the shared inbox atomically.
// A concurrent cancellation or another worker wins by changing the revision.
/** @param {Space} space
 * @param {number} [now]
 * @param {PushConfig} [push] */
export async function deliver(space, now = Date.now(), push) {
  const failures = [];
  for (const item of await entries(space, pending)) {
    const when = item.metadata?.[pending];
    if (typeof when !== 'string' || !(Date.parse(when) <= now)) continue;
    try {
      const path = '/issues/' + item.id;
      const current = row
        .extend({ revision: z.string().min(1) })
        .parse(
          await space.gateway('list_items', actor, { method: 'GET', path })
        );
      if (
        current.id !== item.id ||
        current.status !== 'open' ||
        current.metadata?.[pending] !== when
      )
        continue;
      await space.gateway('update_items', actor, {
        method: 'PATCH',
        path,
        body: {
          actor,
          expected_version: current.revision,
          patch: {
            metadata: {
              set: { [delivered]: new Date(now).toISOString() },
              unset: [pending]
            }
          }
        }
      });
      // Only the winner sends. A chat may include people without list access.
      // Never replay an ambiguous send or expose task details in that chat.
      if (push) {
        try {
          const [primary] = await configuredChannels(push);
          await primary?.notify?.('A reminder is due. Check your Dibs inbox.');
        } catch {
          console.error(
            'Reminder push failed for %s. Saved in inbox.',
            space.name
          );
        }
      }
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length)
    throw new AggregateError(failures, 'Inbox delivery failed');
}
/** @param {Space} space
 * @param {PushConfig} push */
export async function startReminders(space, push) {
  try {
    await deliver(space, Date.now(), push);
  } catch {
    console.error('Reminder scan failed for %s. Will retry.', space.name);
  }
  setTimeout(() => startReminders(space, push), 10000).unref();
}
