import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { householdTools } from './household.js';
import { createGateway, workTools } from './tools.js';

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
    .array(z.enum([...workTools, ...householdTools]))
    .nonempty()
    .refine(
      (list) =>
        list.every((t) => workTools.includes(t)) ||
        list.every((t) => householdTools.some((h) => h === t))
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
 * @param {boolean} home
 * @param {boolean} custom
 */
export async function loadSpaces(state, directory, home, custom) {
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
   */
  async function add(name, workspace, database, port, token, tools) {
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
    spaces.push({
      name,
      tools,
      project_id,
      port,
      token,
      gateway: Object.assign(
        createGateway(
          token,
          project_id,
          port,
          name === 'work' ? join(directory, 'policy.json') : undefined
        ),
        householdTools.some((t) => tools.includes(t))
          ? {
              itemPrefix: name === 'household' ? 'home' : name,
              householdLock: join(state, name + '.lock')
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
  if (home && existsSync(join(directory, 'household.json')))
    await add(
      'household',
      join(state, 'household'),
      'beads_household',
      18136,
      join(directory, 'household-token'),
      householdTools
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
