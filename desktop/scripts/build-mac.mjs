/**
 * Build Moss Desktop for macOS on Apple silicon: an unsigned .dmg in
 * Moss/release/desktop/.
 *
 * 1. Stage the runtime (scripts/stage.mjs): the official Node.js, the Rumi
 *    runtime with the built desktop, and the installer of Moss.
 * 2. Draw the icon (scripts/icon.mjs).
 * 3. electron-builder makes Moss.app and the .dmg. The app has no Developer
 *    ID signature and no notarization.
 * 4. Each build sets the fuses of Electron (no start as Node.js, no
 *    NODE_OPTIONS, no debugger switches, code only from app.asar, with its
 *    check) and signs the app ad hoc with the hardened runtime.
 *
 * With --harden, the build adds the protections of scripts/harden.mjs: the
 * tamper lock, the sealed code, the bytecode and a disk image with a password.
 *
 * Use: node scripts/build-mac.mjs [--harden] [--skip-stage] [--rumi <checkout>] [--moss-installer <file>]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  adhocSign,
  buildHardenedApp,
  buildSettings,
  checkBuiltApp,
  dmgPassword,
  encryptDmg,
  flipAppFuses,
  keyParts,
  publisherKeys,
  sealRuntime,
  writeManifest,
} from './harden.mjs';
import { makeIcon } from './icon.mjs';
import { lockedRumi, stage } from './stage.mjs';

const DESKTOP = dirname(dirname(fileURLToPath(import.meta.url)));
const MOSS = dirname(DESKTOP);
const OUT = join(MOSS, 'release', 'desktop');

function sizeOf(path) {
  const s = lstatSync(path);
  if (s.isSymbolicLink()) return 0;
  if (!s.isDirectory()) return s.size;
  let bytes = 0;
  for (const name of readdirSync(path)) bytes += sizeOf(join(path, name));
  return bytes;
}

const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/** The settings of electron-builder for Moss Desktop. */
export function builderConfig() {
  const pkg = JSON.parse(readFileSync(join(DESKTOP, 'package.json'), 'utf8'));
  return {
    appId: 'dev.rumi.moss',
    productName: 'Moss',
    copyright: 'Copyright © 2026 Suraj Saxena',
    directories: { app: DESKTOP, output: OUT, buildResources: join(DESKTOP, 'dist', 'build') },
    // The app itself: its code and the start screen. The packages of the build stay out.
    files: ['package.json', 'src/**/*', '!**/*.test.*'],
    // The runtime goes into Resources after the pack (afterPack): electron-builder leaves out
    // the folders that start with a dot (node_modules/.pnpm) and so breaks the links of the runtime.
    afterPack: async (context) => {
      const app = join(context.appOutDir, 'Moss.app');
      const resources = join(app, 'Contents', 'Resources');
      for (const part of ['node', 'rumi', 'moss'])
        execFileSync('/usr/bin/ditto', [
          join(DESKTOP, 'dist', 'stage', part),
          join(resources, part),
        ]);
      await setFuses(app);
      adhocSign(app, { deep: true });
    },
    asar: true,
    npmRebuild: false,
    nodeGypRebuild: false,
    buildDependenciesFromSource: false,
    electronVersion: JSON.parse(
      readFileSync(join(DESKTOP, 'node_modules', 'electron', 'package.json'), 'utf8'),
    ).version,
    mac: {
      target: [{ target: 'dmg', arch: ['arm64'] }],
      category: 'public.app-category.developer-tools',
      icon: join(DESKTOP, 'dist', 'build', 'icon.icns'),
      // No Developer ID: the app is unsigned, and it has no notarization.
      identity: null,
      notarize: false,
      hardenedRuntime: false,
      gatekeeperAssess: false,
      minimumSystemVersion: '13.0',
      extendInfo: {
        NSHumanReadableCopyright: 'Copyright © 2026 Suraj Saxena',
        // Moss uses no camera, no microphone and no Bluetooth: the texts of Electron for them go.
        NSCameraUsageDescription: null,
        NSMicrophoneUsageDescription: null,
        NSAudioCaptureUsageDescription: null,
        NSBluetoothAlwaysUsageDescription: null,
        NSBluetoothPeripheralUsageDescription: null,
        // Moss opens folders: from the Finder, from Open With, and from a drop on the Dock icon.
        CFBundleDocumentTypes: [
          {
            CFBundleTypeName: 'Folder',
            CFBundleTypeRole: 'Viewer',
            LSHandlerRank: 'Alternate',
            LSItemContentTypes: ['public.folder'],
          },
        ],
      },
    },
    dmg: {
      title: `Moss ${pkg.version}`,
      artifactName: `Moss-${pkg.version}-arm64.dmg`,
      window: { width: 540, height: 360 },
      contents: [
        { x: 150, y: 170, type: 'file' },
        { x: 390, y: 170, type: 'link', path: '/Applications' },
      ],
    },
  };
}

/** Set the fuses of Electron and say what the build did. */
async function setFuses(app) {
  const { fuses, unknown } = await flipAppFuses(app);
  console.log(
    `fuses: ${fuses} fuses of Electron set${unknown.length ? `; fuse ${unknown.join(', ')} keeps its default (@electron/fuses does not know it)` : ''}`,
  );
}

/** The settings of the hardened build: its own app folder and runtime, and the steps after the pack. */
async function hardenConfig(config, options) {
  // The seal and the keys come from the same Rumi commit as the staged runtime.
  const rumi = lockedRumi(options);
  const keys = await publisherKeys(rumi);
  const sealedStage = join(DESKTOP, 'dist', 'stage-sealed');
  const appDir = join(DESKTOP, 'dist', 'app-hardened');
  const { key, counts } = await sealRuntime(join(DESKTOP, 'dist', 'stage'), sealedStage, rumi);
  console.log(
    `seal: ${counts.code} code files of Rumi minified (${mb(counts.bytesBefore)} to ${mb(counts.bytesAfter)}) and sealed, ${counts.desktop} files of the desktop sealed, the installer of Moss sealed`,
  );
  const settings = buildSettings(keyParts(key), keys.public);
  await buildHardenedApp(appDir, rumi, settings);
  console.log('bytecode: the main process is V8 bytecode; the preload is minified');
  const version = JSON.parse(readFileSync(join(DESKTOP, 'package.json'), 'utf8')).version;
  return {
    ...config,
    directories: { ...config.directories, app: appDir },
    files: ['**/*'],
    afterPack: async (context) => {
      const app = join(context.appOutDir, 'Moss.app');
      const contents = join(app, 'Contents');
      for (const part of ['node', 'rumi', 'moss'])
        execFileSync('/usr/bin/ditto', [
          join(sealedStage, part),
          join(contents, 'Resources', part),
        ]);
      await setFuses(app);
      // Sign the whole app first, then list its files, then put the list into the signature.
      adhocSign(app, { deep: true });
      const listed = writeManifest(contents, keys, version);
      adhocSign(app, { deep: false });
      const node = join(contents, 'Resources', 'node', 'bin', 'node');
      console.log(
        `tamper lock: ${listed.files} files and ${listed.links} links signed; the check of the app says "${checkBuiltApp(contents, keys.public, node, settings.checkProgram)}"`,
      );
    },
  };
}

export async function buildMac(options = {}) {
  if (process.platform !== 'darwin' || process.arch !== 'arm64')
    throw new Error('Build Moss Desktop on a Mac with Apple silicon.');
  const started = Date.now();
  // A hardened build needs the password of the disk image first.
  const password = options.harden ? dmgPassword() : null;
  if (!options.skipStage) await stage(options);
  else if (!existsSync(join(DESKTOP, 'dist', 'stage', 'rumi')))
    throw new Error('No stage yet. Run without --skip-stage.');
  console.log(`icon: ${makeIcon()}`);
  // electron-builder must not start Electron as Node: a terminal of an editor can set this.
  delete process.env.ELECTRON_RUN_AS_NODE;
  const { build, Platform, Arch } = await import('electron-builder');
  const config = options.harden ? await hardenConfig(builderConfig(), options) : builderConfig();
  const files = await build({
    targets: Platform.MAC.createTarget(['dmg'], Arch.arm64),
    config,
    publish: 'never',
  });
  const dmg = files.find((f) => f.endsWith('.dmg'));
  if (dmg && password) {
    encryptDmg(dmg, password.password);
    console.log(
      `dmg: encrypted with AES-256 (${password.test ? 'a TEST build: the password comes from MOSS_DMG_PASSWORD' : 'the password of the Keychain item moss.dmg.password'})`,
    );
  }
  const app = join(OUT, 'mac-arm64', 'Moss.app');
  console.log(`app: ${app} (${mb(sizeOf(app))})`);
  if (dmg) console.log(`dmg: ${dmg} (${mb(statSync(dmg).size)})`);
  console.log(`build: ${((Date.now() - started) / 1000).toFixed(0)} s`);
  return { app, dmg };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      harden: { type: 'boolean', default: false },
      'skip-stage': { type: 'boolean', default: false },
      rumi: { type: 'string' },
      'moss-installer': { type: 'string' },
      'no-shell-build': { type: 'boolean', default: false },
    },
  });
  await buildMac({
    harden: values.harden,
    skipStage: values['skip-stage'],
    rumi: values.rumi,
    mossInstaller: values['moss-installer'],
    shellBuild: !values['no-shell-build'],
  });
}
