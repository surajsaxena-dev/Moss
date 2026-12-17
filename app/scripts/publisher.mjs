/**
 * The publisher keys of Moss, for the tamper lock of Moss.app.
 *
 * The private keys stay in one file outside the repo: ~/.config/moss/publisher.key (mode 0600),
 * two PKCS#8 PEM blocks, an Ed25519 key and an ML-DSA-65 key (FIPS 204). It is the same file, read
 * the same way, as desktop/scripts/harden.mjs reads it. Nothing here prints, logs or copies a
 * private key. Only the public halves leave this module.
 *
 * Its users:
 * - seal.mjs signs the list of files with the private keys (after `tauri build`), and update.mjs
 *   signs the update file of a release;
 * - app/build.rs runs `node publisher.mjs --rust-keys <file>` to get the PUBLIC keys as Rust
 *   source. The binary holds them, and checks the list and each update with them.
 *
 * `node publisher.mjs --new [file]` (pnpm app:keys) makes the key file once. It never replaces a
 * file that is there: each Moss that you shipped trusts only the keys that it was built with, so
 * a new key would stop its updates. `--fingerprints [file]` prints the SHA-256 of the public keys.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const KEY_FILE = join(homedir(), '.config', 'moss', 'publisher.key');

const PEM = /-----BEGIN PRIVATE KEY-----[\s\S]+?-----END PRIVATE KEY-----/g;

/** The DER prefix of an Ed25519 SubjectPublicKeyInfo, then the 32 bytes of the key. */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
/** The DER prefix of an ML-DSA-65 SubjectPublicKeyInfo (OID 2.16.840.1.101.3.4.3.18), then 1952 bytes. */
const MLDSA65_SPKI_PREFIX = Buffer.from('308207b2300b0609608648016503040312038207a100', 'hex');
export const ED25519_PUBLIC_BYTES = 32;
export const MLDSA65_PUBLIC_BYTES = 1952;

/**
 * Read the two private keys of a key file, as harden.mjs does (Rumi's readKeys): the first
 * Ed25519 block and the first ML-DSA-65 block. A file with only one of them is an error.
 * @param {string} [file]
 */
export function readPublisherKeys(file = process.env.MOSS_PUBLISHER_KEY || KEY_FILE) {
  if (!existsSync(file)) throw new Error(`The publisher keys of Moss are not in ${file}.`);
  let ed25519 = null;
  let mldsa65 = null;
  for (const block of readFileSync(file, 'utf8').match(PEM) ?? []) {
    const key = createPrivateKey(block);
    if (key.asymmetricKeyType === 'ed25519' && !ed25519) ed25519 = key;
    else if (key.asymmetricKeyType === 'ml-dsa-65' && !mldsa65) mldsa65 = key;
  }
  if (!ed25519) throw new Error(`The key file ${file} has no Ed25519 key.`);
  if (!mldsa65)
    throw new Error(
      `The key file ${file} has no ML-DSA-65 key. Add one (a second PKCS#8 PEM block) before a release.`,
    );
  return { ed25519, mldsa65 };
}

/** The raw public key (32 bytes) of an Ed25519 private key. */
export function ed25519PublicBytes(privateKey) {
  const der = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  if (
    der.length !== ED25519_SPKI_PREFIX.length + ED25519_PUBLIC_BYTES ||
    !der.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)
  )
    throw new Error('The Ed25519 public key has an unexpected form.');
  return der.subarray(ED25519_SPKI_PREFIX.length);
}

/** The raw public key (1952 bytes) of an ML-DSA-65 private key. */
export function mldsa65PublicBytes(privateKey) {
  const der = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  if (
    der.length !== MLDSA65_SPKI_PREFIX.length + MLDSA65_PUBLIC_BYTES ||
    !der.subarray(0, MLDSA65_SPKI_PREFIX.length).equals(MLDSA65_SPKI_PREFIX)
  )
    throw new Error('The ML-DSA-65 public key has an unexpected form.');
  return der.subarray(MLDSA65_SPKI_PREFIX.length);
}

/** The public halves of the keys: raw bytes. */
export function publicKeys(keys) {
  return {
    ed25519: ed25519PublicBytes(keys.ed25519),
    mldsa65: mldsa65PublicBytes(keys.mldsa65),
  };
}

/** The SHA-256 of each public key, in hex: what you compare to know a key file. */
export function fingerprints(keys) {
  const pub = publicKeys(keys);
  const sum = (b) => createHash('sha256').update(b).digest('hex');
  return { ed25519: sum(pub.ed25519), mldsa65: sum(pub.mldsa65) };
}

/**
 * Make a new key file: an Ed25519 key and an ML-DSA-65 key, two PKCS#8 PEM blocks, mode 0600 in a
 * folder of mode 0700. A file that is there stays as it is, and this throws.
 * @param {string} file
 */
export function makeKeyFile(file) {
  const path = resolve(file);
  if (existsSync(path))
    throw new Error(
      `A key file is already there: ${path}. Moss never replaces it: each Moss that you shipped trusts only its keys, so a new key would stop their updates.`,
    );
  const folder = dirname(path);
  const made = !existsSync(folder);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (made) chmodSync(folder, 0o700);
  const pem = (key) => String(key.export({ format: 'pem', type: 'pkcs8' }));
  const text =
    pem(generateKeyPairSync('ed25519').privateKey) +
    pem(generateKeyPairSync('ml-dsa-65').privateKey);
  // "wx": never over a file that came meanwhile.
  writeFileSync(path, text, { mode: 0o600, flag: 'wx' });
  return fingerprints(readPublisherKeys(path));
}

const rustBytes = (buf) => `&[${[...buf].map((b) => `0x${b.toString(16).padStart(2, '0')}`).join(', ')}]`;

/** Rust source with the two public keys (for build.rs: it writes this into OUT_DIR). */
export function rustSource(pub) {
  return `// The public keys of the publisher of Moss. Made by app/scripts/publisher.mjs at build time.
pub const ED25519_PUBLIC: &[u8] = ${rustBytes(pub.ed25519)};
pub const MLDSA65_PUBLIC: &[u8] = ${rustBytes(pub.mldsa65)};
`;
}

const USAGE = `usage:
  node publisher.mjs --new [file]           make the key file (default ${KEY_FILE})
  node publisher.mjs --fingerprints [file]  the SHA-256 of its public keys
  node publisher.mjs --rust-keys <output>   the public keys as Rust source (for build.rs)
`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [flag, arg] = process.argv.slice(2);
  const keyFile = arg || process.env.MOSS_PUBLISHER_KEY || KEY_FILE;
  try {
    if (flag === '--rust-keys' && arg) {
      writeFileSync(arg, rustSource(publicKeys(readPublisherKeys())));
    } else if (flag === '--new') {
      const f = makeKeyFile(keyFile);
      process.stdout.write(
        `Made the publisher keys of Moss in ${resolve(keyFile)} (mode 0600): Ed25519 and ML-DSA-65.
Public key fingerprints (SHA-256):
  ed25519    ${f.ed25519}
  ml-dsa-65  ${f.mldsa65}
Keep a copy of the file somewhere safe and offline, such as a password manager or an encrypted disk.
Without it no update that you sign reaches the Moss that you shipped. Never put it in the repo.
`,
      );
    } else if (flag === '--fingerprints') {
      const f = fingerprints(readPublisherKeys(keyFile));
      process.stdout.write(`ed25519    ${f.ed25519}\nml-dsa-65  ${f.mldsa65}\n`);
    } else {
      process.stderr.write(USAGE);
      process.exit(2);
    }
  } catch (error) {
    // The message names the file, never a key.
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}
