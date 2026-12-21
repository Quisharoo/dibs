import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { configuredChannels } from './channels.js';
import { gateAlerts } from './gate-alerts.js';

/** @param {import('node:test').TestContext} t */
async function dir(t) {
  const directory = await mkdtemp(join(tmpdir(), 'channels-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/**
 * A chat channel kept in memory, standing in for Telegram or Slack.
 *
 * @param {{ref:string, closed:boolean}[]} posts
 * @returns {import('./channels.js').ChannelFactory}
 */
const memory = (posts) => async () => ({
  name: 'chat',
  approvers: { allows: (login) => login === 'owner-id' },
  async open() {
    posts.push({ ref: String(posts.length + 1), closed: false });
    return String(posts.length);
  },
  async read(ref) {
    const post = posts[Number(ref) - 1];
    return post.closed
      ? { closed: true, by: 'owner-id', link: 'chat://' + ref }
      : { closed: false, link: 'chat://' + ref };
  },
  async reopen() {},
  async retire() {}
});

test('without channels.json the hub uses GitHub, and says what is missing', async (t) => {
  const directory = await dir(t);
  assert.deepEqual(
    await configuredChannels({ directory, stateDir: directory }),
    []
  );
});

test('channels.json must name known, configured channels', async (t) => {
  const directory = await dir(t);
  const write = (/** @type {unknown} */ value) =>
    writeFile(join(directory, 'channels.json'), JSON.stringify(value));
  const known = { chat: memory([]), off: async () => null };
  await write({ decisions: ['telegram'] });
  await assert.rejects(
    configuredChannels({ directory, stateDir: directory, known }),
    /unknown decision channel "telegram"\. Known: chat, off/
  );
  await write({ decisions: ['off'] });
  await assert.rejects(
    configuredChannels({ directory, stateDir: directory, known }),
    /lists "off", but its configuration is missing/
  );
  await write({ decisions: [] });
  await assert.rejects(
    configuredChannels({ directory, stateDir: directory, known })
  );
  await write({ decisions: ['chat'], extra: true });
  await assert.rejects(
    configuredChannels({ directory, stateDir: directory, known })
  );
  await write({ decisions: ['github'] });
  await assert.rejects(
    configuredChannels({ directory, stateDir: directory }),
    /lists "github", but its configuration is missing/
  );
});

test('each channel gets its own state directory and must keep its name', async (t) => {
  const directory = await dir(t);
  await writeFile(
    join(directory, 'channels.json'),
    JSON.stringify({ decisions: ['chat'] })
  );
  /** @type {string[]} */
  const dirs = [];
  const posts = /** @type {{ref:string, closed:boolean}[]} */ ([]);
  await configuredChannels({
    directory,
    stateDir: '/state',
    known: {
      chat: async (options) => {
        dirs.push(options.stateDir);
        return memory(posts)(options);
      }
    }
  });
  assert.deepEqual(dirs, ['/state/chat']);
  await assert.rejects(
    configuredChannels({
      directory,
      stateDir: '/state',
      known: {
        chat: async (options) => {
          const channel = await memory(posts)(options);
          return channel && { ...channel, name: 'x' };
        }
      }
    }),
    /reports its name as "x"/
  );
});

test('page gates stay silent and previously posted cards still resolve', async (t) => {
  const directory = await dir(t);
  await writeFile(join(directory, 'gateway-token'), 'token\n');
  await writeFile(
    join(directory, 'channels.json'),
    JSON.stringify({ decisions: ['chat'] })
  );
  const posts = /** @type {{ref:string, closed:boolean}[]} */ ([]);
  /** @type {string[]} */
  const resolved = [];
  const run = () =>
    gateAlerts({
      directory,
      inboxFile: join(directory, 'inbox.json'),
      known: { chat: memory(posts) },
      resolve: async (id) => {
        resolved.push(id);
      },
      send: async (url) =>
        String(url).endsWith('?include_dependents=true')
          ? Response.json({ dependents: [] })
          : Response.json({
              has_more: false,
              items: [
                {
                  id: 'hub-g1',
                  status: 'open',
                  await_type: 'human',
                  description: 'Reason: approval: ship it. Recommend: yes'
                }
              ]
            })
    });
  assert.equal(await run(), 0);
  assert.equal(posts.length, 0);
  posts.push({ ref: '1', closed: false });
  await writeFile(
    join(directory, 'inbox.json'),
    JSON.stringify({ 'hub-g1': { channel: 'chat', ref: '1' } })
  );
  posts[0].closed = true;
  await run();
  assert.deepEqual(resolved, ['hub-g1']);
});
