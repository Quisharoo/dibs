import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { parseGate } from './human-gate.js';

const script = new URL('autodeploy.sh', import.meta.url).pathname;
const GPG = spawnSync('gpg', ['--version']).status === 0;
const SIGNED =
  'Unattended deploys must run only commits signed by a trusted key (turn failures into tests): autodeploy.sh verifies main against BEADS_DEPLOY_GNUPGHOME or BEADS_DEPLOY_ALLOWED_SIGNERS before deploying';

// Git and GnuPG see only what each test sets, never the host's configuration.
const keys = mkdtempSync(join(tmpdir(), 'hub-signers-'));
const isolated = {
  ...process.env,
  GIT_CONFIG_GLOBAL: join(keys, 'gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1'
};
writeFileSync(isolated.GIT_CONFIG_GLOBAL, '');
/**
 * A GnuPG home holding one new signing key, and that key's fingerprint.
 *
 * @param {string} name
 */
function signer(name) {
  const home = join(keys, name);
  mkdirSync(home, { mode: 0o700 });
  const env = { ...isolated, GNUPGHOME: home };
  execFileSync(
    'gpg',
    [
      '--batch',
      '--pinentry-mode',
      'loopback',
      '--passphrase',
      '',
      '--quick-gen-key',
      name + ' <' + name + '@example.test>',
      'ed25519',
      'sign',
      'never'
    ],
    { env, stdio: 'ignore' }
  );
  const fpr = /^fpr:+([0-9A-F]+):/m.exec(
    execFileSync('gpg', ['--list-keys', '--with-colons'], {
      stdio: 'pipe',
      env,
      encoding: 'utf8'
    })
  )?.[1];
  assert(fpr);
  return { home, fpr };
}
const owner = GPG ? signer('owner') : undefined;
const stranger = GPG ? signer('stranger') : undefined;
// The operator's trusted keyring: the owner's public key only.
const trusted = join(keys, 'trusted');
mkdirSync(trusted, { mode: 0o700 });
if (owner)
  execFileSync('gpg', ['--batch', '--import'], {
    env: { ...isolated, GNUPGHOME: trusted },
    input: execFileSync('gpg', ['--export', owner.fpr], {
      env: { ...isolated, GNUPGHOME: owner.home }
    }),
    stdio: ['pipe', 'ignore', 'ignore']
  });
after(() => {
  for (const home of [owner?.home, stranger?.home, trusted])
    if (home)
      spawnSync('gpgconf', ['--kill', 'all'], {
        env: { ...isolated, GNUPGHOME: home }
      });
  rmSync(keys, { recursive: true, force: true });
});

/**
 * @param {import('node:test').TestContext} t
 * @param {{home: string, fpr: string} | null} [by] - Who signs main; null for unsigned.
 */
function fixture(t, by = owner) {
  const dir = mkdtempSync(join(tmpdir(), 'hub-autodeploy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (/** @type {string[]} */ ...args) =>
    execFileSync('git', args, {
      cwd: join(dir, 'repo'),
      encoding: 'utf8',
      env: { ...isolated, GNUPGHOME: by?.home ?? trusted }
    });
  execFileSync(
    'git',
    ['init', '-q', '--bare', '-b', 'main', join(dir, 'origin')],
    { env: isolated }
  );
  execFileSync('git', ['clone', '-q', join(dir, 'origin'), join(dir, 'repo')], {
    stdio: 'ignore',
    env: isolated
  });
  mkdirSync(join(dir, 'repo/hub'));
  // The deployed script records its arguments and exits as the test asks.
  writeFileSync(
    join(dir, 'repo/hub/deploy.sh'),
    `echo "deploy $*" >> "$CALLS"
echo "a log line"
if [[ $SYNC_LOCK == held ]]; then echo "sync lock held"; exit 75; fi
if [[ -n $STALE ]]; then
  out=\${BEADS_HOOK_REPORT:-$BEADS_HUB_ROOT}
  echo "$STALE" > "$out/stale-hooks"
  echo "new hook" > "$out/expected-hook"
  exit 75
fi
exit "\${FAKE_STATUS:-0}"`
  );
  git('add', '.');
  const identity = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
  if (by)
    git(
      ...identity,
      '-c',
      'user.signingkey=' + by.fpr,
      'commit',
      '-S',
      '-qm',
      'one'
    );
  else git(...identity, 'commit', '-qm', 'one');
  git('push', '-q', 'origin', 'HEAD:main');
  const sha = git('rev-parse', 'HEAD').trim();
  mkdirSync(join(dir, 'root'));
  writeFileSync(
    join(dir, 'bdh'),
    '#!/bin/sh\necho "bdh $*" >> "$CALLS"\n[ "$1" = create ] && echo hub-new\n[ "$1" = show ] && echo \'[{"status":"open","revision":"123"}]\' \nexit 0\n',
    { mode: 0o755 }
  );
  // The public listener is enabled only when a test says so.
  writeFileSync(
    join(dir, 'systemctl'),
    '#!/bin/sh\n[ "$FAKE_PUBLIC" = enabled ]\n',
    { mode: 0o755 }
  );
  const calls = join(dir, 'calls');
  /** @param {Record<string,string>} [extra] */
  const run = (extra = {}) =>
    spawnSync('bash', [script], {
      encoding: 'utf8',
      env: {
        ...isolated,
        BEADS_HUB_REPO: join(dir, 'repo'),
        BEADS_HUB_ROOT: join(dir, 'root'),
        BEADS_HUB_BDH: join(dir, 'bdh'),
        BEADS_DEPLOY_GNUPGHOME: trusted,
        BEADS_HUB_SYSTEMCTL: join(dir, 'systemctl'),
        CALLS: calls,
        ...extra
      }
    });
  const log = () => {
    const text = existsSync(calls) ? readFileSync(calls, 'utf8') : '';
    rmSync(calls, { force: true });
    return text;
  };
  return { dir, sha, run, log, git };
}

test(
  'deploys main when it moves, and only then (hub-segw.1)',
  { skip: !GPG && 'needs gpg' },
  (t) => {
    const { dir, sha, run, log } = fixture(t);
    assert.equal(run().status, 0);
    assert.equal(log(), `deploy deploy ${sha}\n`);
    // deploy.sh writes this on success.
    writeFileSync(join(dir, 'root/deployed'), sha + '\n');
    assert.equal(run().status, 0);
    assert.equal(log(), '', 'redeployed an unchanged main');
  }
);

test(
  'a merge that changes no runtime file is recorded without a restart (hub-ioq4p)',
  { skip: !GPG && 'needs gpg' },
  (t) => {
    const { dir, sha, run, log, git } = fixture(t);
    writeFileSync(join(dir, 'root/deployed'), sha + '\n');
    const identity = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
    const sign = ['-c', 'user.signingkey=' + owner?.fpr];
    /** @param {string} file */
    const land = (file) => {
      mkdirSync(join(dir, 'repo', file, '..'), { recursive: true });
      writeFileSync(join(dir, 'repo', file), file);
      git('add', '.');
      git(...identity, ...sign, 'commit', '-S', '-qm', file);
      git('push', '-q', 'origin', 'HEAD:main');
      return git('rev-parse', 'HEAD').trim();
    };
    const prose = land('docs/guide.md');
    land('README.md');
    const docsOnly = git('rev-parse', 'HEAD').trim();
    const result = run();
    assert.equal(result.status, 0);
    assert.equal(log(), '', 'restarted the hub for prose: ' + prose);
    assert.equal(
      readFileSync(join(dir, 'root/deployed'), 'utf8'),
      docsOnly + '\n'
    );
    // /join serves docs/client.md, so it is runtime.
    const served = land('docs/client.md');
    assert.equal(run().status, 0);
    assert.equal(log(), `deploy deploy ${served}\n`);
    writeFileSync(join(dir, 'root/deployed'), served + '\n');
    const code = land('hub/tools.js');
    assert.equal(run().status, 0);
    assert.equal(log(), `deploy deploy ${code}\n`);
  }
);

test(
  "keeps the operator's public listener across unattended deploys (hub-cwt1x)",
  { skip: !GPG && 'needs gpg' },
  (t) => {
    const { sha, run, log } = fixture(t);
    assert.equal(run({ FAKE_PUBLIC: 'enabled' }).status, 0);
    assert.equal(log(), `deploy deploy ${sha} --enable-public\n`);
  }
);

test(
  "a deferral names deploy.sh's reason on the unit's own line",
  { skip: !GPG && 'needs gpg' },
  (t) => {
    const { run } = fixture(t);
    const deferred = run({ SYNC_LOCK: 'held' });
    assert.equal(deferred.status, 0);
    assert.match(
      deferred.stdout,
      /^Deferred: sync lock held\. The next run retries\.$/m
    );
  }
);

test(
  'a deferred deploy retries on the next run without filing anything',
  { skip: !GPG && 'needs gpg' },
  (t) => {
    const { sha, run, log } = fixture(t);
    const deferred = run({ FAKE_STATUS: '75' });
    assert.equal(deferred.status, 0);
    assert.match(deferred.stdout, /Deferred/);
    // The first deferral has no marker to read yet, and that is not an error.
    assert.doesNotMatch(deferred.stderr, /No such file/);
    assert.equal(log(), `deploy deploy ${sha}\n`);
    assert.equal(run().status, 0);
    assert.equal(log(), `deploy deploy ${sha}\n`);
  }
);

test(
  'a pending migration opens a gate for the owner, once per commit',
  { skip: !GPG && 'needs gpg' },
  (t) => {
    const { sha, run, log } = fixture(t);
    assert.equal(run({ FAKE_STATUS: '3' }).status, 0);
    const calls = log();
    assert.match(
      calls,
      /bdh create Hub deploy \w{12} waits on a schema migration/
    );
    assert.match(calls, new RegExp(`--external-ref beads-hub:deploy:${sha}`));
    const reason = calls.split(
      'bdh gate create --type=human --blocks hub-new --reason '
    )[1];
    const gate = parseGate(reason).data;
    assert.equal(gate?.kind, 'decision');
    assert.deepEqual(gate.details, [sha]);
    assert.equal(run({ FAKE_STATUS: '3' }).status, 0);
    assert.equal(log(), '', 'a held commit was retried');
  }
);

test(
  'a failed deploy is labelled ops unless the operator routes it',
  { skip: !GPG && 'needs gpg' },
  (t) => {
    const { run, log } = fixture(t);
    assert.equal(run({ FAKE_STATUS: '1' }).status, 1);
    assert.match(
      log(),
      /failed; previous release kept -p 2 -l ops,repo:dibs --external-ref/
    );
  }
);

test(
  'a failed deploy becomes a bead for agents with the log, once per commit',
  { skip: !GPG && 'needs gpg' },
  (t) => {
    const { sha, run, log } = fixture(t);
    assert.equal(
      run({ FAKE_STATUS: '1', BEADS_DEPLOY_FAILURE_LABELS: 'ops,ci-review' })
        .status,
      1
    );
    const calls = log();
    assert.match(
      calls,
      /bdh create Hub auto-deploy of \w{12} failed; previous release kept -p 2 -l ops,ci-review,repo:dibs/
    );
    assert.match(calls, new RegExp(`beads-hub:deploy:${sha}`));
    assert.match(calls, /a log line/);
    assert.doesNotMatch(calls, /gate create/);
    assert.equal(run({ FAKE_STATUS: '1' }).status, 0);
    assert.equal(log(), '', 'a failed commit was retried');
  }
);

test('refuses to deploy while no commit signers are configured', (t) => {
  const { dir, sha, run, log } = fixture(t, null);
  const result = run({ BEADS_DEPLOY_GNUPGHOME: '' });
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /no commit signers are configured\. Set BEADS_DEPLOY_GNUPGHOME/,
    SIGNED
  );
  const calls = log();
  assert.doesNotMatch(calls, /^deploy /m, SIGNED);
  assert.match(
    calls,
    /bdh create Hub auto-deploy is off: no commit signers configured/
  );
  assert.equal(
    readFileSync(join(dir, 'root/autodeploy.held'), 'utf8'),
    sha + '\n'
  );
  assert.equal(run({ BEADS_DEPLOY_GNUPGHOME: '' }).status, 0);
  assert.equal(log(), '', 'a refused commit filed twice');
});

test('refuses an unsigned main', (t) => {
  const { dir, sha, run, log } = fixture(t, null);
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /signature is missing or not from a trusted key/);
  const calls = log();
  assert.doesNotMatch(calls, /^deploy /m, SIGNED);
  assert.match(calls, /bdh create Hub auto-deploy refused unverified commit/);
  assert.equal(
    readFileSync(join(dir, 'root/autodeploy.held'), 'utf8'),
    sha + '\n',
    SIGNED
  );
});

test(
  'refuses a main signed by a key the operator does not trust',
  { skip: !GPG && 'needs gpg' },
  (t) => {
    const { run, log } = fixture(t, stranger);
    assert.equal(run().status, 1);
    assert.doesNotMatch(log(), /^deploy /m, SIGNED);
  }
);

test(
  'refuses signers that others could change',
  { skip: !GPG && 'needs gpg' },
  (t) => {
    const { dir, run, log } = fixture(t);
    const open = join(dir, 'open-keyring');
    mkdirSync(open);
    chmodSync(open, 0o777);
    const result = run({ BEADS_DEPLOY_GNUPGHOME: open });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /writable by others/);
    assert.doesNotMatch(log(), /^deploy /m, SIGNED);
  }
);

test(
  'a deferral that outlasts the limit files one bead with the reason, then a deploy clears it',
  { skip: !GPG && 'needs gpg' },
  (t) => {
    const { dir, sha, run, log } = fixture(t);
    // Seen on 2026-12-14: a stale consumer hook deferred every run for an hour, silently.
    writeFileSync(
      join(dir, 'root/autodeploy.deferred'),
      `${sha} ${Math.floor(Date.now() / 1000) - 7200} \n`
    );
    assert.equal(run({ FAKE_STATUS: '75' }).status, 0);
    const calls = log();
    assert.match(
      calls,
      /bdh create Hub auto-deploy of \w{12} deferred for over 60 minutes/
    );
    assert.match(calls, /a log line/);
    assert.equal(run({ FAKE_STATUS: '75' }).status, 0);
    assert.doesNotMatch(log(), /bdh create/, 'filed once per commit');
    assert.equal(run().status, 0);
    assert.equal(existsSync(join(dir, 'root/autodeploy.deferred')), false);
  }
);

test(
  'a stale consumer hook gets one auto-merging PR per release, then the deploy retries',
  { skip: !GPG && 'needs gpg' },
  (t) => {
    const { dir, sha, run, log } = fixture(t);
    const gh = join(dir, 'gh');
    const generated = {
      number: 12,
      headRefOid: 'previous',
      isCrossRepository: false,
      headRefName: 'beads-hub/cloud-hook-0123456789ab',
      title: 'chore(beads): refresh cloud hook for beads-hub 0123456789ab',
      body: 'Opened by beads-hub auto-deploy: release 0123456789ab'
    };
    const current = {
      ...generated,
      number: 20,
      headRefOid: 'current',
      headRefName: `beads-hub/cloud-hook-${sha.slice(0, 12)}`,
      title: `chore(beads): refresh cloud hook for beads-hub ${sha.slice(0, 12)}`,
      body: `Opened by beads-hub auto-deploy: release ${sha}`
    };
    const open = [
      generated,
      { ...generated, number: 13, isCrossRepository: true },
      { ...generated, number: 14, body: 'manual' },
      { ...generated, number: 15, headRefName: 'feature' },
      { ...generated, number: 20 },
      { ...generated, number: 21 }
    ];
    writeFileSync(
      gh,
      `#!/bin/bash
echo "gh $*" >> "$CALLS"
case "$1 $2" in
  "pr list")
    if [[ $* == *"--base main --state open --author @me"* ]]; then
      if [[ -e $GH_STATE/created ]]; then echo '${JSON.stringify([current])}'
      else echo '${JSON.stringify(open)}'; fi
    elif [[ -e $GH_STATE/created ]]; then echo 1; else echo 0; fi ;;
  "pr view")
    echo '{"state":"OPEN","isDraft":false,"isCrossRepository":false,"autoMergeRequest":{"mergeMethod":"SQUASH"},"baseRefName":"main","headRefOid":"current","reviewDecision":"","files":[{"path":".claude/hooks/beads-cloud.py"}],"mergeStateStatus":"'"$MERGE_STATE"'","statusCheckRollup":[{"name":"validation","conclusion":"SUCCESS"}]}' ;;
  "api repos/org/app/rules/branches/main") echo '[]' ;;
  "api repos/org/app/branches/main/protection/required_status_checks") echo '{"contexts":["validation"]}' ;;
  "pr create") touch "$GH_STATE/created"; echo https://github.com/org/app/pull/20 ;;
  "api repos/org/app/git/ref/heads/main") echo basesha ;;
  "api repos/org/app/contents/.claude/hooks/beads-cloud.py?ref=current") echo "new hook" | git hash-object --stdin ;;
  "api repos/org/app/contents/.claude/hooks/beads-cloud.py?ref="*) echo oldsha ;;
esac
`,
      { mode: 0o755 }
    );
    const extra = {
      STALE: 'org/app',
      BEADS_HUB_GH: gh,
      GH_STATE: dir,
      OPS_CONFIG: join(dir, 'ops.json'),
      MERGE_STATE: 'BLOCKED'
    };
    const first = run(extra);
    assert.equal(first.status, 0, first.stderr);
    const calls = log();
    assert.deepEqual(calls.match(/gh pr close .*/g), [
      'gh pr close -R org/app 12'
    ]);
    const branch = `beads-hub/cloud-hook-${sha.slice(0, 12)}`;
    assert.match(
      calls,
      new RegExp(
        `gh api -X POST repos/org/app/git/refs -f ref=refs/heads/${branch} -f sha=basesha`
      )
    );
    assert.match(
      calls,
      /gh api -X PUT repos\/org\/app\/contents\/\.claude\/hooks\/beads-cloud\.py .*-f sha=oldsha/
    );
    assert.match(
      calls,
      new RegExp(`content=${Buffer.from('new hook\n').toString('base64')}`)
    );
    assert.match(
      calls,
      new RegExp(`gh pr merge -R org/app ${branch} --auto --squash`)
    );
    assert.doesNotMatch(calls, /bdh create/);
    const retry = run(extra);
    assert.equal(retry.status, 0, retry.stderr);
    assert.match(retry.stdout, /org\/app#20/);
    assert.doesNotMatch(log(), /pr (create|merge)/);
    const green = run({ ...extra, MERGE_STATE: 'CLEAN' });
    assert.equal(green.status, 0, green.stderr);
    assert.deepEqual(log().match(/gh pr (create|merge) .*/g), [
      'gh pr merge 20 -R org/app --squash --match-head-commit current'
    ]);
  }
);

test(
  'a second release deferred on the sync lock cannot reuse earlier consumer mismatches',
  { skip: !GPG && 'needs gpg' },
  (t) => {
    const { dir, run, log, git, sha } = fixture(t);
    const short = sha.slice(0, 12);
    const gh = join(dir, 'gh');
    writeFileSync(
      gh,
      `#!/bin/bash
echo "gh $*" >> "$CALLS"
case "$1 $2" in
  "pr list")
    if [[ $* == *"--head"* ]]; then echo 0
    elif [[ $RETRY == yes && $4 == org/app ]]; then
      echo '[{"number":10,"isCrossRepository":false,"headRefName":"beads-hub/cloud-hook-${short}","headRefOid":"pending","title":"chore(beads): refresh cloud hook for beads-hub ${short}","body":"Opened by beads-hub auto-deploy: release ${sha}"}]'
    else echo '[]'; fi ;;
  "pr view") echo '{"state":"OPEN","isDraft":true,"autoMergeRequest":null}' ;;
  "pr create") echo https://github.com/org/app/pull/10 ;;
  "api "*/git/ref/heads/main) echo base ;;
  "api "*contents*)
    if [[ $RETRY == yes && ( $2 == *ref=pending || $2 == repos/org/hub/* ) ]]; then
      echo "new hook" | git hash-object --stdin
    else echo oldsha; fi ;;
esac
`,
      { mode: 0o755 }
    );
    const extra = { BEADS_HUB_GH: gh, STALE: 'org/app\norg/hub' };
    assert.equal(run(extra).status, 0);
    assert.equal(log().match(/^gh pr create /gm)?.length, 2);
    // App's PR is still running checks. Hub's has merged.
    git(
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      '-c',
      'user.signingkey=' + owner?.fpr,
      'commit',
      '-S',
      '--allow-empty',
      '-qm',
      'next'
    );
    git('push', '-q', 'origin', 'HEAD:main');
    const second = run({ ...extra, SYNC_LOCK: 'held' });
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /sync lock held/);
    assert.doesNotMatch(log(), /^gh /m);
    // A fresh comparison can race a merge on main or find a matching PR.
    assert.equal(run({ ...extra, RETRY: 'yes' }).status, 0);
    const retry = log();
    assert.match(retry, /ref=pending/);
    assert.match(retry, /repos\/org\/hub\/contents/);
    assert.doesNotMatch(retry, /gh (api -X|pr (create|close|merge))/);
  }
);

test(
  'one owner per condition: reuse the incident until verified recovery',
  { skip: !GPG && 'needs gpg' },
  (t) => {
    const { dir, run, log, git } = fixture(t);
    const missing = { BEADS_DEPLOY_GNUPGHOME: '' };
    assert.equal(run(missing).status, 1);
    assert.match(log(), /bdh create/);
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.test',
      '-c',
      'user.signingkey=' + owner?.fpr,
      'commit',
      '-S',
      '--allow-empty',
      '-qm',
      'next'
    );
    git('push', '-q', 'origin', 'HEAD:main');
    assert.equal(run(missing).status, 1);
    const second = log();
    assert.match(second, /bdh update hub-new/);
    assert.doesNotMatch(second, /bdh create/);
    rmSync(join(dir, 'root/autodeploy.held'));
    assert.equal(run().status, 0);
    assert.match(
      log(),
      /bdh close hub-new --if-revision 123 --reason Verified hub deployment/
    );
  }
);
