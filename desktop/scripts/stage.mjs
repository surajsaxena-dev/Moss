/**
 * Stage the runtime of Moss Desktop in dist/stage. The app takes this folder
 * into its Resources folder.
 *
 *   node/      the official Node.js for macOS on Apple silicon, checked
 *              against the SHA-256 that this file pins (NODE_SHA256), and
 *              an empty OpenSSL config (openssl.cnf) for each Node.js run
 *   rumi/      the Rumi runtime: the kernel, the rumi command, the services
 *              that the kernel uses, the design files, the built desktop
 *              (solo mode) and the production packages
 *   moss/      the signed installer of Moss and its version (moss.json)
 *
 * The Rumi runtime keeps the layout of the checkout:
 * - Node runs the TypeScript of Rumi directly. It strips types only outside
 *   node_modules, so the Rumi packages stay real folders in their places
 *   (kernel/, cli/, services/...). The kernel starts its workers from files
 *   next to their sources, so each file keeps its place.
 * - The packages keep the layout of pnpm: each package is a real folder in
 *   node_modules/.pnpm, with links to its dependencies next to it. Each Rumi
 *   package has the same links to its dependencies as in the checkout. The
 *   sandbox of the workers expects this layout.
 * - The copy leaves out what the runtime does not use: tests, docs, source
 *   maps, type files, and the files of node-pty for other systems.
 *
 * The runtime comes from one fixed commit of Rumi, the one in runtime.lock.json,
 * and never from the files of your checkout: a change in Rumi reaches Moss only
 * when you move the lock. The build exports that commit into dist/cache, installs
 * its packages from the lockfile and builds its viewer there.
 *
 * Use: node scripts/stage.mjs [--rumi <checkout>] [--moss-installer <file>] [--no-shell-build]
 * RUMI_DIR also gives the git checkout of Rumi to take the commit from (default: ../../Rumi).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { compareVersions } from '../src/versions.js';

const DESKTOP = dirname(dirname(fileURLToPath(import.meta.url)));
const MOSS = dirname(DESKTOP);

/** The official Node.js of the app: the same major version as Rumi uses (25), for Apple silicon. */
export const NODE_VERSION = '25.9.0';
const NODE_DIST = `https://nodejs.org/dist/v${NODE_VERSION}`;
export const NODE_TARBALL = `node-v${NODE_VERSION}-darwin-arm64.tar.gz`;
/**
 * The SHA-256 of NODE_TARBALL, pinned here. The build never takes a checksum
 * from the same server as the file. This value came from
 * https://nodejs.org/dist/v25.9.0/SHASUMS256.txt over https on 2026-10-18,
 * and the tarball in dist/cache from 2026-10-17 has the same SHA-256. For a
 * new NODE_VERSION, take the value from SHASUMS256.txt.asc and check its
 * signature with the keys of the Node.js releasers first.
 */
export const NODE_SHA256 = 'e479f3c469d3d9303a44f00a8ea37a3788395d171bb8059c48a4bbbd2e371b59';

/** The Rumi packages of the runtime, with the parts of each one that the runtime uses. */
const WORKSPACE = [
  { dir: 'kernel', parts: ['package.json', 'bin', 'src'] },
  { dir: 'cli', parts: ['package.json', 'bin', 'src'] },
  { dir: 'services/agent', parts: ['package.json', 'src'] },
  { dir: 'services/apps', parts: ['package.json', 'src'] },
  { dir: 'services/engine', parts: ['package.json', 'src'] },
  { dir: 'services/gauge', parts: ['package.json', 'src'] },
  { dir: 'services/gitkit', parts: ['package.json', 'src'] },
  { dir: 'services/maps', parts: ['package.json', 'src', 'data'] },
  { dir: 'services/relay', parts: ['package.json', 'src'] },
  { dir: 'design', parts: ['package.json', 'src', 'fonts'] },
  // The kernel reads the built viewer and its stylesheet for the HTML export of a map.
  { dir: 'viewer', parts: ['package.json', 'dist', 'src/viewer.css'] },
];

/** Folders that the runtime never reads. */
const SKIP_DIRS = new Set([
  'test',
  'tests',
  '__tests__',
  'coverage',
  '.github',
  'example',
  'examples',
  'benchmark',
  'benchmarks',
]);

const LICENSE_FILE = /^(licen[cs]e|notice|copying|authors|third[-_]party)/i;

/** True for a file of a third-party package that the runtime does not need. */
function skipPackageFile(name, pkgName) {
  if (LICENSE_FILE.test(name)) return false;
  if (/\.(md|markdown|map|tsbuildinfo)$/i.test(name)) return true;
  // The TypeScript compiler of the language server needs its library files (lib.*.d.ts).
  const typescript = pkgName === 'typescript' || pkgName.startsWith('@typescript/');
  if (!typescript && /\.d\.[cm]?ts$/.test(name)) return true;
  return name === '.npmignore' || name === '.eslintrc' || name === '.editorconfig';
}

/** True for a source file of a Rumi package that the runtime does not need. */
function skipRumiFile(name) {
  return (
    /\.test\.[cm]?[jt]sx?$/.test(name) || name === 'vitest.config.ts' || name === 'tsconfig.json'
  );
}

/**
 * node-pty: only these files go into the app: the package file, the license,
 * lib/*.js (no tests, no Windows parts) and the prebuilt library for this
 * system. A sealed kernel loads node-pty from the app (kernel/src/term/runtime.ts).
 */
function keepPtyFile(rel) {
  const p = rel.split(sep).join('/');
  if (p === 'package.json' || p === 'LICENSE') return true;
  if (p.startsWith('prebuilds/darwin-arm64/')) return !p.endsWith('.pdb');
  return (
    p.startsWith('lib/') &&
    p.endsWith('.js') &&
    !p.endsWith('.test.js') &&
    !/windows|conpty|winpty/i.test(p)
  );
}

// ---- small file tools --------------------------------------------------------------------

function copyTree(from, to, keep, base = from) {
  const info = lstatSync(from);
  if (info.isSymbolicLink()) throw new Error(`A link in a package folder is not expected: ${from}`);
  if (info.isDirectory()) {
    for (const name of readdirSync(from)) {
      if (SKIP_DIRS.has(name) || name === 'node_modules') continue;
      copyTree(join(from, name), join(to, name), keep, base);
    }
    return;
  }
  if (!keep(relative(base, from), basename(from))) return;
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
  chmodSync(to, info.mode & 0o777);
}

function link(target, at) {
  mkdirSync(dirname(at), { recursive: true });
  rmSync(at, { force: true, recursive: true });
  symlinkSync(target, at);
}

function sizeOf(dir) {
  let bytes = 0;
  const walk = (p) => {
    const s = lstatSync(p);
    if (s.isDirectory()) for (const n of readdirSync(p)) walk(join(p, n));
    else if (s.isFile()) bytes += s.size;
  };
  walk(dir);
  return bytes;
}

const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

// ---- Node.js -----------------------------------------------------------------------------

async function download(url, file) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.part`, Buffer.from(await res.arrayBuffer()));
  rmSync(file, { force: true });
  execFileSync('/bin/mv', [`${file}.part`, file]);
}

/** Get the official Node.js and check it against the SHA-256 that this file pins. */
export async function stageNode(stage, cache) {
  const tarball = join(cache, NODE_TARBALL);
  const expected = NODE_SHA256;
  if (!existsSync(tarball) || sha256(tarball) !== expected) {
    console.log(`node: download ${NODE_TARBALL}`);
    await download(`${NODE_DIST}/${NODE_TARBALL}`, tarball);
  }
  const got = sha256(tarball);
  if (got !== expected)
    throw new Error(`The checksum of ${NODE_TARBALL} is wrong: ${got}, not ${expected}.`);
  console.log(`node: ${NODE_TARBALL} has the pinned SHA-256 (${expected.slice(0, 16)}…)`);
  const out = join(stage, 'node');
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, 'bin'), { recursive: true });
  const top = `node-v${NODE_VERSION}-darwin-arm64`;
  execFileSync('/usr/bin/tar', [
    '-xzf',
    tarball,
    '-C',
    out,
    '--strip-components',
    '1',
    `${top}/bin/node`,
    `${top}/LICENSE`,
  ]);
  // An empty OpenSSL config: each run of Node.js in the app reads it (--openssl-config).
  writeFileSync(join(out, 'openssl.cnf'), '', { mode: 0o644 });
  const version = execFileSync(join(out, 'bin', 'node'), ['--version'], {
    encoding: 'utf8',
  }).trim();
  if (version !== `v${NODE_VERSION}`) throw new Error(`The staged Node.js says ${version}.`);
  return join(out, 'bin', 'node');
}

// ---- the Rumi runtime --------------------------------------------------------------------

/** The production dependencies of a package.json, with the workspace links apart. */
function depsOf(pkgFile) {
  const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
  return Object.keys({ ...(pkg.dependencies ?? {}), ...(pkg.optionalDependencies ?? {}) });
}

/** The entries of a node_modules folder, with the scope folders opened: "zod", "@lezer/lr". */
function entries(nodeModules) {
  if (!existsSync(nodeModules)) return [];
  const out = [];
  for (const name of readdirSync(nodeModules)) {
    if (name.startsWith('.')) continue;
    if (name.startsWith('@')) {
      for (const sub of readdirSync(join(nodeModules, name))) out.push(`${name}/${sub}`);
    } else out.push(name);
  }
  return out;
}

/**
 * The packages of the runtime, from the links of the Rumi packages. Each
 * package is a folder in node_modules/.pnpm of the checkout; its own
 * dependencies are the links next to it.
 */
function packageClosure(rumi) {
  const store = realpathSync(join(rumi, 'node_modules', '.pnpm'));
  /** real folder → its name */
  const found = new Map();
  const queue = [];
  const add = (real, name) => {
    if (!real.startsWith(`${store}${sep}`)) return;
    if (found.has(real)) return;
    found.set(real, name);
    queue.push([real, name]);
  };
  for (const ws of WORKSPACE) {
    const dir = join(rumi, ws.dir);
    for (const dep of depsOf(join(dir, 'package.json'))) {
      const at = join(dir, 'node_modules', dep);
      if (!existsSync(at)) continue;
      add(realpathSync(at), dep);
    }
  }
  while (queue.length) {
    const [real, name] = queue.shift();
    // The folder of the package entry in the store: <store>/<entry>/node_modules/<name>.
    const holder = name.startsWith('@') ? dirname(dirname(real)) : dirname(real);
    for (const dep of entries(holder)) {
      if (dep === name) continue;
      add(realpathSync(join(holder, dep)), dep);
    }
  }
  return { store, found };
}

/** Copy the Rumi packages and their production packages into stage/rumi. */
export function stageRumi(stage, rumi) {
  const out = join(stage, 'rumi');
  for (const ws of WORKSPACE) rmSync(join(out, ws.dir), { recursive: true, force: true });
  rmSync(join(out, 'node_modules'), { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  writeFileSync(
    join(out, 'package.json'),
    `${JSON.stringify({ name: 'rumi-runtime', private: true, type: 'module' }, null, 2)}\n`,
  );
  // The Rumi packages: real folders, in their places.
  for (const ws of WORKSPACE) {
    for (const part of ws.parts) {
      const from = join(rumi, ws.dir, part);
      if (!existsSync(from)) throw new Error(`${from} is not there. Build the checkout first.`);
      copyTree(from, join(out, ws.dir, part), (_rel, name) => !skipRumiFile(name));
    }
  }
  // The packages, in the layout of pnpm.
  const { store, found } = packageClosure(rumi);
  const outStore = join(out, 'node_modules', '.pnpm');
  for (const [real, name] of found) {
    const rel = relative(store, real);
    const keep =
      name === 'node-pty' ? (r) => keepPtyFile(r) : (_r, file) => !skipPackageFile(file, name);
    copyTree(real, join(outStore, rel), keep);
    // The package manager unpacks the spawn helper of node-pty with no execute bit. The kernel
    // of the app runs it from the app, so it gets the bit here.
    if (name === 'node-pty') {
      const helper = join(outStore, rel, 'prebuilds', 'darwin-arm64', 'spawn-helper');
      if (existsSync(helper)) chmodSync(helper, 0o755);
    }
  }
  // The links of each package to its dependencies, next to it.
  const holders = new Set(
    [...found].map(([real, name]) =>
      name.startsWith('@') ? dirname(dirname(real)) : dirname(real),
    ),
  );
  for (const holder of holders) {
    for (const dep of entries(holder)) {
      const at = join(holder, dep);
      if (!lstatSync(at).isSymbolicLink()) continue;
      if (!found.has(realpathSync(at))) continue;
      link(readlinkSync(at), join(outStore, relative(store, at)));
    }
  }
  // The links of the Rumi packages: their packages, and the other Rumi packages.
  const staged = new Set(WORKSPACE.map((w) => w.dir));
  for (const ws of WORKSPACE) {
    const dir = join(rumi, ws.dir);
    for (const dep of depsOf(join(dir, 'package.json'))) {
      const at = join(dir, 'node_modules', dep);
      if (!existsSync(at) || !lstatSync(at).isSymbolicLink()) continue;
      const real = realpathSync(at);
      const inRumi = relative(realpathSync(rumi), real);
      const usable = found.has(real) || staged.has(inRumi.split(sep).join('/'));
      if (usable) link(readlinkSync(at), join(out, ws.dir, 'node_modules', dep));
    }
  }
  // Each link must lead to a staged folder.
  const broken = [];
  const check = (p) => {
    const s = lstatSync(p);
    if (s.isSymbolicLink()) {
      if (!existsSync(p)) broken.push(relative(out, p));
      return;
    }
    if (s.isDirectory()) for (const n of readdirSync(p)) check(join(p, n));
  };
  check(out);
  if (broken.length) throw new Error(`Broken links in the stage: ${broken.slice(0, 5).join(', ')}`);
  return { packages: found.size };
}

/** Build the desktop of the checkout (with solo mode) into the stage. */
export function stageShell(stage, rumi, build) {
  const out = join(stage, 'rumi', 'shell', 'dist');
  rmSync(out, { recursive: true, force: true });
  if (build) {
    execFileSync('pnpm', ['exec', 'vite', 'build', '--outDir', out, '--emptyOutDir'], {
      cwd: join(rumi, 'shell'),
      stdio: ['ignore', 'ignore', 'inherit'],
    });
  } else {
    copyTree(join(rumi, 'shell', 'dist'), out, () => true);
  }
  const index = readFileSync(join(out, 'index.html'), 'utf8');
  if (!existsSync(join(out, 'assets')) || !index.includes('<div id="root">'))
    throw new Error('The desktop did not build.');
  // Solo mode must be in this build.
  const js = readdirSync(join(out, 'assets')).filter((f) => f.endsWith('.js'));
  if (!js.some((f) => readFileSync(join(out, 'assets', f), 'utf8').includes('rumi-solo')))
    throw new Error('The desktop of the checkout has no solo mode. Use a newer checkout of Rumi.');
}

/** The commit of Rumi that the runtime comes from (runtime.lock.json). */
export function runtimeLock() {
  const lock = JSON.parse(readFileSync(join(DESKTOP, 'runtime.lock.json'), 'utf8'));
  if (!/^[0-9a-f]{40}$/.test(String(lock.commit)))
    throw new Error('runtime.lock.json needs the full commit of Rumi.');
  return { tag: String(lock.tag ?? ''), commit: String(lock.commit) };
}

/**
 * The Rumi of the lock, in dist/cache/rumi-<commit>: the files of that commit
 * from `git archive`, its packages from its lockfile and its built viewer. A
 * finished copy stays for the next build.
 */
export function pinnedRumi(checkout, cache, commit) {
  const dir = join(cache, `rumi-${commit}`);
  const done = join(dir, '.runtime-commit');
  if (existsSync(done) && readFileSync(done, 'utf8').trim() === commit) return dir;
  try {
    execFileSync('git', ['-C', checkout, 'cat-file', '-e', `${commit}^{commit}`], {
      stdio: 'ignore',
    });
  } catch {
    throw new Error(`${checkout} does not have the Rumi commit ${commit}. Fetch Rumi first.`);
  }
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const tar = `${dir}.tar`;
  execFileSync('git', ['-C', checkout, 'archive', '--format=tar', '-o', tar, commit]);
  execFileSync('tar', ['-xf', tar, '-C', dir]);
  rmSync(tar, { force: true });
  const quiet = { cwd: dir, stdio: ['ignore', 'ignore', 'inherit'] };
  execFileSync('pnpm', ['install', '--frozen-lockfile', '--prefer-offline'], quiet);
  execFileSync('pnpm', ['--filter', '@rumi/viewer', 'run', 'build'], quiet);
  writeFileSync(done, `${commit}\n`);
  return dir;
}

/** The Rumi of the lock, from the checkout that you give (--rumi, RUMI_DIR or ../../Rumi). */
export function lockedRumi(options = {}) {
  const checkout = resolve(options.rumi ?? process.env.RUMI_DIR ?? join(MOSS, '..', 'Rumi'));
  if (!existsSync(join(checkout, '.git')))
    throw new Error(`${checkout} is not a git checkout of Rumi. Give --rumi or RUMI_DIR.`);
  const lock = runtimeLock();
  const dir = pinnedRumi(checkout, join(DESKTOP, 'dist', 'cache'), lock.commit);
  console.log(`lock: Rumi ${lock.tag} (${lock.commit.slice(0, 12)})`);
  return dir;
}

/** The newest installer of Moss in Moss/release, or the one that you give. */
export function findMossInstaller(given) {
  if (given) return resolve(given);
  const release = join(MOSS, 'release');
  const found = readdirSync(release)
    .map((name) => /^Moss-(\d+\.\d+\.\d+(?:-[\w.]+)?)\.rumiapp$/.exec(name))
    .filter(Boolean)
    .sort((a, b) => compareVersions(b[1], a[1]));
  if (!found.length)
    throw new Error(`No Moss-<version>.rumiapp in ${release}. Run "pnpm pack:app" in Moss.`);
  return join(release, found[0][0]);
}

/** The installer of Moss, and its id and version for the app. */
export function stageMoss(stage, installer) {
  const m = /^Moss-(\d+\.\d+\.\d+(?:-[\w.]+)?)\.rumiapp$/.exec(basename(installer));
  if (!m) throw new Error(`The installer must have the name Moss-<version>.rumiapp: ${installer}`);
  const out = join(stage, 'moss');
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  copyFileSync(installer, join(out, basename(installer)));
  const info = { id: 'moss', version: m[1], file: basename(installer), sha256: sha256(installer) };
  writeFileSync(join(out, 'moss.json'), `${JSON.stringify(info, null, 2)}\n`);
  return info;
}

/**
 * A short check of the stage: the official Node.js runs the rumi command, and
 * loads every module that the kernel imports, so a Rumi package missing from
 * WORKSPACE fails the build and not the start of the app.
 */
export function checkStage(stage) {
  const node = join(stage, 'node', 'bin', 'node');
  const cli = join(stage, 'rumi', 'cli', 'bin', 'rumi.mjs');
  const env = { PATH: '/usr/bin:/bin', HOME: process.env.HOME ?? '/' };
  const version = execFileSync(node, [cli, '--version'], { encoding: 'utf8', env }).trim();
  const boot = pathToFileURL(resolve(stage, 'rumi', 'kernel', 'src', 'boot.ts')).href;
  execFileSync(
    node,
    [
      '--disable-warning=ExperimentalWarning',
      '--input-type=module',
      '-e',
      'await import(process.argv[1])',
      boot,
    ],
    { encoding: 'utf8', env, stdio: ['ignore', 'ignore', 'pipe'] },
  );
  return version;
}

export async function stage(options = {}) {
  const dir = join(DESKTOP, 'dist', 'stage');
  const cache = join(DESKTOP, 'dist', 'cache');
  mkdirSync(dir, { recursive: true });
  const started = Date.now();
  await stageNode(dir, cache);
  const rumi = lockedRumi(options);
  const { packages } = stageRumi(dir, rumi);
  console.log(`rumi: ${WORKSPACE.length} Rumi packages and ${packages} packages`);
  stageShell(dir, rumi, options.shellBuild !== false);
  console.log('shell: the desktop with solo mode');
  const moss = stageMoss(dir, findMossInstaller(options.mossInstaller));
  console.log(`moss: Moss ${moss.version} (${moss.file})`);
  console.log(`check: rumi ${checkStage(dir)} runs with the staged Node.js`);
  for (const part of ['node', 'rumi', 'moss'])
    console.log(`size: ${part} ${mb(sizeOf(join(dir, part)))}`);
  console.log(`stage: ${dir} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  return dir;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      rumi: { type: 'string' },
      'moss-installer': { type: 'string' },
      'no-shell-build': { type: 'boolean', default: false },
    },
  });
  await stage({
    rumi: values.rumi,
    mossInstaller: values['moss-installer'],
    shellBuild: !values['no-shell-build'],
  });
}
