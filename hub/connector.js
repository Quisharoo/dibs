import { z } from 'zod';
import { registerItems, usesItems } from './item-tools.js';
import { registerTools, taskInstructions } from './tools.js';

// deploy.sh installs hub/ under releases/<commit>. Use this loaded module's
// path so a switch of the current symlink cannot relabel a running process.
const commit =
  new URL(import.meta.url).pathname.match(
    /\/releases\/([a-f0-9]{40})\/hub\/connector\.js$/
  )?.[1] ?? null;

/** @param {string} space
 * @param {string[]} tools */
export function decodeGrant(space, tools) {
  if (space !== 'work' || !tools.some((t) => t.includes('/')))
    return { [space]: tools };
  /** @type {Record<string,string[]>} */
  const result = Object.create(null);
  for (const entry of tools) {
    const [name, tool] = entry.split('/');
    if (tool) (result[name] ??= []).push(tool);
  }
  return { ...result };
}

/**
 * @param {import('./spaces.js').Space[]} spaces
 * @param {Record<string,string[]>} grants
 */
export function spaceInstructions(spaces, grants) {
  return taskInstructions(
    spaces
      .filter(
        ({ name, tools }) =>
          tools.includes('show') && grants[name]?.includes('show')
      )
      .map(({ name }) => name),
    true
  );
}

/**
 * @param {import('@modelcontextprotocol/server').McpServer} server
 * @param {import('./spaces.js').Space[]} spaces
 * @param {string} actor
 * @param {Record<string,string[]>} grants
 * @param {ReturnType<typeof import('./workspace.js').workspaceSessions>} [sessions]
 */
export async function registerSpaces(server, spaces, actor, grants, sessions) {
  /** @type {string[]} */
  const visible = [];
  for (const { name, gateway, tools } of spaces) {
    const allowed = tools.filter((t) => grants[name]?.includes(t));
    if (!allowed.length) continue;
    if (usesItems(tools))
      registerItems(server, gateway, actor, allowed, name + '__');
    else
      await registerTools(
        server,
        gateway,
        actor,
        allowed,
        name + '__',
        sessions,
        name
      );
    visible.push(name);
  }
  server.registerTool(
    'list_spaces',
    {
      description:
        'Show authorized Dibs spaces and current UTC time and deployed commit. Use the space prefix on tools. Ask which space if unclear.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true }
    },
    async () => ({
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            spaces: visible,
            commit,
            now: new Date().toISOString()
          })
        }
      ]
    })
  );
}
