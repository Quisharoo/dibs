import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** @typedef {Record<string,{release:string,seen:string}>} Seen */

const RELEASE = /^[a-f0-9]{64}$/;
// Writes are skipped while a machine keeps reporting the same release.
const REFRESH_MS = 60 * 60 * 1000;

/**
 * @param {string} directory
 * @returns {Promise<Seen>}
 */
async function seen(directory) {
  try {
    return JSON.parse(
      await readFile(join(directory, 'client-versions.json'), 'utf8')
    );
  } catch {
    return {};
  }
}

/** @type {Promise<void>} */
let queue = Promise.resolve();

/**
 * Record the client release a machine reported with its identity check. One
 * process serves every listener, so reports queue here: each rewrites the
 * whole file, and two at once would drop one.
 *
 * @param {string} directory
 * @param {string} actor
 * @param {unknown} release
 * @param {number} [now]
 */
export async function recordClient(
  directory,
  actor,
  release,
  now = Date.now()
) {
  if (typeof release !== 'string' || !RELEASE.test(release)) return;
  const run = queue.then(() => record(directory, actor, release, now));
  // A failed write must not fail the reports behind it.
  queue = run.catch(() => {});
  return run;
}

/**
 * @param {string} directory
 * @param {string} actor
 * @param {string} release
 * @param {number} now
 */
async function record(directory, actor, release, now) {
  const all = await seen(directory);
  const last = all[actor];
  if (last?.release === release && now - Date.parse(last.seen) < REFRESH_MS)
    return;
  all[actor] = { release, seen: new Date(now).toISOString() };
  const file = join(directory, 'client-versions.json');
  await writeFile(file + '.tmp', JSON.stringify(all, null, 2) + '\n', {
    mode: 0o600
  });
  await rename(file + '.tmp', file);
}

/**
 * Registered CLI machines whose last reported client differs from the hub's.
 *
 * @param {string} directory
 * @param {string} current - The hub's client release.
 * @returns {Promise<{actor:string,seen?:string}[]>}
 */
export async function clientsBehind(directory, current) {
  const all = await seen(directory);
  /** @type {string[]} */
  let actors;
  try {
    actors = Object.keys(
      JSON.parse(await readFile(join(directory, 'cli.json'), 'utf8'))
    );
  } catch {
    actors = Object.keys(all);
  }
  return actors
    .filter((actor) => all[actor]?.release !== current)
    .map((actor) => ({ actor, seen: all[actor]?.seen }));
}
