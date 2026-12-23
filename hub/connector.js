import { createHash } from 'node:crypto';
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
 * Read the SDK's tools/list input schemas only on discovery. The revision
 * covers full inputs, including constraints omitted from the compact view.
 *
 * @param {import('@modelcontextprotocol/server').McpServer} server
 * @param {string[]} names
 */
function contract(server, names) {
  const hash = createHash('sha256');
  /** @type {Record<string, string[]>} */
  const tools = {};
  /** @type {Record<string, string[]>} */
  const choices = {};
  for (const name of [...names].sort()) {
    const schema = server.toolInputSchemaJson(name);
    hash.update(JSON.stringify([name, schema]));
    const fields =
      /** @type {Record<string, {enum?:string[], anyOf?:{enum?:string[]}[]}>} */ (
        schema?.properties ?? {}
      );
    tools[name] = Object.keys(fields);
    for (const [key, field] of Object.entries(fields)) {
      const values =
        field.enum ?? field.anyOf?.find((option) => option.enum)?.enum;
      if (values) choices[name + '.' + key] = values;
    }
  }
  return {
    revision: hash.digest('hex'),
    tools,
    choices,
    guidance:
      'Compare these tools, parameters and choices with your client. If listed here but missing locally, refresh tools and start a new session. If a tool is absent here, check Saved access for this connection.'
  };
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
  // Record actual registrations, including derived tools and legacy aliases.
  /** @type {string[]} */
  const names = [];
  /** @type {Pick<typeof server, 'registerTool'>} */
  const registry = {
    registerTool: new Proxy(server.registerTool, {
      apply(target, _, args) {
        names.push(args[0]);
        return Reflect.apply(target, server, args);
      }
    })
  };
  for (const { name, gateway, tools } of spaces) {
    const allowed = tools.filter((t) => grants[name]?.includes(t));
    if (!allowed.length) continue;
    if (usesItems(tools))
      registerItems(registry, gateway, actor, allowed, name + '__');
    else
      await registerTools(
        registry,
        gateway,
        actor,
        allowed,
        name + '__',
        sessions,
        name
      );
    visible.push(name);
  }
  registry.registerTool(
    'list_spaces',
    {
      description:
        'Show authorized Dibs spaces, UTC time, deployed commit and current tool contract. Compare with local definitions to detect stale tools. Use the space prefix on tools. Ask which space if unclear.',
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
            now: new Date().toISOString(),
            contract: contract(server, names)
          })
        }
      ]
    })
  );
}
