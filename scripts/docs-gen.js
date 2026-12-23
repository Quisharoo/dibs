import { execFileSync } from 'node:child_process';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { PORTS } from '../hub/ports.js';

// Every fact has one owner. Reference blocks in the docs are copies of facts
// the code owns, so this script writes them from that code, between
// `<!-- generated:NAME -->` and `<!-- /generated:NAME -->`. `--check` fails,
// naming each stale block, when a doc and its source disagree.
const FIX = 'node scripts/docs-gen.js';
const REPO = new URL('..', import.meta.url);
const DOCS = ['README.md', 'docs', 'docs/decisions'];
const BLOCK =
  /(<!-- generated:([a-z-]+) -->\n)([\s\S]*?)(<!-- \/generated:\2 -->)/g;

/**
 * Unit files in hub/units as key/value lists, keyed by file name.
 *
 * @param {string} root
 * @param {string} suffix
 * @returns {Promise<Map<string, Map<string, string[]>>>}
 */
async function units(root, suffix) {
  const dir = join(root, 'hub/units');
  /** @type {Map<string, Map<string, string[]>>} */
  const found = new Map();
  for (const name of (await readdir(dir)).sort()) {
    if (!name.endsWith(suffix)) continue;
    /** @type {Map<string, string[]>} */
    const keys = new Map();
    for (const line of (await readFile(join(dir, name), 'utf8')).split('\n')) {
      const match = line.match(/^([A-Za-z]+)=(.*)$/);
      if (match) keys.set(match[1], [...(keys.get(match[1]) ?? []), match[2]]);
    }
    found.set(name, keys);
  }
  return found;
}

/**
 * @param {Map<string, string[]>} keys
 * @param {string} key
 */
function one(keys, key) {
  return keys.get(key)?.at(-1);
}

/** @param {string} size - systemd size such as 768M or 1G */
function mebibytes(size) {
  const match = size.match(/^(\d+)([KMG])$/);
  const scale = { K: 1 / 1024, M: 1, G: 1024 }[match?.[2] ?? ''];
  if (!match || scale === undefined)
    throw new Error(`Cannot read MemoryMax=${size}.`);
  return Number(match[1]) * scale;
}

/**
 * Memory and CPU ceilings of every unit in the hub slice, and the slice cap.
 *
 * @param {string} root
 */
async function unitResources(root) {
  const slice = (await units(root, '.slice')).get('beads-hub.slice');
  const cap = slice && one(slice, 'MemoryMax');
  if (!cap) throw new Error('hub/units/beads-hub.slice has no MemoryMax.');
  const rows = [];
  let resident = 0;
  for (const [name, keys] of await units(root, '.service')) {
    if (one(keys, 'Slice') !== 'beads-hub.slice') continue;
    const memory = one(keys, 'MemoryMax');
    if (memory && RESIDENT.includes(name)) resident += mebibytes(memory);
    rows.push(
      `| \`${name}\` | ${memory ?? 'slice only'} | ${one(keys, 'CPUQuota') ?? 'none'} |`
    );
  }
  return [
    '| Unit | MemoryMax | CPUQuota |',
    '| ---- | --------: | -------: |',
    ...rows,
    '',
    `All of them share \`MemoryMax=${cap}\` in \`beads-hub.slice\`. The ceilings of`,
    `the resident core (Dolt, core and gateway) add up to ${resident} MiB of that`,
    `${mebibytes(cap)} MiB.`
  ].join('\n');
}

/** The services a default deploy keeps running. */
const RESIDENT = [
  'beads-hub-dolt.service',
  'beads-hub-core.service',
  'beads-hub-automation.service'
];

/** @param {string} span - systemd time span such as 20s, 2min or 1h */
function readableSpan(span) {
  const match = span.match(/^(\d+)(s|min|h)$/);
  if (!match) return span;
  const unit = { s: 'second', min: 'minute', h: 'hour' }[match[2]];
  return `${match[1]} ${unit}${match[1] === '1' ? '' : 's'}`;
}

/**
 * Every timer the release ships, with its schedule.
 *
 * @param {string} root
 */
async function timers(root) {
  const rows = [];
  for (const [name, keys] of await units(root, '.timer')) {
    const calendar = one(keys, 'OnCalendar');
    const gap = one(keys, 'OnUnitInactiveSec');
    const schedule = calendar
      ? `\`OnCalendar=${calendar}\``
      : gap
        ? `${readableSpan(gap)} after the last run ends`
        : 'never repeats';
    // deploy.sh starts this timer separately, without a systemd path condition.
    const needs =
      name === 'beads-hub-autodeploy.timer'
        ? '`BEADS_DEPLOY_GNUPGHOME` or `BEADS_DEPLOY_ALLOWED_SIGNERS`'
        : (keys.get('ConditionPathExists') ?? [])
            .map((path) => `\`${path.split('/').at(-1)}\``)
            .join(', ');
    rows.push(
      `| \`${name}\` | ${schedule} | ${one(keys, 'Description')} | ${needs || 'Always'} |`
    );
  }
  return [
    '| Timer | Runs | Description | Enabled by deploy when configured |',
    '| ----- | ---- | ----------- | ------------------- |',
    ...rows
  ].join('\n');
}

/**
 * The commands `dibs --space` refuses, from their one definition.
 *
 * @param {string} root
 * @returns {Promise<string[]>}
 */
export async function workQueueOnly(root) {
  const wrapper = await readFile(
    join(root, 'scripts/install-wrapper.sh'),
    'utf8'
  );
  const match = wrapper.match(/^work_queue_only=\(([a-z -]+)\)$/m);
  if (!match)
    throw new Error(
      'scripts/install-wrapper.sh lost its work_queue_only=(...) line, the one list of commands `dibs --space` refuses. Restore it.'
    );
  return match[1].split(' ');
}

/** @param {string} root */
async function spaceRefused(root) {
  const names = (await workQueueOnly(root)).map((name) => `\`${name}\``);
  return `These commands are for the work queue only, and \`dibs --space\` refuses them: ${names.join(', ')}.`;
}

/**
 * The fields of a target in `handoff-wake.json`, from its zod schema.
 * The schema is code this checkout owns, so it is read from here, not `root`.
 */
async function handoffWakeConfig() {
  const { configSchema } = await import('../hub/handoff-wake.js');
  const schema = /** @type {any} */ (configSchema());
  const rows = [];
  const item = schema.properties.targets.items;
  const required = new Set(item.required ?? []);
  for (const [name, field] of Object.entries(item.properties)) {
    if (!field.description)
      throw new Error(
        `hub/handoff-wake.js: config field \`${name}\` has no .describe(). Every fact has one owner: the docs show each field from its description, so add one.`
      );
    rows.push(
      `| \`${name}\` | ${required.has(name) ? 'Yes' : 'No'} | ${field.description} |`
    );
  }
  return [
    `\`targets\`: ${schema.properties.targets.description}`,
    '',
    '| Field | Required | Meaning |',
    '| ----- | -------- | ------- |',
    ...rows
  ].join('\n');
}

async function ports() {
  /** @type {Record<string, string>} */
  const services = {
    dolt: 'Dolt SQL | None; SSH forward',
    core: 'Beads HTTP | None',
    public: 'MCP and OAuth | Optional dedicated HTTPS origin',
    gateway: 'Gateway | Tailscale automation on 10443 or proxy on 10000',
    enrollment:
      'Installer, enrollment and CLI | HTTPS on 443 (Funnel or proxy)',
    legacyItems: 'Legacy item API | None',
    cloud_read: 'Cloud task reader | Optional HTTPS route for `POST /v1/task`',
    workflow_webhook: 'Workflow webhook | Optional operator proxy'
  };
  return [
    '| Loopback listener | Service | Ingress |',
    '| --- | --- | --- |',
    ...Object.entries(PORTS).map(([name, port]) => {
      if (!services[name]) throw new Error('Describe the ingress for ' + name);
      return `| ${port} | ${services[name]} |`;
    }),
    '| serve.sock | Private gateway and retained CLI connections | Tailnet HTTPS on 10000 |'
  ].join('\n');
}

/** @param {string} root */
async function callers(root) {
  const names = execFileSync(
    'python3',
    [
      '-I',
      '-c',
      "import runpy, sys; print(', '.join(runpy.run_path(sys.argv[1])['AGENT_ENV']))",
      join(root, 'scripts/beads-attribution.py')
    ],
    { encoding: 'utf8' }
  ).trim();
  return (
    'The client recognises these caller IDs automatically: ' +
    names
      .split(', ')
      .map((name) => '`' + name + '`')
      .join(', ') +
    '.'
  );
}

async function undo() {
  // Read the installer inventory without installing or contacting a hub.
  const { renderInstaller } = await import('../hub/enroll.js');
  const output = execFileSync(
    'bash',
    ['-c', await renderInstaller('example.invalid'), 'install', '--dry-run'],
    {
      encoding: 'utf8',
      env: { HOME: '/home/example', PATH: process.env.PATH },
      stdio: ['ignore', 'pipe', 'pipe']
    }
  );
  const inventory = output
    .replaceAll('/home/example', '~')
    .split('\n')
    .filter((line) => line.startsWith('~/'))
    .map((line) => line.split('/{'));
  if (inventory.length !== 3 || inventory.some((row) => !row[1]?.includes('}')))
    throw new Error(
      'Expected config, client and binary paths from install --dry-run'
    );
  const [[config], [client], [bin, helpers]] = inventory;
  const files = helpers
    .split('}')[0]
    .split(',')
    .map((name) => '`' + name + '`')
    .join(', ');
  const attention = '~/.local/state/dibs-attention';
  const pickup = '~/.local/state/dibs/pickup';
  const worktrees = '~/.local/share/dibs/worktrees';
  return [
    `Save work in \`${worktrees}\` first. Use \`git worktree remove\` from the repository for each unused worktree. Ask the owner to disconnect this machine.`,
    '',
    `- In \`${bin}\`, remove only the installed files (${files}). Remove \`dibs\` only if it links to \`bdh\`.`,
    `- Remove \`${config}\` and \`${client}\`. If you used \`--setup-path\`, remove the marked PATH entry from your shell settings. The installer also disables bd usage metrics.`,
    `- Remove \`${attention}\` and \`${pickup}\` when you no longer need their state.`
  ].join('\n');
}

/** @type {Record<string, (root: string) => Promise<string>>} */
export const GENERATORS = {
  'handoff-wake-config': handoffWakeConfig,
  'unit-resources': unitResources,
  timers,
  'space-refused': spaceRefused,
  ports,
  callers,
  undo
};

/** @param {string} root */
async function documents(root) {
  const files = [];
  for (const entry of DOCS) {
    if (entry.endsWith('.md')) files.push(join(root, entry));
    else
      for (const name of (await readdir(join(root, entry))).sort())
        if (name.endsWith('.md')) files.push(join(root, entry, name));
  }
  return files;
}

/**
 * @param {string} text
 * @returns {Map<string, string>}
 */
function blocks(text) {
  return new Map([...text.matchAll(BLOCK)].map((m) => [m[2], m[3]]));
}

/**
 * Regenerate every block. Returns each file whose blocks are stale, with the
 * stale names, and writes the fresh text unless `check` is set.
 *
 * @param {string} root
 * @param {{check?: boolean}} [options]
 * @returns {Promise<{file: string, names: string[]}[]>}
 */
export async function generate(root, { check = false } = {}) {
  const stale = [];
  for (const file of await documents(root)) {
    const text = await readFile(file, 'utf8');
    const names = [...blocks(text).keys()];
    if (names.length === 0) continue;
    for (const name of names)
      if (!(name in GENERATORS))
        throw new Error(
          `${relative(root, file)} has a generated:${name} block that scripts/docs-gen.js does not know. Use one of: ${Object.keys(GENERATORS).join(', ')}.`
        );
    /** @type {Map<string, string>} */
    const fresh = new Map();
    for (const name of names)
      fresh.set(name, (await GENERATORS[name](root)).trimEnd() + '\n');
    const spliced = text.replace(
      BLOCK,
      (_, open, name, _body, close) => `${open}\n${fresh.get(name)}\n${close}`
    );
    // Prettier owns the layout of tables and wrapped prose, so compare and
    // write what `npm run prettier:check` would accept.
    // Resolve it as if the file lived in this checkout, so a copy elsewhere
    // (the spec's) formats the same way.
    const own = fileURLToPath(new URL(relative(root, file), REPO));
    // Imported here, not at the top: deploy runs hub specs that read this
    // module's generators with dev dependencies omitted, and prettier is one.
    const prettier = await import('prettier');
    const config = (await prettier.resolveConfig(own)) ?? {};
    const expected = await prettier.format(spliced, {
      ...config,
      filepath: own
    });
    const want = blocks(expected);
    const have = blocks(text);
    const differ = names.filter((name) => want.get(name) !== have.get(name));
    if (differ.length === 0) continue;
    stale.push({ file: relative(root, file), names: differ });
    if (!check) await writeFile(file, expected);
  }
  return stale;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes('--check');
  // --root DIR regenerates another copy of the repository (the spec's).
  const at = process.argv.indexOf('--root');
  const root = at > 0 ? process.argv[at + 1] : fileURLToPath(REPO);
  const stale = await generate(root, { check });
  if (check && stale.length > 0) {
    for (const { file, names } of stale)
      console.error(
        `${file}: generated block ${names.join(', ')} no longer matches its source.`
      );
    console.error(
      `Every fact has one owner: these blocks are copies of the code. Run \`${FIX}\` and commit the result; never edit inside the markers.`
    );
    process.exit(1);
  }
  for (const { file, names } of stale)
    console.log(`${file}: regenerated ${names.join(', ')}`);
}
