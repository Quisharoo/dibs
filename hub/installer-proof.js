import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify
} from 'node:crypto';
import { readFileSync } from 'node:fs';

/** @param {import('node:crypto').KeyObject} key */
export function publicPin(key) {
  if (key.asymmetricKeyType !== 'ed25519')
    throw new Error('Expected an Ed25519 installer signing key.');
  return createPublicKey(key)
    .export({ format: 'der', type: 'spki' })
    .toString('base64');
}

/**
 * The deploy key authorizes exactly one installer and one challenge key.
 * The listener can prove freshness without authority to change those bytes.
 *
 * @param {import('node:crypto').KeyObject} signer
 * @param {string} digest
 */
export function certifyInstaller(signer, digest) {
  const { privateKey } = generateKeyPairSync('ed25519');
  const certificate =
    'dibs-installer-v1:' + digest + ':' + publicPin(privateKey);
  return {
    signer: publicPin(signer),
    digest,
    signature: sign(null, Buffer.from(certificate), signer).toString('base64'),
    challengeKey: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
  };
}

/** @param {URL} file */
export function installerProof(file) {
  const { signer, digest, signature, challengeKey } = JSON.parse(
    readFileSync(file, 'utf8')
  );
  const key = createPrivateKey(challengeKey);
  const witness = publicPin(key);
  const certificate = 'dibs-installer-v1:' + digest + ':' + witness;
  if (
    !verify(
      null,
      Buffer.from(certificate),
      {
        key: Buffer.from(signer, 'base64'),
        format: 'der',
        type: 'spki'
      },
      Buffer.from(signature, 'base64')
    )
  )
    throw new Error('Invalid installer certificate.');
  return {
    signer,
    digest,
    /** @param {string} nonce */
    answer(nonce) {
      return {
        witness,
        signature,
        proof: sign(
          null,
          Buffer.from('dibs-challenge-v1:' + nonce),
          key
        ).toString('base64')
      };
    }
  };
}
