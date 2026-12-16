/**
 * Seal Moss.app: the tamper lock, as the last step of a release (pnpm app:release).
 *
 *   node app/scripts/seal.mjs [--app <Moss.app>] [--key-file <file>] [--contents-only] [--no-dmg]
 *
 * 1. Checks that the binary of the app holds the public keys of the publisher: the app was built
 *    with MOSS_SEAL=1 (app/build.rs), from the key file that this script signs with.
 * 2. Lists each file and each link in Moss.app/Contents with its SHA-256 (manifest.mjs), and
 *    signs the list with the two publisher keys: Ed25519 and ML-DSA-65 (FIPS 204). The list and
 *    its signatures go to Contents/Resources/integrity/.
 * 3. Signs the app again, ad hoc, with the hardened runtime. `codesign --verify --deep --strict`
 *    must pass, and the list must still match the app after the signature (codesign must not
 *    have changed a file that the list covers).
 * 4. Rebuilds the disk image from the sealed app: it opens the image that Tauri made, swaps
 *    Moss.app inside it and packs it again, so the window of the image keeps its look. A new
 *    image is made when Tauri made none. The app inside the image is checked again.
 *
 * The private keys stay in ~/.config/moss/publisher.key (or the file of MOSS_PUBLISHER_KEY or
 * --key-file). This script reads them only to sign, and never prints, logs or copies them.
 *
 * --contents-only writes the seal and stops (no codesign, no image): for the tests of the check.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SEAL_DIR, verifySeal, writeSeal } from './manifest.mjs';
import { publicKeys, readPublisherKeys } from './publisher.mjs';

const MOSS = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const CODESIGN = '/usr/bin/codesign';
const HDIUTIL = '/usr/bin/hdiutil';

function options(argv) {
  const o = { app: null, keyFile: undefined, contentsOnly: false, dmg: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--app') o.app = argv[++i];
    else if (a === '--key-file') o.keyFile = argv[++i];
    else if (a === '--contents-only') o.contentsOnly = true;
    else if (a === '--no-dmg') o.dmg = false;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return o;
}

/** The folder that cargo builds into: CARGO_TARGET_DIR, or Moss/target. */
const targetDir = () => resolve(process.env.CARGO_TARGET_DIR || join(MOSS, 'target'));

const run = (cmd, args, extra = {}) =>
  execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...extra });

/** codesign with ad-hoc identity and the hardened runtime, keeping the entitlements and the identifier. */
function adhocSign(app) {
  run(CODESIGN, [
    '--force',
    '--deep',
    '--sign',
    '-',
    '--options',
    'runtime',
    '--timestamp=none',
    '--preserve-metadata=identifier,entitlements',
    app,
  ]);
  run(CODESIGN, ['--verify', '--deep', '--strict', app]);
  // The flags of the signature: ad hoc, with the hardened runtime.
  const info = spawnSync(CODESIGN, ['-dv', app], { encoding: 'utf8' }).stderr;
  if (!/flags=0x[0-9a-f]+\([^)]*adhoc[^)]*runtime[^)]*\)/.test(info))
    throw new Error('The app is not signed ad hoc with the hardened runtime.');
}

/** The keys of the entitlements of the app, for the report. */
function entitlementKeys(app) {
  const xml = spawnSync(CODESIGN, ['-d', '--entitlements', '-', '--xml', app], {
    encoding: 'utf8',
  }).stdout;
  return [...xml.matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1]);
}

/** Open the disk image that Tauri made, swap the app inside it and pack it again. */
function rebuildDmg(app, dmgDir, keys, version) {
  const existing = existsSync(dmgDir)
    ? readdirSync(dmgDir).filter((n) => n.endsWith('.dmg'))
    : [];
  const dmg = join(dmgDir, existing[0] ?? `Moss_${version}.dmg`);
  const work = mkdtempSync(join(tmpdir(), 'moss-seal-'));
  const mount = join(work, 'mnt');
  mkdirSync(mount);
  const rw = join(work, 'rw.dmg');
  let attached = false;
  try {
    if (existing.length > 0) {
      run(HDIUTIL, ['convert', dmg, '-format', 'UDRW', '-o', rw]);
    } else {
      // No image from Tauri: a plain one, with the app and the link to Applications.
      const stage = join(work, 'stage');
      mkdirSync(stage);
      symlinkSync('/Applications', join(stage, 'Applications'));
      run('/usr/bin/ditto', [app, join(stage, 'Moss.app')]);
      run(HDIUTIL, ['create', '-srcfolder', stage, '-volname', 'Moss', '-fs', 'HFS+', '-format', 'UDRW', rw]);
    }
    run(HDIUTIL, ['attach', rw, '-nobrowse', '-noverify', '-noautoopen', '-mountpoint', mount]);
    attached = true;
    const inside = join(mount, 'Moss.app');
    rmSync(inside, { recursive: true, force: true });
    run('/usr/bin/ditto', [app, inside]);
    // The app in the image must be the sealed app: the signature and the list both hold.
    run(CODESIGN, ['--verify', '--deep', '--strict', inside]);
    verifySeal(join(inside, 'Contents'), keys);
    run(HDIUTIL, ['detach', mount]);
    attached = false;
    const out = join(work, 'out.dmg');
    run(HDIUTIL, ['convert', rw, '-format', 'UDZO', '-imagekey', 'zlib-level=9', '-o', out]);
    mkdirSync(dmgDir, { recursive: true });
    renameSync(out, dmg);
    return dmg;
  } finally {
    if (attached) spawnSync(HDIUTIL, ['detach', mount, '-force']);
    rmSync(work, { recursive: true, force: true });
  }
}

function main() {
  const o = options(process.argv.slice(2));
  const app = resolve(o.app ?? join(targetDir(), 'release', 'bundle', 'macos', 'Moss.app'));
  const contents = join(app, 'Contents');
  const exe = join(contents, 'MacOS', 'Moss');
  if (!existsSync(exe))
    throw new Error(`There is no app at ${app}. Run "pnpm app:build" (or pnpm app:release) first.`);

  const keys = readPublisherKeys(o.keyFile);
  const pub = publicKeys(keys);
  // 1. The binary must hold these public keys, or the app would refuse its own seal.
  if (!o.contentsOnly) {
    const binary = readFileSync(exe);
    if (binary.indexOf(pub.ed25519) < 0 || binary.indexOf(pub.mldsa65) < 0)
      throw new Error(
        'The binary of the app does not hold the public keys of this key file. Build it with MOSS_SEAL=1 (pnpm app:release does).',
      );
  }
  const version = run('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', join(contents, 'Info.plist')]).trim();

  // 2. The list and its signatures. A seal from an earlier run goes first.
  rmSync(join(contents, SEAL_DIR), { recursive: true, force: true });
  const started = Date.now();
  const counts = writeSeal(contents, keys, version);
  process.stdout.write(
    `Sealed ${counts.files} files and ${counts.links} links in Moss.app/Contents (Ed25519 and ML-DSA-65) in ${Date.now() - started} ms.\n`,
  );
  if (o.contentsOnly) return;

  // 3. The last signature of the app.
  adhocSign(app);
  const after = verifySeal(contents, keys);
  const ent = entitlementKeys(app);
  process.stdout.write(
    `Signed ad hoc with the hardened runtime (entitlements: ${ent.length > 0 ? ent.join(', ') : 'none'}). codesign --verify --deep --strict passes, and the list still matches ${after.files} files.\n`,
  );

  // 4. The disk image.
  if (o.dmg) {
    const dmg = rebuildDmg(app, join(dirname(dirname(app)), 'dmg'), keys, version);
    const sum = createHash('sha256').update(readFileSync(dmg)).digest('hex');
    process.stdout.write(`Disk image: ${dmg}\n  sha256 ${sum}\n`);
  }
}

try {
  main();
} catch (error) {
  // The message names a file or a step, never a key.
  process.stderr.write(`seal failed: ${error.message}\n`);
  if (error.stderr) process.stderr.write(String(error.stderr));
  process.exit(1);
}
