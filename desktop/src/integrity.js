/**
 * The tamper lock of Moss Desktop (the hardened build).
 *
 * The build lists each file of the app (each file in Contents: Info.plist,
 * MacOS, Frameworks and Resources) with its SHA-256 and each link with its
 * target, in integrity/manifest.json. The publisher keys of Moss sign the
 * list twice: Ed25519, and ML-DSA-65, which is quantum-safe. The app holds
 * the two public keys in its main code.
 *
 * The list leaves out three things:
 * - the code signature of the app (Contents/_CodeSignature): the build signs
 *   the app again after it writes the list, to put the list into the signature;
 * - the signature part of the main program (Contents/MacOS): the same last
 *   signature changes it. The list has the bytes before it (codePart);
 * - the .DS_Store files of the Finder. codesign leaves them out too. A
 *   folder or a link with this name stays in the list.
 * codesign covers these parts. The links in the frameworks (Versions/Current)
 * are links in the list, with their targets.
 *
 * At each start, before the kernel starts and before a window loads:
 * 1. Electron checks the Ed25519 signature and the SHA-256 of the official
 *    Node.js of the app. (Electron has no ML-DSA.)
 * 2. That Node.js (OpenSSL 3.5) checks both signatures, each file, each
 *    link, and that no other file is there. It starts with a clean
 *    environment and no options.
 * A file that changed, a new file, a lost file or a bad signature stops the app.
 */
import { spawn } from 'node:child_process';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { closeSync, openSync, readFileSync, readSync } from 'node:fs';
import { join } from 'node:path';

export const MANIFEST = join('integrity', 'manifest.json');
export const SIGNATURES = join('integrity', 'manifest.sig');

// The four functions below also run as the program of the check (checkProgram): they use no
// import and no name from outside.

/**
 * True for a place in Contents that the list leaves out.
 * @param {string} rel the path in Contents, with "/"
 * @param {boolean} isFile true for a file (not a folder and not a link)
 */
export function leftOut(rel, isFile) {
  if (rel === '_CodeSignature' || rel === 'Resources/integrity') return true;
  return isFile && (rel === '.DS_Store' || rel.endsWith('/.DS_Store'));
}

/**
 * True for the main program of the app: the list has its code part (codePart).
 * @param {string} rel
 */
export function checkedByCode(rel) {
  return /^MacOS\/[^/]+$/.test(rel);
}

/**
 * The code part of a program: the bytes before its code signature, with the
 * two sizes that a new signature can change set to zero (the size of the
 * signature, and the size of the __LINKEDIT segment). This works for a
 * 64-bit Mach-O with one architecture. Other data stays as it is.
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
 * The SHA-256 of a file and the number of bytes that it checks: the code
 * part of the main program, or all bytes in parts of 1 MiB.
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

/**
 * The program of the check, with no folder and no keys: the four functions
 * above and the walk over the files. It reads CONTENTS and KEYS.
 *
 * The build makes this text in plain Node.js and puts it into the app
 * (BUILD.checkProgram). At run time the main code of the app is minified V8
 * bytecode with no source, so the text of its own functions is not there:
 * the app must never call checkProgram itself.
 */
export function checkProgram() {
  return `
${leftOut.toString()}
${checkedByCode.toString()}
${codePart.toString()}
${fileDigest.toString()}
const fail = (why) => { process.stdout.write('damaged: ' + why + '\\n'); process.exit(1); };
const res = join(CONTENTS, 'Resources');
const data = readFileSync(join(res, ${JSON.stringify(MANIFEST)}));
const sig = JSON.parse(readFileSync(join(res, ${JSON.stringify(SIGNATURES)}), 'utf8'));
if (!verify(null, data, createPublicKey(KEYS.ed25519), Buffer.from(sig.ed25519, 'base64')))
  fail('the Ed25519 signature of the list of files is wrong');
if (!verify(null, data, createPublicKey(KEYS.mldsa65), Buffer.from(sig.mldsa65, 'base64')))
  fail('the ML-DSA-65 signature of the list of files is wrong');
const m = JSON.parse(data.toString('utf8'));
const files = new Map(m.files.map((f) => [f.path, f]));
const links = new Map(m.links.map((l) => [l.path, l.target]));
let count = 0;
const seen = new Set();
const check = (rel) => {
  const abs = rel === '' ? CONTENTS : join(CONTENTS, rel);
  const s = lstatSync(abs);
  if (rel !== '' && leftOut(rel, s.isFile())) return;
  if (s.isSymbolicLink()) {
    if (links.get(rel) !== readlinkSync(abs)) fail('a link is new or changed: ' + rel);
    seen.add(rel);
    return;
  }
  if (s.isDirectory()) {
    for (const name of readdirSync(abs)) check(rel === '' ? name : rel + '/' + name);
    return;
  }
  const f = files.get(rel);
  if (!f || !s.isFile()) fail('a file is new: ' + rel);
  const byCode = checkedByCode(rel);
  if (!byCode && f.size !== s.size) fail('a file changed: ' + rel);
  const d = fileDigest(abs, byCode);
  if (d.size !== f.size || d.sha256 !== f.sha256) fail('a file changed: ' + rel);
  seen.add(rel);
  count++;
};
check('');
for (const p of [...files.keys(), ...links.keys()]) if (!seen.has(p)) fail('a file is not there: ' + p);
process.stdout.write('ok ' + count + ' files\\n');
`;
}

/**
 * The checks of each file, as the source of a module for the official Node.js.
 * The same program runs at the build (a check of the new app) and at each start.
 * @param {string} contents the Contents folder of the app
 * @param {{ ed25519: string, mldsa65: string }} keys the public keys (PEM)
 * @param {string} [program] the program of the build (BUILD.checkProgram); only the build and the
 *   tests may leave it out
 */
export function checkSource(contents, keys, program = checkProgram()) {
  return `
import { createHash, createPublicKey, verify } from 'node:crypto';
import { closeSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync } from 'node:fs';
import { join } from 'node:path';
const CONTENTS = ${JSON.stringify(contents)};
const KEYS = ${JSON.stringify(keys)};
${program}`;
}

/**
 * Check the app at the start. Resolves with { ok, why, ms }.
 * @param {{ contents: string, node: string, keys: { ed25519: string, mldsa65: string }, program: string }} o
 */
/**
 * Why the check stopped with no answer: the signal, or the first line of its
 * error (the name of the error and its message, never the source).
 * @param {{ code: number | null, signal?: string | null, errors: string }} out
 */
export function stoppedWhy(out) {
  if (out.signal) return `the check stopped (${out.signal})`;
  const first = out.errors
    .split('\n')
    .map((l) => l.trim())
    .find((l) => /^[A-Z][A-Za-z]*(Error|Exception)\b/.test(l));
  return first ? `the check stopped (${first.slice(0, 160)})` : 'the check did not end';
}

export async function checkApp(o) {
  const started = Date.now();
  const res = join(o.contents, 'Resources');
  // 1. Electron: the Ed25519 signature, and the Node.js that runs the full check.
  try {
    const data = readFileSync(join(res, MANIFEST));
    const sig = JSON.parse(readFileSync(join(res, SIGNATURES), 'utf8'));
    if (!verify(null, data, createPublicKey(o.keys.ed25519), Buffer.from(sig.ed25519, 'base64')))
      return {
        ok: false,
        why: 'the signature of the list of files is wrong',
        ms: Date.now() - started,
      };
    const manifest = JSON.parse(data.toString('utf8'));
    const rel = `Resources/${o.node.slice(res.length + 1)}`;
    const entry = manifest.files.find((f) => f.path === rel);
    const hash = createHash('sha256').update(readFileSync(o.node)).digest('hex');
    if (!entry || entry.sha256 !== hash)
      return { ok: false, why: 'the Node.js of the app changed', ms: Date.now() - started };
  } catch (error) {
    return {
      ok: false,
      why: `the list of files does not read (${error.message})`,
      ms: Date.now() - started,
    };
  }
  // 2. The official Node.js: both signatures, each file and each link.
  if (typeof o.program !== 'string' || o.program.length === 0)
    return { ok: false, why: 'the app has no program for its check', ms: Date.now() - started };
  const out = await new Promise((resolve) => {
    const child = spawn(o.node, ['--input-type=module', '-'], {
      env: { PATH: '/usr/bin:/bin' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let text = '';
    let errors = '';
    child.stdout.on('data', (d) => {
      text += d;
    });
    child.stderr.on('data', (d) => {
      if (errors.length < 4096) errors += d;
    });
    child.on('error', (e) => resolve({ code: 1, text: `damaged: ${e.message}`, errors }));
    child.on('close', (code, signal) => resolve({ code, signal, text, errors }));
    child.stdin.end(checkSource(o.contents, o.keys, o.program));
  });
  const line = out.text.trim().split('\n').at(-1) ?? '';
  if (out.code === 0 && line.startsWith('ok '))
    return { ok: true, why: line, ms: Date.now() - started };
  return {
    ok: false,
    why: line.replace(/^damaged: /, '') || stoppedWhy(out),
    ms: Date.now() - started,
  };
}
