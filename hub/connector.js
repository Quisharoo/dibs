import { householdTools, registerHousehold } from './household.js';
import { registerTools } from './tools.js';

/** @param {string[]} tools */
export function personal(tools) {
  return householdTools.some((tool) => tools.includes(tool));
}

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
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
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
    if (personal(tools))
      registerHousehold(server, gateway, actor, allowed, name + '__');
    else
      await registerTools(
        server,
        gateway,
        actor,
        allowed,
        name + '__',
        sessions
      );
    visible.push(name);
  }
  server.registerTool(
    'list_spaces',
    {
      description:
        'Show authorized Dibs spaces and current UTC time. Use the space prefix on tools. Ask which space if unclear.',
      inputSchema: {},
      annotations: { readOnlyHint: true }
    },
    async () => ({
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            spaces: visible,
            now: new Date().toISOString()
          })
        }
      ]
    })
  );
}
