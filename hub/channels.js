// Which decision channels reach the owner, chosen in operator config.
// ~/.config/beads-hub/channels.json: {"decisions": ["github"]}
// The first channel posts new gates. Later ones keep answering gates already
// posted there, so a channel can be retired without losing open asks.
// Without the file the hub uses GitHub, as before channels existed.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { githubChannel, inboxConfig } from './inbox-github.js';
import { matrixChannel, matrixConfig } from './inbox-matrix.js';
import { telegramChannel, telegramConfig } from './inbox-telegram.js';

/**
 * Build one channel from operator config, or null when it isn't set up.
 * `stateDir` is the channel's own durable directory: the hub starts a new
 * process every run, so anything kept only in memory is lost.
 *
 * @typedef {(options:{directory:string, stateDir:string, send:typeof fetch}) => Promise<import('./inbox.js').DecisionChannel|null>} ChannelFactory
 */

/** @type {Record<string, ChannelFactory>} */
export const decisionChannels = {
  github: async ({ directory, send }) => {
    const config = await inboxConfig(directory);
    return config && githubChannel(config, send);
  },
  telegram: async ({ directory, stateDir, send }) => {
    const config = await telegramConfig(directory);
    return config && telegramChannel(config, stateDir, send);
  },
  matrix: async ({ directory, stateDir, send }) => {
    const config = await matrixConfig(directory);
    return config && matrixChannel(config, stateDir, send);
  }
};

/** The files each channel reads from the hub configuration directory. */
export const channelFiles = {
  github: ['inbox-app.env', 'inbox-app.pem'],
  telegram: ['telegram.env'],
  matrix: ['matrix.env']
};

/**
 * One line saying how to set up a decision channel, naming any channel whose
 * file is present but that channels.json does not list.
 *
 * @param {string} directory
 */
export async function missingChannelsMessage(directory) {
  const present = [];
  for (const [name, files] of Object.entries(channelFiles))
    if (
      name !== 'github' &&
      (await readFile(join(directory, files[0])).then(
        () => true,
        () => false
      ))
    )
      present.push(`${files[0]} is present, so list "${name}"`);
  const options = Object.entries(channelFiles)
    .map(([name, files]) => `${name} (${files.join(', ')})`)
    .join(', ');
  return (
    `No decision channel is set up in ${directory}. Write channels.json ` +
    `({"decisions": [...]}) naming one of ${options}; without it only github is tried.` +
    (present.length ? ` ${present.join('; ')}.` : '')
  );
}

const file = z.strictObject({
  decisions: z
    .array(z.string().regex(/^[a-z][a-z0-9-]*$/))
    .min(1)
    .refine((names) => new Set(names).size === names.length, 'Name each once')
});

/**
 * @param {object} options
 * @param {string} options.directory - Hub configuration directory.
 * @param {string} options.stateDir - Parent of each channel's state directory.
 * @param {typeof fetch} [options.send]
 * @param {Record<string, ChannelFactory>} [options.known]
 * @returns {Promise<import('./inbox.js').DecisionChannel[]>} Empty when nothing is configured.
 */
export async function configuredChannels({
  directory,
  stateDir,
  send = fetch,
  known = decisionChannels
}) {
  const listed = await decisionNames(directory);
  const names = listed ?? ['github'];
  const channels = [];
  for (const name of names) {
    const make = known[name];
    if (!make)
      throw new Error(
        `channels.json names unknown decision channel "${name}". Known: ${Object.keys(known).join(', ')}`
      );
    const channel = await make({
      directory,
      stateDir: join(stateDir, name),
      send
    });
    if (channel && channel.name !== name)
      throw new Error(
        `Channel "${name}" reports its name as "${channel.name}"`
      );
    if (channel) channels.push(channel);
    else if (listed)
      throw new Error(
        `channels.json lists "${name}", but its configuration is missing in ${directory}`
      );
  }
  return channels;
}

/** @param {string} directory */
export async function decisionNames(directory) {
  const text = await readFile(join(directory, 'channels.json'), 'utf8').catch(
    (error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    }
  );
  return text === null ? null : file.parse(JSON.parse(text)).decisions;
}
