// Owner attention ticks: one line per prompt the owner typed into a connected
// agent, sent by bdh attention from the agent hook. Only shapes are stored,
// never text. ops/weekly.py reads the file (docs/weekly.md).
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

export const TICK = z
  .object({
    tool: z.enum(['claude', 'codex']),
    kind: z.enum(['start', 'reply']),
    session: z.string().regex(/^[a-f0-9]{16}$/)
  })
  .strict();

/**
 * @param {string} directory
 * @param {string} actor - The authenticated machine, never a client claim.
 * @param {z.infer<typeof TICK>} tick
 * @param {Date} [now] - The hub's clock, so machines need not agree.
 */
export async function recordAttention(
  directory,
  actor,
  tick,
  now = new Date()
) {
  const line = JSON.stringify({ ts: now.toISOString(), actor, ...tick });
  await appendFile(join(directory, 'attention.jsonl'), line + '\n', {
    mode: 0o600
  });
}
