/**
 * The list of files of the tamper lock of Moss.app (spec "moss.seal/1"), and its rules.
 *
 * The seal lists each file in Contents with its SHA-256, and each link with its target. The
 * publisher keys sign the list twice (Ed25519 and ML-DSA-65). The app holds the two public keys
 * in its binary and checks itself at each start (app/src/seal/). These rules are the same in
 * app/src/seal/, and a test (app/tests/seal.rs) runs both on the same bundles.
 *
 * What the list leaves out (the same three things as the old Electron app, a little stricter):
 * - the code signature of the app: the folder Contents/_CodeSignature. The build signs the app
 *   again after it writes the list, to put the list into the signature;
 * - the list and its signatures: the two files Contents/Resources/integrity/manifest.json and
 *   manifest.sig. Any other file in that folder is a new file, and stops the app;
 * - the .DS_Store files of the Finder. codesign leaves them out too. A folder or a link with
 *   this name stays in the list.
 * The signature part of the main program (Contents/MacOS/<name>) is not in the list either: the
 * list has the bytes before it, with the sizes that a new signature changes set to zero.
 */
import { createHash, createPublicKey, sign, verify } from 'node:crypto';
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

export const SPEC = 'moss.seal/1';
export const SEAL_DIR = join('Resources', 'integrity');
export const MANIFEST = join(SEAL_DIR, 'manifest.json');
export const SIGNATURES = join(SEAL_DIR, 'manifest.sig');

/**
 * True for a place in Contents that the list leaves out.
 * @param {string} rel the path in Contents, with "/"
 * @param {'file' | 'dir' | 'link'} kind
 */
export function leftOut(rel, kind) {
  if (rel === '_CodeSignature') return kind === 'dir';
  if (kind !== 'file') return false;
  return (
    rel === 'Resources/integrity/manifest.json' ||
    rel === 'Resources/integrity/manifest.sig' ||
    rel === '.DS_Store' ||
    rel.endsWith('/.DS_Store')
  );
}

/**
 * True for the main program of the app: the list has its code part (codePart).
 * @param {string} rel
 */
export function checkedByCode(rel) {
  return /^MacOS\/[^/]+$/.test(rel);
}

/**
 * The code part of a program: the bytes before its code signature, with the three sizes that a
 * new signature can change set to zero (the size of the signature, and the sizes of the
 * __LINKEDIT segment in memory and in the file). This works for a 64-bit Mach-O with one
 * architecture. Other data stays as it is.
 * @param {Buffer} data
 * @returns {Buffer}
 */
export function codePart(data) {
  if (data.length < 32 || data.readUInt32LE(0) !== 0xfeedfacf) return data;
  const count = data.readUInt32LE(16);
  let signature = -1;
  const linkedit = [];
  let at = 32;
  for (let i = 0; i < count; i++) {
    if (at + 8 > data.length) return data;
    const cmd = data.readUInt32LE(at);
    const size = data.readUInt32LE(at + 4);
    if (size < 8) return data;
    if (cmd === 0x1d && at + 16 <= data.length) signature = at;
    if (
      cmd === 0x19 &&
      at + 56 <= data.length &&
      data.toString('latin1', at + 8, at + 24).replace(/\0+$/, '') === '__LINKEDIT'
    )
      linkedit.push(at);
    at += size;
  }
  if (signature < 0) return data;
  const end = data.readUInt32LE(signature + 8);
  if (end < at || end > data.length) return data;
  const out = Buffer.from(data.subarray(0, end));
  out.writeUInt32LE(0, signature + 12);
  for (const segment of linkedit) {
    out.writeBigUInt64LE(0n, segment + 32);
    out.writeBigUInt64LE(0n, segment + 48);
  }
  return out;
}

/**
 * The SHA-256 of a file and the number of bytes that it checks: the code part of the main
 * program, or all bytes in parts of 1 MiB.
 * @param {string} abs
 * @param {boolean} byCode
 * @returns {{ size: number, sha256: string }}
 */
export function fileDigest(abs, byCode) {
  const hash = createHash('sha256');
  if (byCode) {
    const part = codePart(readFileSync(abs));
    return { size: part.length, sha256: hash.update(part).digest('hex') };
  }
  const fd = openSync(abs, 'r');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let size = 0;
  try {
    for (let n = readSync(fd, buffer, 0, buffer.length, null); n > 0; ) {
      hash.update(buffer.subarray(0, n));
      size += n;
      n = readSync(fd, buffer, 0, buffer.length, null);
    }
  } finally {
    closeSync(fd);
  }
  return { size, sha256: hash.digest('hex') };
}

const kindOf = (s) =>
  s.isSymbolicLink() ? 'link' : s.isDirectory() ? 'dir' : s.isFile() ? 'file' : 'other';

/**
 * Walk Contents with the rules above. Calls `onFile(rel, abs, size)` and `onLink(rel, target)`
 * in the order of the sorted names.
 */
function walk(contents, onFile, onLink) {
  const visit = (rel) => {
    const abs = rel === '' ? contents : join(contents, rel);
    const s = lstatSync(abs);
    const kind = kindOf(s);
    if (rel !== '' && leftOut(rel, kind)) return;
    if (kind === 'link') onLink(rel, readlinkSync(abs));
    else if (kind === 'dir') {
      for (const name of readdirSync(abs).sort()) visit(rel === '' ? name : `${rel}/${name}`);
    } else if (kind === 'file') onFile(rel, abs, s.size);
    else throw new Error(`The app has an entry that is not a file, a folder or a link: ${rel}`);
  };
  visit('');
}

/**
 * List each file and each link in Contents.
 * @returns {{ files: { path: string, size: number, sha256: string }[], links: { path: string, target: string }[] }}
 */
export function listContents(contents) {
  const files = [];
  const links = [];
  walk(
    contents,
    (rel, abs) => files.push({ path: rel, ...fileDigest(abs, checkedByCode(rel)) }),
    (rel, target) => links.push({ path: rel, target }),
  );
  return { files, links };
}

/**
 * Write the list into Contents/Resources/integrity and sign it with both keys.
 * @param {string} contents
 * @param {{ ed25519: import('node:crypto').KeyObject, mldsa65: import('node:crypto').KeyObject }} keys private keys
 * @param {string} version
 */
export function writeSeal(contents, keys, version) {
  const { files, links } = listContents(contents);
  const data = Buffer.from(
    `${JSON.stringify({ spec: SPEC, app: 'Moss', version, created: new Date().toISOString(), files, links })}\n`,
  );
  mkdirSync(join(contents, SEAL_DIR), { recursive: true });
  writeFileSync(join(contents, MANIFEST), data);
  writeFileSync(
    join(contents, SIGNATURES),
    `${JSON.stringify({
      ed25519: sign(null, data, keys.ed25519).toString('hex'),
      mldsa65: sign(null, data, keys.mldsa65).toString('hex'),
    })}\n`,
  );
  return { files: files.length, links: links.length };
}

/**
 * Check Contents against its seal, the second implementation of the check of the app. It throws
 * an Error with the reason on the first problem, and returns the counts when all is well.
 * @param {string} contents
 * @param {{ ed25519: import('node:crypto').KeyObject, mldsa65: import('node:crypto').KeyObject }} keys private or public keys
 */
export function verifySeal(contents, keys) {
  const data = readFileSync(join(contents, MANIFEST));
  const sig = JSON.parse(readFileSync(join(contents, SIGNATURES), 'utf8'));
  if (!verify(null, data, createPublicKey(keys.ed25519), Buffer.from(sig.ed25519, 'hex')))
    throw new Error('the Ed25519 signature of the list of files is wrong');
  if (!verify(null, data, createPublicKey(keys.mldsa65), Buffer.from(sig.mldsa65, 'hex')))
    throw new Error('the ML-DSA-65 signature of the list of files is wrong');
  const manifest = JSON.parse(data.toString('utf8'));
  if (manifest.spec !== SPEC) throw new Error('the list of files has another spec');
  const files = new Map(manifest.files.map((f) => [f.path, f]));
  const links = new Map(manifest.links.map((l) => [l.path, l.target]));
  const seen = new Set();
  walk(
    contents,
    (rel, abs, size) => {
      const f = files.get(rel);
      if (!f) throw new Error(`a file is new: ${rel}`);
      const byCode = checkedByCode(rel);
      if (!byCode && f.size !== size) throw new Error(`a file changed: ${rel}`);
      const d = fileDigest(abs, byCode);
      if (d.size !== f.size || d.sha256 !== f.sha256) throw new Error(`a file changed: ${rel}`);
      seen.add(rel);
    },
    (rel, target) => {
      if (links.get(rel) !== target) throw new Error(`a link is new or changed: ${rel}`);
      seen.add(rel);
    },
  );
  for (const p of [...files.keys(), ...links.keys()])
    if (!seen.has(p)) throw new Error(`a file is not there: ${p}`);
  return { files: files.size, links: links.size };
}
