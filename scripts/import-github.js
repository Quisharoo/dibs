import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * @param {string} command
 * @param {string[]} args
 */
function run(command, args) {
  return execFileSync(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    maxBuffer: 128 * 1024 * 1024
  });
}

/**
 * @typedef {{html_url:string, title:string, body:string|null, labels:{name:string}[], pull_request?:unknown}} Issue
 */

/**
 * @param {string[]} args
 * @param {typeof run} execute
 */
export function importIssues(args, execute = run) {
  const [repo, space] = args;
  if (
    args.length < 1 ||
    args.length > 2 ||
    !/^[\w-]+\/[\w.-]+$/.test(repo) ||
    ['.', '..'].includes(repo.split('/')[1]) ||
    (args.length === 2 && !space)
  ) {
    throw new Error('Usage: node scripts/import-github.js OWNER/REPO [SPACE]');
  }
  const target = space ? ['--space', space] : [];
  /** @type {Issue[][]} */
  const pages = JSON.parse(
    execute('gh', [
      'api',
      '--paginate',
      '--slurp',
      `repos/${repo}/issues?state=open&per_page=100`
    ])
  );
  /** @type {{external_ref?:string}[]} */
  const tasks = JSON.parse(
    execute('dibs', [...target, 'list', '--all', '--limit=0', '--json'])
  );
  const seen = new Set(tasks.map((task) => task.external_ref));
  let created = 0;
  for (const page of pages) {
    for (const issue of page) {
      const url = issue.html_url;
      if (issue.pull_request || seen.has(url)) continue;
      // Keep arbitrary GitHub label names out of the hub's automation namespace.
      const labels = issue.labels.map(
        ({ name }) => 'github:' + encodeURIComponent(name)
      );
      if (!space) labels.push('repo:' + repo.split('/')[1]);
      execute('dibs', [
        ...target,
        'create',
        '--silent',
        `--external-ref=${url}`,
        `--description=${issue.body ? issue.body + '\n\n' : ''}${url}`,
        `--acceptance=Resolve the reported issue and confirm closure at ${url}`,
        ...(labels.length ? ['-l', labels.join(',')] : []),
        '--',
        issue.title
      ]);
      seen.add(url);
      created++;
    }
  }
  return created;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    console.log(`Created ${importIssues(process.argv.slice(2))} tasks.`);
  } catch (error) {
    // execFileSync errors include the entire command, potentially private issue text.
    console.error(
      error instanceof Error && error.message.startsWith('Usage:')
        ? error.message
        : 'Import stopped. Check gh and dibs access, then rerun to resume.'
    );
    process.exitCode = 1;
  }
}
