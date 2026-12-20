import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { loadAttachments } from './attachments.js';
import { itemTools, usesItems } from './item-tools.js';
import { policyPath } from './policy.js';
import { PORTS } from './ports.js';
import { availableTools, createGateway, workTools } from './tools.js';

/** @typedef {{name:string, gateway:import('./tools.js').Gateway, tools:string[]}} Space */
/** @typedef {Space & {project_id:string, port:number, token:string}} LoadedSpace */
export const spaceName = z
  .string()
  .regex(/^[a-z][a-z0-9]{1,19}$/)
  .refine(
    (name) =>
      ![
        'work',
        'household',
        'constructor',
        'hub',
        'home',
        'admin',
        'oauth',
        'auth',
        'approve',
        'enroll',
        'client',
        'install',
        'identity',
        'tools',
        'mcp'
      ].includes(name)
  );
export const definition = z.strictObject({
  port: z.number().int().min(18200).max(18299),
  tools: z
    .array(z.enum([...workTools, ...itemTools]))
    .nonempty()
    .refine(
      (list) =>
        list.every((t) => workTools.includes(t)) ||
        list.every((t) => itemTools.some((h) => h === t))
    )
    .refine((list) => new Set(list).size === list.length)
});

/** @param {string} path */
async function json(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

/**
 * @param {string} state
 * @param {string} directory
 * @param {boolean} custom
 */
export async function loadSpaces(state, directory, custom) {
  const projects = new Set();
  const ports = new Set();
  /** @type {LoadedSpace[]} */
  const spaces = [];
  /**
   * @param {string} name
   * @param {string} workspace
   * @param {string} database
   * @param {number} port
   * @param {string} token
   * @param {string[]} tools
   * @param {string} [itemPrefix]
   */
  async function add(
    name,
    workspace,
    database,
    port,
    token,
    tools,
    itemPrefix = name
  ) {
    const { project_id } = z
      .object({
        project_id: z.uuid(),
        dolt_database: z.literal(database),
        dolt_mode: z.literal('server'),
        dolt_server_port: z.literal(18130)
      })
      .parse(await json(join(workspace, '.beads/metadata.json')));
    if (projects.has(project_id.toLowerCase()) || ports.has(port))
      throw new Error('Duplicate project or port');
    projects.add(project_id.toLowerCase());
    ports.add(port);
    const gateway = createGateway(
      token,
      project_id,
      port,
      policyPath(directory, name)
    );
    if (!usesItems(tools))
      gateway.attachments = await loadAttachments(directory, project_id);
    spaces.push({
      name,
      tools: availableTools(gateway, tools),
      project_id,
      port,
      token,
      gateway: Object.assign(
        gateway,
        usesItems(tools)
          ? {
              itemPrefix,
              itemLock: join(state, name + '.lock')
            }
          : {}
      )
    });
    return project_id;
  }
  const project_id = await add(
    'work',
    join(state, 'workspace'),
    'beads_hub',
    18131,
    join(directory, 'gateway-token'),
    workTools
  );
  // Pre-spaces installs retain their original project, prefix and storage.
  const registry = join(directory, 'household.json');
  if (custom && existsSync(registry))
    await add(
      'household',
      join(state, 'household'),
      'beads_household',
      PORTS.legacyItems,
      join(directory, 'household-token'),
      itemTools,
      'home'
    );
  const root = join(state, 'spaces');
  if (custom && existsSync(root)) {
    for (const name of await readdir(root)) {
      const workspace = join(root, name);
      const file = join(workspace, 'space.json');
      if (!existsSync(file)) continue;
      spaceName.parse(name);
      const { port, tools } = definition.parse(await json(file));
      if (
        (await readFile(join(workspace, 'port.env'), 'utf8')).trim() !==
        'PORT=' + port
      )
        throw new Error('Space port mismatch');
      await add(
        name,
        workspace,
        'beads_space_' + name,
        port,
        join(directory, 'space-' + name + '-token'),
        tools
      );
    }
  }
  return { project_id, spaces, ports };
}
