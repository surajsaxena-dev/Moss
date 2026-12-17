/**
 * The update file of a release, for the self-update of Moss.app (app/src/update.rs).
 *
 * After seal.mjs, it packs the sealed app as a zip (ditto, as the Finder does) and writes
 * moss-update.json beside it: the update as JSON text, and its two signatures (Ed25519 and
 * ML-DSA-65, FIPS 204) with the publisher keys. The app reads the update only after both
 * signatures hold with the keys inside it, and installs the zip only when its size, its SHA-256,
 * the seal of the app in it and its version are right.
 *
 * Put the two files side by side at the address of the feed (MOSS_UPDATE_FEED, given when the
 * app is built): the update names the zip by its file name, and the app looks for it beside the
 * feed.
 *
 *   node update.mjs [--app <Moss.app>] [--out <folder>] [--key-file <file>] [--notes <text>]
 *
 * The private keys stay in ~/.config/moss/publisher.key (or the file of MOSS_PUBLISHER_KEY or
 * --key-file). This script reads them only to sign, and never prints, logs or copies them.
 */
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, sign, verify } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPublisherKeys } from './publisher.mjs';

export const SPEC = 'moss.update/1';
export const FEED_FILE = 'moss-update.json';
/** The notes of an update are short: the app shows them in a dialog. */
const MAX_NOTES = 1500;

const MOSS = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const targetDir = () => resolve(process.env.CARGO_TARGET_DIR || join(MOSS, 'target'));
const run = (cmd, args) =>
  execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** The update as JSON text: what the two signatures cover. */
export function updateText({ version, arch, file, sha256, bytes, notes, published }) {
  return JSON.stringify({
    spec: SPEC,
    app: 'Moss',
    arch,
    version,
    file,
    sha256,
    bytes,
    notes,
    published,
  });
}

/** The feed file: the text, and its two signatures in hex. */
export function signUpdate(text, keys) {
  const data = Buffer.from(text, 'utf8');
  const feed = {
    update: text,
    ed25519: sign(null, data, keys.ed25519).toString('hex'),
    mldsa65: sign(null, data, keys.mldsa65).toString('hex'),
  };
  // Both must hold before the file leaves this script.
  for (const [name, key] of [
    ['ed25519', keys.ed25519],
    ['mldsa65', keys.mldsa65],
  ])
    if (!verify(null, data, createPublicKey(key), Buffer.from(feed[name], 'hex')))
      throw new Error(`The ${name} signature of the update does not hold.`);
  return `${JSON.stringify(feed, null, 2)}\n`;
}

/** The part of CHANGELOG.md for a version, as plain lines: "- Assistants. Add your own…". */
export function notesFor(changelog, version) {
  const lines = changelog.split('\n');
  const start = lines.findIndex((l) => l.trim() === `## ${version}`);
  if (start < 0) return '';
  const end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
  const text = lines
    .slice(start + 1, end < 0 ? undefined : end)
    .join('\n')
    .replace(/\*\*/g, '')
    .replace(/`/g, '')
    .replace(/\n(?![-\n])\s*/g, ' ')
    .trim();
  return text.length > MAX_NOTES ? `${text.slice(0, MAX_NOTES - 1).trimEnd()}…` : text;
}

/** The architecture of the main program, as Rust names it: "aarch64", "x86_64" or "universal". */
function archOf(exe) {
  const archs = run('/usr/bin/lipo', ['-archs', exe]).trim().split(/\s+/);
  if (archs.length > 1) return 'universal';
  return archs[0] === 'arm64' ? 'aarch64' : archs[0];
}

function options(argv) {
  const o = { app: null, out: null, keyFile: undefined, notes: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--app') o.app = argv[++i];
    else if (a === '--out') o.out = argv[++i];
    else if (a === '--key-file') o.keyFile = argv[++i];
    else if (a === '--notes') o.notes = argv[++i];
    else throw new Error(`Unknown argument: ${a}`);
  }
  return o;
}

function main() {
  const o = options(process.argv.slice(2));
  const app = resolve(o.app ?? join(targetDir(), 'release', 'bundle', 'macos', 'Moss.app'));
  const contents = join(app, 'Contents');
  const exe = join(contents, 'MacOS', 'Moss');
  if (!existsSync(join(contents, 'Resources', 'integrity', 'manifest.sig')))
    throw new Error(`There is no sealed app at ${app}. Run "pnpm app:release" first.`);
  const keys = readPublisherKeys(o.keyFile);
  const plist = join(contents, 'Info.plist');
  const version = run('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', plist]).trim();
  const arch = archOf(exe);
  const out = resolve(o.out ?? join(dirname(dirname(app)), 'update'));
  mkdirSync(out, { recursive: true });
  const file = `Moss_${version}_${arch}.app.zip`;
  const zip = join(out, file);
  rmSync(zip, { force: true });
  run('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, zip]);
  const data = readFileSync(zip);
  const sha256 = createHash('sha256').update(data).digest('hex');
  const changelog = join(MOSS, 'CHANGELOG.md');
  const notes =
    o.notes ?? (existsSync(changelog) ? notesFor(readFileSync(changelog, 'utf8'), version) : '');
  const text = updateText({
    version,
    arch,
    file,
    sha256,
    bytes: statSync(zip).size,
    notes,
    published: new Date().toISOString(),
  });
  writeFileSync(join(out, FEED_FILE), signUpdate(text, keys));
  process.stdout.write(
    `Update ${version} (${arch}): ${zip}\n  sha256 ${sha256}\n  ${join(out, FEED_FILE)}, signed with Ed25519 and ML-DSA-65.\nPut both files side by side at the address of the feed.\n`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    // The message names a file or a step, never a key.
    process.stderr.write(`update failed: ${error.message}\n`);
    if (error.stderr) process.stderr.write(String(error.stderr));
    process.exit(1);
  }
}
