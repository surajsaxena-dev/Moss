/**
 * The protections of the hardened build, with no Electron: the tamper lock
 * (a signed list of all files in Contents, checked with Ed25519 and
 * ML-DSA-65), the key of the seal in two parts, and the clean environment of
 * the check.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createPublicKey, generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { buildSettings, keyParts, writeManifest } from '../scripts/harden.mjs';
import {
  checkApp,
  checkProgram,
  checkSource,
  codePart,
  MANIFEST,
  stoppedWhy,
} from '../src/integrity.js';

const pem = (k) => String(createPublicKey(k).export({ type: 'spki', format: 'pem' }));

/**
 * A small 64-bit Mach-O with a code signature: a header, the segment
 * __LINKEDIT, the command LC_CODE_SIGNATURE, code, and the signature at the end.
 * @param {number} signatureSize
 * @param {number} fill the byte of the signature
 */
function machO(signatureSize = 64, fill = 0xaa) {
  const code = 32 + 72 + 16 + 40;
  const b = Buffer.alloc(code + signatureSize);
  b.writeUInt32LE(0xfeedfacf, 0);
  b.writeUInt32LE(2, 16);
  b.writeUInt32LE(72 + 16, 20);
  // LC_SEGMENT_64 __LINKEDIT, with its sizes.
  b.writeUInt32LE(0x19, 32);
  b.writeUInt32LE(72, 36);
  b.write('__LINKEDIT', 40, 'latin1');
  b.writeBigUInt64LE(BigInt(signatureSize + 40), 64);
  b.writeBigUInt64LE(BigInt(signatureSize + 40), 80);
  // LC_CODE_SIGNATURE: where the signature starts, and its size.
  b.writeUInt32LE(0x1d, 104);
  b.writeUInt32LE(16, 108);
  b.writeUInt32LE(code, 112);
  b.writeUInt32LE(signatureSize, 116);
  b.fill(0x11, 120, code);
  b.fill(fill, code);
  return b;
}

/**
 * A small app folder: Info.plist, the main program, a framework with its
 * links, the code signature, a file of the runtime, a link and the Node.js of the app.
 */
function makeApp(dir) {
  const contents = join(dir, 'Contents');
  mkdirSync(join(contents, 'Resources', 'rumi', 'kernel', 'src'), { recursive: true });
  mkdirSync(join(contents, 'Resources', 'node', 'bin'), { recursive: true });
  mkdirSync(join(contents, 'MacOS'), { recursive: true });
  mkdirSync(join(contents, 'Frameworks', 'X.framework', 'Versions', 'A'), { recursive: true });
  mkdirSync(join(contents, '_CodeSignature'), { recursive: true });
  writeFileSync(join(contents, 'Info.plist'), '<plist><dict/></plist>\n');
  writeFileSync(join(contents, 'MacOS', 'Moss'), machO());
  writeFileSync(join(contents, 'Frameworks', 'X.framework', 'Versions', 'A', 'X'), 'framework');
  symlinkSync('A', join(contents, 'Frameworks', 'X.framework', 'Versions', 'Current'));
  symlinkSync('Versions/Current/X', join(contents, 'Frameworks', 'X.framework', 'X'));
  writeFileSync(join(contents, '_CodeSignature', 'CodeResources'), 'seal 1');
  writeFileSync(
    join(contents, 'Resources', 'rumi', 'kernel', 'src', 'boot.ts'),
    'export const boot = 1;\n',
  );
  writeFileSync(join(contents, 'Resources', 'node', 'bin', 'node'), 'not really node');
  symlinkSync('../kernel', join(contents, 'Resources', 'rumi', 'link'));
  return contents;
}

/** Run the check of the app as the app runs it: the source on the input of Node.js. */
function check(contents, keys) {
  try {
    return execFileSync(process.execPath, ['--input-type=module', '-'], {
      input: checkSource(contents, keys),
      env: { PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
    }).trim();
  } catch (e) {
    return String(e.stdout).trim();
  }
}

describe('the tamper lock', () => {
  let dir;
  let contents;
  const ed = generateKeyPairSync('ed25519').privateKey;
  const pq = generateKeyPairSync('ml-dsa-65').privateKey;
  const keys = { ed25519: pem(ed), mldsa65: pem(pq) };

  before(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'moss-lock-')));
    contents = makeApp(dir);
    const n = writeManifest(contents, { ed25519: ed, mldsa65: pq }, '0.0.1');
    assert.deepEqual(n, { files: 5, links: 3 });
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it('passes for the app as the build signed it', () => {
    assert.equal(check(contents, keys), 'ok 5 files');
  });

  it('stops for a changed byte, and passes again when the byte is back', () => {
    const f = join(contents, 'Resources', 'rumi', 'kernel', 'src', 'boot.ts');
    const plain = readFileSync(f);
    const b = Buffer.from(plain);
    b[0] ^= 1;
    writeFileSync(f, b);
    assert.equal(
      check(contents, keys),
      'damaged: a file changed: Resources/rumi/kernel/src/boot.ts',
    );
    writeFileSync(f, plain);
    assert.equal(check(contents, keys), 'ok 5 files');
  });

  it('stops for a new file, a lost file and a changed link', () => {
    const extra = join(contents, 'Resources', 'rumi', 'extra.js');
    writeFileSync(extra, 'x');
    assert.equal(check(contents, keys), 'damaged: a file is new: Resources/rumi/extra.js');
    unlinkSync(extra);
    const node = join(contents, 'Resources', 'node', 'bin', 'node');
    const nodeBytes = readFileSync(node);
    unlinkSync(node);
    assert.equal(check(contents, keys), 'damaged: a file is not there: Resources/node/bin/node');
    writeFileSync(node, nodeBytes);
    const link = join(contents, 'Resources', 'rumi', 'link');
    unlinkSync(link);
    symlinkSync('../node', link);
    assert.equal(check(contents, keys), 'damaged: a link is new or changed: Resources/rumi/link');
    unlinkSync(link);
    symlinkSync('../kernel', link);
    assert.equal(check(contents, keys), 'ok 5 files');
  });

  it('covers the frameworks and the main program, not the code signature of the app', () => {
    const lib = join(contents, 'Frameworks', 'X.framework', 'Versions', 'A', 'X');
    writeFileSync(lib, 'framework!');
    assert.equal(
      check(contents, keys),
      'damaged: a file changed: Frameworks/X.framework/Versions/A/X',
    );
    writeFileSync(lib, 'framework');
    const current = join(contents, 'Frameworks', 'X.framework', 'Versions', 'Current');
    unlinkSync(current);
    symlinkSync('B', current);
    assert.equal(
      check(contents, keys),
      'damaged: a link is new or changed: Frameworks/X.framework/Versions/Current',
    );
    unlinkSync(current);
    symlinkSync('A', current);
    // The last signature of the build changes the seal of the app and the signature part of
    // the main program: both stay out of the list. codesign covers them.
    writeFileSync(join(contents, '_CodeSignature', 'CodeResources'), 'seal 2');
    writeFileSync(join(contents, 'MacOS', 'Moss'), machO(96, 0xbb));
    assert.equal(check(contents, keys), 'ok 5 files');
    const program = machO();
    program[130] ^= 1;
    writeFileSync(join(contents, 'MacOS', 'Moss'), program);
    assert.equal(check(contents, keys), 'damaged: a file changed: MacOS/Moss');
    writeFileSync(join(contents, 'MacOS', 'Moss'), machO());
    const helper = join(contents, 'MacOS', 'helper');
    writeFileSync(helper, 'x');
    assert.equal(check(contents, keys), 'damaged: a file is new: MacOS/helper');
    unlinkSync(helper);
    assert.equal(check(contents, keys), 'ok 5 files');
  });

  it('skips only the .DS_Store files of the Finder, not a folder or a link with that name', () => {
    const file = join(contents, 'Frameworks', '.DS_Store');
    writeFileSync(file, 'finder');
    assert.equal(check(contents, keys), 'ok 5 files');
    unlinkSync(file);
    const folder = join(contents, 'Resources', 'rumi', '.DS_Store');
    mkdirSync(folder);
    writeFileSync(join(folder, 'evil.js'), 'x');
    assert.equal(check(contents, keys), 'damaged: a file is new: Resources/rumi/.DS_Store/evil.js');
    rmSync(folder, { recursive: true });
    symlinkSync('/tmp', join(contents, '.DS_Store'));
    assert.equal(check(contents, keys), 'damaged: a link is new or changed: .DS_Store');
    unlinkSync(join(contents, '.DS_Store'));
    assert.equal(check(contents, keys), 'ok 5 files');
  });

  it('finds the code part of a program with a code signature, and leaves other data as it is', () => {
    const a = codePart(machO(64, 0xaa));
    const b = codePart(machO(128, 0xbb));
    assert.equal(a.length, 160);
    assert.deepEqual(a, b);
    const plain = Buffer.from('#!/bin/sh\n');
    assert.equal(codePart(plain), plain);
    const broken = machO();
    broken.writeUInt32LE(0xffffff, 112);
    assert.equal(codePart(broken), broken);
  });

  it('stops for a list of files that another key signed, or that changed', () => {
    const other = generateKeyPairSync('ml-dsa-65').privateKey;
    assert.equal(
      check(contents, { ...keys, mldsa65: pem(other) }),
      'damaged: the ML-DSA-65 signature of the list of files is wrong',
    );
    const file = join(contents, 'Resources', MANIFEST);
    const list = readFileSync(file, 'utf8');
    writeFileSync(file, list.replace('"0.0.1"', '"0.0.2"'));
    assert.equal(
      check(contents, keys),
      'damaged: the Ed25519 signature of the list of files is wrong',
    );
    writeFileSync(file, list);
  });

  it('runs at the start with the program of the build, never with the text of its own functions', async () => {
    // The app checks itself with the Node.js of its Resources: here a small program that starts
    // the Node.js of the tests.
    const runDir = realpathSync(mkdtempSync(join(tmpdir(), 'moss-lock-run-')));
    const runContents = makeApp(runDir);
    const node = join(runContents, 'Resources', 'node', 'bin', 'node');
    writeFileSync(node, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
    chmodSync(node, 0o755);
    writeManifest(runContents, { ed25519: ed, mldsa65: pq }, '0.0.1');
    const { checkProgram: program } = buildSettings([], keys);
    assert.equal(program, checkProgram());
    // In the app the main code is V8 bytecode: the text of each function is only spaces.
    const real = Function.prototype.toString;
    Function.prototype.toString = function () {
      return ' '.repeat(real.call(this).length);
    };
    let withProgram;
    let without;
    try {
      withProgram = await checkApp({ contents: runContents, node, keys, program });
      without = await checkApp({ contents: runContents, node, keys });
    } finally {
      Function.prototype.toString = real;
      rmSync(runDir, { recursive: true, force: true });
    }
    assert.equal(withProgram.ok, true, withProgram.why);
    assert.equal(withProgram.why, 'ok 5 files');
    assert.equal(without.ok, false);
    assert.equal(without.why, 'the app has no program for its check');
  });

  it('says why a check stopped with no answer', () => {
    assert.equal(
      stoppedWhy({
        code: 1,
        errors: 'file:///x:3\n  foo\n\nReferenceError: leftOut is not defined\n    at x',
      }),
      'the check stopped (ReferenceError: leftOut is not defined)',
    );
    assert.equal(
      stoppedWhy({ code: null, signal: 'SIGKILL', errors: '' }),
      'the check stopped (SIGKILL)',
    );
    assert.equal(stoppedWhy({ code: 1, errors: '' }), 'the check did not end');
  });
});

describe('the key of the seal', () => {
  it('lives in two random parts, and only both give the key', () => {
    const key = randomBytes(32);
    const [a, b] = keyParts(key);
    assert.equal(a.length, 32);
    assert.notDeepEqual(Buffer.from(a), key);
    assert.notDeepEqual(Buffer.from(b), key);
    assert.deepEqual(Buffer.from(a.map((x, i) => x ^ b[i])), key);
  });
});
