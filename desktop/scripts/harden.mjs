/**
 * The hardened build of Moss Desktop (node scripts/build-mac.mjs --harden).
 *
 * 1. The tamper lock: each file of the app (all of Contents: Info.plist,
 *    MacOS, Frameworks and Resources) and each link goes into
 *    integrity/manifest.json with its SHA-256 (src/integrity.js). The
 *    publisher keys of Moss sign the list: Ed25519 and ML-DSA-65. The app
 *    holds the public keys and checks itself at each start. The fuses of
 *    Electron close the ways to run it as Node.js, to give it Node options
 *    or a debugger, and to load code from outside app.asar. The app gets an
 *    ad-hoc signature with the hardened runtime.
 * 2. Encrypted code: each code file of Rumi (the kernel, the command, the
 *    services, the design files and the built desktop) and the installer of
 *    Moss are sealed with AES-256-GCM (Rumi kernel/src/seal.ts). A new key
 *    for each build. Only the main code of the app holds the key.
 * 3. Bytecode and minified code: the main process is V8 bytecode, the
 *    preload is minified, and the code of Rumi is minified with no comments
 *    and no source maps before the seal. Each file keeps its place.
 * 4. A disk image with a password: AES-256. The password comes from the
 *    Keychain item "moss.dmg.password", or from MOSS_DMG_PASSWORD for a
 *    test build. The build never prints it and never writes it to a file.
 *
 * The private keys stay in ~/.config/moss/publisher.key. This script reads
 * them only to sign, and never prints or copies them.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createPublicKey, randomBytes, sign } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, extname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  checkedByCode,
  checkProgram,
  checkSource,
  fileDigest,
  leftOut,
  MANIFEST,
  SIGNATURES,
} from '../src/integrity.js';

const DESKTOP = dirname(dirname(fileURLToPath(import.meta.url)));
export const KEY_FILE = join(homedir(), '.config', 'moss', 'publisher.key');
/** The Keychain item of the password of the disk image. The owner makes it once. */
export const DMG_PASSWORD_SERVICE = 'moss.dmg.password';

/** The Rumi packages with code to seal. node_modules (third-party packages) stay as they are. */
const SEALED_PACKAGES = ['kernel', 'cli', 'services', 'design'];
const CODE = new Set(['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs']);
/** The import hook stays plain: it opens the others. It holds no key. */
const HOOK = join('kernel', 'bin', 'seal-hook.mjs');

function walk(dir, fn) {
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    const s = lstatSync(abs);
    if (s.isSymbolicLink()) continue;
    if (s.isDirectory()) {
      if (name !== 'node_modules') walk(abs, fn);
    } else fn(abs);
  }
}

/** esbuild of the checkout of Rumi: the build of Moss Desktop needs that checkout anyway. */
function esbuildOf(rumi) {
  return createRequire(join(rumi, 'package.json'))('esbuild');
}

/** The seal of the Rumi kernel (kernel/src/seal.ts), from the checkout. */
async function sealOf(rumi) {
  return import(pathToFileURL(join(rumi, 'kernel', 'src', 'seal.ts')).href);
}

/**
 * A copy of the stage with sealed code: each code file of Rumi is minified
 * (types stripped, no comments, no source maps) and then sealed. The built
 * desktop and the installer of Moss are sealed too. The viewer of the maps
 * stays out: Moss does not export maps.
 */
export async function sealRuntime(stage, out, rumi) {
  const esbuild = esbuildOf(rumi);
  const { sealBytes } = await sealOf(rumi);
  const key = randomBytes(32);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  execFileSync('/usr/bin/ditto', [stage, out]);
  rmSync(join(out, 'rumi', 'viewer'), { recursive: true, force: true });
  // The Node.js of the app with no debugger access, before the tamper lock records its hash.
  signNode(join(out, 'node', 'bin', 'node'));
  const counts = { code: 0, desktop: 0, bytesBefore: 0, bytesAfter: 0 };
  const root = join(out, 'rumi');
  for (const pkg of SEALED_PACKAGES) {
    walk(join(root, pkg), (abs) => {
      const ext = extname(abs);
      if (!CODE.has(ext)) return;
      const source = readFileSync(abs, 'utf8');
      counts.bytesBefore += source.length;
      const { code } = esbuild.transformSync(source, {
        loader: ext === '.ts' || ext === '.mts' || ext === '.cts' ? 'ts' : 'js',
        format: ext === '.cjs' || ext === '.cts' ? 'cjs' : 'esm',
        target: 'es2024',
        minify: true,
        keepNames: true,
        legalComments: 'none',
        sourcemap: false,
        charset: 'utf8',
      });
      counts.bytesAfter += code.length;
      if (relative(root, abs) === HOOK) {
        writeFileSync(abs, code);
        return;
      }
      writeFileSync(abs, sealBytes(Buffer.from(code), key));
      counts.code++;
    });
  }
  // The built desktop: the kernel opens each page in memory when it serves it.
  walk(join(root, 'shell', 'dist'), (abs) => {
    if (!['.js', '.css', '.html', '.json'].includes(extname(abs))) return;
    writeFileSync(abs, sealBytes(readFileSync(abs), key));
    counts.desktop++;
  });
  // The installer of Moss: the kernel opens it in memory, and keeps the files of Moss sealed.
  const info = JSON.parse(readFileSync(join(out, 'moss', 'moss.json'), 'utf8'));
  const installer = join(out, 'moss', info.file);
  writeFileSync(installer, sealBytes(readFileSync(installer), key));
  return { key, counts };
}

/** The entitlements that the Node.js of the app keeps: JIT for V8, and native addons with no team. */
export const NODE_ENTITLEMENTS = [
  'com.apple.security.cs.allow-jit',
  'com.apple.security.cs.disable-library-validation',
];

/**
 * Sign the official Node.js again (ad-hoc) with the hardened runtime and only
 * NODE_ENTITLEMENTS. Its own signature lets a debugger attach (get-task-allow)
 * and lets dyld take DYLD variables; the new one does not. The check after
 * the signature stops the build when the entitlements are not exactly these.
 */
export function signNode(node) {
  execFileSync('/usr/bin/codesign', [
    '--force',
    '--options',
    'runtime',
    '--timestamp=none',
    '--entitlements',
    join(DESKTOP, 'scripts', 'node-entitlements.plist'),
    '--sign',
    '-',
    node,
  ]);
  const info = spawnSync('/usr/bin/codesign', ['-dv', node], { encoding: 'utf8' }).stderr;
  if (!/flags=0x[0-9a-f]+\([^)]*runtime[^)]*\)/.test(info))
    throw new Error('The Node.js of the app has no hardened runtime.');
  const entitlements = execFileSync(
    '/usr/bin/codesign',
    ['-d', '--entitlements', '-', '--xml', node],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  );
  const keys = [...entitlements.matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1]).sort();
  if (keys.join(',') !== [...NODE_ENTITLEMENTS].sort().join(','))
    throw new Error(`The Node.js of the app has other entitlements: ${keys.join(', ')}`);
  return keys;
}

/** The keys of the publisher of Moss, and their public parts (PEM). */
export async function publisherKeys(rumi) {
  if (!existsSync(KEY_FILE)) throw new Error(`The publisher keys of Moss are not in ${KEY_FILE}.`);
  const { readKeys } = await import(
    pathToFileURL(join(rumi, 'sdk', 'src', 'node', 'keys.ts')).href
  );
  const keys = readKeys(KEY_FILE);
  if (!keys.pqKey)
    throw new Error(
      'The publisher keys of Moss have no ML-DSA-65 key. Run "pnpm key:quantum" in Moss.',
    );
  const pem = (k) => String(createPublicKey(k).export({ type: 'spki', format: 'pem' }));
  return {
    ed25519: keys.key,
    mldsa65: keys.pqKey,
    public: { ed25519: pem(keys.key), mldsa65: pem(keys.pqKey) },
  };
}

/** The app folder of the hardened build: a loader, the main code as V8 bytecode, the preload and the start screen. */
export async function buildHardenedApp(out, rumi, settings) {
  const esbuild = esbuildOf(rumi);
  const pkg = JSON.parse(readFileSync(join(DESKTOP, 'package.json'), 'utf8'));
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, 'src'), { recursive: true });
  writeFileSync(
    join(out, 'package.json'),
    `${JSON.stringify(
      {
        name: pkg.name,
        productName: pkg.productName,
        version: pkg.version,
        description: pkg.description,
        license: pkg.license,
        author: pkg.author,
        main: 'loader.cjs',
      },
      null,
      2,
    )}\n`,
  );
  // The main code as one file, with the settings of this build, for the bytecode only.
  const tmp = join(DESKTOP, 'dist', 'harden-tmp');
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  const bundle = join(tmp, 'main.cjs');
  try {
    await esbuild.build({
      entryPoints: [join(DESKTOP, 'src', 'main.js')],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      external: ['electron'],
      minify: true,
      keepNames: true,
      legalComments: 'none',
      sourcemap: false,
      define: { __MOSS_BUILD__: JSON.stringify(settings) },
      outfile: bundle,
      logLevel: 'error',
    });
    const { ELECTRON_RUN_AS_NODE: _node, ...env } = process.env;
    execFileSync(
      join(DESKTOP, 'node_modules', '.bin', 'electron'),
      [join(DESKTOP, 'scripts', 'bytecode.cjs'), bundle, join(out, 'main.jsc')],
      { env, stdio: ['ignore', 'inherit', 'inherit'] },
    );
  } finally {
    // The bundle holds the key in plain text: it never stays on the disk.
    rmSync(tmp, { recursive: true, force: true });
  }
  writeFileSync(join(out, 'loader.cjs'), LOADER);
  const preload = readFileSync(join(DESKTOP, 'src', 'preload.cjs'), 'utf8');
  writeFileSync(
    join(out, 'src', 'preload.cjs'),
    esbuild.transformSync(preload, {
      loader: 'js',
      format: 'cjs',
      minify: true,
      legalComments: 'none',
    }).code,
  );
  const icon = readFileSync(join(DESKTOP, 'src', 'moss-icon.svg')).toString('base64');
  writeFileSync(
    join(out, 'src', 'splash.html'),
    readFileSync(join(DESKTOP, 'src', 'splash.html'), 'utf8').replace(
      'src="moss-icon.svg"',
      `src="data:image/svg+xml;base64,${icon}"`,
    ),
  );
}

/** The loader of the bytecode. It holds no code of Moss. */
const LOADER = `'use strict';
// Moss Desktop: the main code is V8 bytecode (main.jsc). This file only loads it.
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const v8 = require('node:v8');
const vm = require('node:vm');
v8.setFlagsFromString('--no-lazy');
v8.setFlagsFromString('--no-flush-bytecode');
const file = join(__dirname, 'main.jsc');
const code = readFileSync(file);
new vm.Script('"moss"').createCachedData().subarray(12, 16).copy(code, 12);
const length = code.readUInt32LE(8);
const script = new vm.Script(length > 1 ? '"' + '\\u200b'.repeat(length - 2) + '"' : '', { cachedData: code, filename: file });
if (script.cachedDataRejected) throw new Error('Moss could not load its main code.');
script.runInThisContext()(module.exports, require, module, file, __dirname);
`;

/** The key of the seal, in two random parts: the main code holds no plain copy of it. */
export function keyParts(key) {
  const a = randomBytes(key.length);
  const b = Buffer.from(key.map((x, i) => x ^ a[i]));
  return [Array.from(a), Array.from(b)];
}

/**
 * List and sign each file and each link in Contents, with the same rules as
 * the check (src/integrity.js): the code signature of the app, the list
 * itself and the .DS_Store files stay out; the main program has its code part.
 */
export function writeManifest(contents, keys, version) {
  const files = [];
  const links = [];
  const add = (rel) => {
    const abs = rel === '' ? contents : join(contents, rel);
    const s = lstatSync(abs);
    if (rel !== '' && leftOut(rel, s.isFile())) return;
    if (s.isSymbolicLink()) links.push({ path: rel, target: readlinkSync(abs) });
    else if (s.isDirectory()) {
      for (const name of readdirSync(abs).sort()) add(rel === '' ? name : `${rel}/${name}`);
    } else if (s.isFile()) files.push({ path: rel, ...fileDigest(abs, checkedByCode(rel)) });
    else throw new Error(`The app has an entry that is not a file, a folder or a link: ${rel}`);
  };
  add('');
  const data = Buffer.from(
    `${JSON.stringify({ spec: 'moss.integrity/2', app: 'Moss', version, created: new Date().toISOString(), files, links })}\n`,
  );
  const dir = join(contents, 'Resources', 'integrity');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(contents, 'Resources', MANIFEST), data);
  writeFileSync(
    join(contents, 'Resources', SIGNATURES),
    `${JSON.stringify({
      ed25519: sign(null, data, keys.ed25519).toString('base64'),
      mldsa65: sign(null, data, keys.mldsa65).toString('base64'),
    })}\n`,
  );
  return { files: files.length, links: links.length };
}

/**
 * The settings that the build puts into the main code of the hardened app:
 * the two parts of the seal key, the public keys of the tamper lock, and the
 * program of its check. The program is text made now, in plain Node.js: the
 * main code of the app is minified bytecode with no source of its functions.
 */
export function buildSettings(sealKeyParts, publicKeys) {
  return { sealKeyParts, keys: publicKeys, checkProgram: checkProgram() };
}

/** Run the check of the app, as the app runs it at its start: the program of the build. */
export function checkBuiltApp(
  contents,
  publicKeys,
  node = process.execPath,
  program = checkProgram(),
) {
  return execFileSync(node, ['--input-type=module', '-'], {
    input: checkSource(contents, publicKeys, program),
    env: { PATH: '/usr/bin:/bin' },
    encoding: 'utf8',
  }).trim();
}

/**
 * The fuses of Electron for each build of the app (the plain one and the
 * hardened one). The build reads the fuses again and stops when one is not
 * as it must be.
 *
 * @electron/fuses 1.8.0 knows 8 fuses. Electron 44 has 9: the ninth
 * (WasmTrapHandlers) keeps its default (on). It is not a protection to turn off.
 * @returns {Promise<{ fuses: number, unknown: number[] }>}
 */
export async function flipAppFuses(app) {
  const { flipFuses, getCurrentFuseWire, FuseV1Options, FuseVersion } = await import(
    '@electron/fuses'
  );
  const want = {
    [FuseV1Options.RunAsNode]: false,
    // The app must never use the Keychain at run time. An unsigned (ad-hoc) build changes its
    // identity with each build, and macOS then asks for the password of the login keychain.
    // The session cookie is HttpOnly and lasts 12 hours, and the secrets of Rumi stay in the
    // vault of Rumi. Turn this on again only with a stable Developer ID signature.
    [FuseV1Options.EnableCookieEncryption]: false,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
    [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
  };
  await flipFuses(app, { version: FuseVersion.V1, resetAdHocDarwinSignature: false, ...want });
  const wire = await getCurrentFuseWire(app);
  const ENABLE = 49;
  const DISABLE = 48;
  for (const [fuse, on] of Object.entries(want))
    if (wire[fuse] !== (on ? ENABLE : DISABLE))
      throw new Error(`The fuse ${FuseV1Options[Number(fuse)]} of Electron is not set.`);
  const unknown = Object.keys(wire)
    .filter((k) => k !== 'version' && FuseV1Options[Number(k)] === undefined)
    .map(Number);
  return { fuses: Object.keys(want).length, unknown };
}

/** An ad-hoc signature with the hardened runtime: no Developer ID. */
export function adhocSign(app, { deep }) {
  execFileSync('/usr/bin/codesign', [
    '--force',
    ...(deep ? ['--deep'] : []),
    '--options',
    'runtime',
    '--timestamp=none',
    '--entitlements',
    join(DESKTOP, 'scripts', 'entitlements.plist'),
    '--sign',
    '-',
    app,
  ]);
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);
}

/**
 * The password of the disk image: MOSS_DMG_PASSWORD for a test build, else
 * the Keychain item "moss.dmg.password". It never goes to the output.
 */
export function dmgPassword() {
  if (process.env.MOSS_DMG_PASSWORD) return { password: process.env.MOSS_DMG_PASSWORD, test: true };
  try {
    const password = execFileSync(
      '/usr/bin/security',
      ['find-generic-password', '-s', DMG_PASSWORD_SERVICE, '-w'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).replace(/\n$/, '');
    if (password) return { password, test: false };
  } catch {
    // No item: the message below tells what to do.
  }
  throw new Error(
    `The disk image needs a password. Make the Keychain item once: security add-generic-password -a "$USER" -s ${DMG_PASSWORD_SERVICE} -w`,
  );
}

/** Encrypt the disk image with AES-256. The password goes to hdiutil on its input. */
export function encryptDmg(dmg, password) {
  const tmp = `${dmg.slice(0, -4)}-encrypted.dmg`;
  rmSync(tmp, { force: true });
  execFileSync(
    '/usr/bin/hdiutil',
    ['convert', dmg, '-format', 'UDZO', '-encryption', 'AES-256', '-stdinpass', '-o', tmp],
    { input: `${password}\0`, stdio: ['pipe', 'ignore', 'inherit'] },
  );
  renameSync(tmp, dmg);
  // The block map of electron-builder is for updates of the plain image: it does not fit this one.
  rmSync(`${dmg}.blockmap`, { force: true });
}
