import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

const identity = z
  .string()
  .min(1)
  .refine((s) => s.trim() === s);
const person = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9-]{0,19}$/),
  github: identity.optional(),
  telegram: identity.optional(),
  matrix: identity.optional()
});
const schema = z.strictObject({
  approvals_required: z.union([z.literal(1), z.literal(2)]).default(1),
  owner: person,
  members: z
    .array(
      person.extend({
        key_sha256: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
        tailscale: identity.optional()
      })
    )
    .min(1)
});

/** @typedef {ReturnType<typeof people>} People */

/** @param {string} directory */
export function people(directory) {
  let raw;
  try {
    raw = readFileSync(join(directory, 'people.json'), 'utf8');
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return;
    throw error;
  }
  const config = schema.parse(JSON.parse(raw));
  const all = [config.owner, ...config.members];
  const names = new Set(all.map((p) => p.name));
  if (names.size !== all.length) throw new Error('Duplicate person');
  const accounts = new Map();
  for (const p of all) {
    for (const channel of /** @type {const} */ ([
      'github',
      'telegram',
      'matrix'
    ])) {
      const id = p[channel];
      if (!id) continue;
      const key = account(channel, id);
      if (accounts.has(key)) throw new Error('Duplicate channel identity');
      accounts.set(key, p.name);
    }
  }
  return {
    ...config,
    /** @param {string} channel
     * @param {string} [id]
     * @returns {string|undefined} */
    lookup(channel, id) {
      return id ? accounts.get(account(channel, id)) : undefined;
    }
  };
}

/** @param {string} channel
 * @param {string} id */
function account(channel, id) {
  return channel + ':' + (channel === 'github' ? id.toLowerCase() : id);
}

/** @param {People} team
 * @param {{owner:string}|{owner_key_sha256:string}} config */
export function signIns(team, config) {
  const key = 'owner_key_sha256' in config;
  const identities = new Map([
    [key ? config.owner_key_sha256 : config.owner, team?.owner.name ?? 'owner']
  ]);
  for (const member of team?.members ?? []) {
    const id = key ? member.key_sha256 : member.tailscale;
    if (!id || identities.has(id))
      throw new Error('Each person needs a distinct sign-in');
    identities.set(id, member.name);
  }
  return identities;
}
