import { createHash, createPrivateKey } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import process from 'node:process';
import { approvalMode, renderInstaller } from '../hub/enroll.js';
import { certifyInstaller, publicPin } from '../hub/installer-proof.js';

/** @param {string} bytes */
function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

// The hub renders the installer for its own approval mode, so the release
// pins that rendering. Usage: refresh-installer.js [enroll.json]
const enroll = process.argv[2];
const approval = enroll
  ? approvalMode(JSON.parse(await readFile(enroll, 'utf8')))
  : 'tailscale';
// deploy.sh refuses a prepared release whose mode no longer matches.
await writeFile('installer.approval', approval + '\n');

// Only stamp a fresh release. The consumer verifies setup separately.
const setup = new URL('beads-agent-setup.js', import.meta.url);
const template = await readFile(setup, 'utf8');
const placeholder = 'digest = "' + '0'.repeat(64) + '"';
if (template.split(placeholder).length !== 2)
  throw new Error(
    'Expected one zero installer pin. Restore the template and stamp only a fresh release.'
  );
const keyPath = process.argv[3];
const signer = keyPath ? createPrivateKey(await readFile(keyPath)) : undefined;
if (signer && process.argv[4] !== '--stage') {
  const marker = "const installerKey = '';";
  if (template.split(marker).length !== 2)
    throw new Error('Missing installer key placeholder.');
  await writeFile(
    setup,
    template.replace(marker, `const installerKey = '${publicPin(signer)}';`)
  );
} else {
  const canonical = (await renderInstaller(undefined, approval)).replace(
    /[a-f0-9]{64} {2}beads-agent-setup\.js/,
    '0'.repeat(64) + '  beads-agent-setup.js'
  );
  await writeFile(
    setup,
    template.replace(placeholder, `digest = "${digest(canonical)}"`)
  );
}
// Exact post-stamp bytes for the live endpoint check and manual installs.
const checksum = digest(await renderInstaller(undefined, approval));
if (signer) {
  await writeFile(
    'installer-proof.json',
    JSON.stringify(certifyInstaller(signer, checksum)),
    { mode: 0o600, flag: 'wx' }
  );
}
console.log(checksum);
