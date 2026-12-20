import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import process from 'node:process';

// Quisharoo/.github's standard owns the generic rules for every public repo
// (tailnet names and addresses, private keys, provider tokens, raw secrets and
// the owner's identifiers), on files, history and PR text. This adds only what
// is specific to the hub: its private config files, its owner-ID setting, any
// non-local IPv4 address, and credential assignments.
/** @type {Array<[string, RegExp]>} */
const RULES = [['GitHub owner ID', /\bBEADS_GITHUB_OWNER_ID\s*=\s*['"]?\d+/]];

const PRIVATE_CONFIG =
  /(?:^|\/)(?:deploy\.env|hub\.env|core-tokens|cli\.json|gateway-token|github-client-secret|oauth-signing-key|[^/]+\.(?:token|secret))$/;
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const LOCAL_ADDRESSES = new Set(['127.0.0.1', '0.0.0.0']);
const CREDENTIAL_ASSIGNMENT =
  /^\s*(?:export\s+)?(?:[A-Z\d_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|SIGNING_KEY|CLIENT_ID))\s*=\s*['"]?([^'"\s#]+)/;
const PLACEHOLDER = /^(?:REPLACE[_-]|YOUR[_-]|<|\$)/i;

const root = execFileSync('git', ['rev-parse', '--show-toplevel'], {
  encoding: 'utf8'
}).trim();
const paths = execFileSync(
  'git',
  ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
  { cwd: root, encoding: 'utf8' }
)
  .split('\0')
  .filter(Boolean);
process.chdir(root);

let violations = 0;
for (const path of new Set(paths)) {
  if (PRIVATE_CONFIG.test(path)) {
    console.error(`${path}: private configuration file`);
    violations++;
    continue;
  }
  let content;
  try {
    if (!lstatSync(path).isFile()) {
      continue;
    }
    content = readFileSync(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      continue;
    }
    throw error;
  }
  if (content.includes(0)) {
    continue;
  }

  const lines = content.toString('utf8').split('\n');
  for (const [index, line] of lines.entries()) {
    const assignment = line.match(CREDENTIAL_ASSIGNMENT);
    const rule =
      RULES.find(([, pattern]) => pattern.test(line))?.[0] ??
      ([...line.matchAll(IPV4)].some(
        ([value]) => isIPv4(value) && !LOCAL_ADDRESSES.has(value)
      )
        ? 'IPv4 address'
        : undefined) ??
      (assignment && !PLACEHOLDER.test(assignment[1])
        ? 'credential assignment'
        : undefined);
    if (rule) {
      console.error(`${path}:${index + 1}: ${rule}`);
      violations++;
    }
  }
}
if (violations) {
  process.exitCode = 1;
} else {
  console.log('Secret and host identifier scan passed.');
}
