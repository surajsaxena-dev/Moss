/**
 * THIRD-PARTY-NOTICES.txt in the bundle: the licenses of the open-source
 * packages that the build of Moss puts in it: the npm packages of the screens,
 * the fonts, and the Rust crates of the app (Moss.app is one binary, with
 * Enigma inside). Moss itself is proprietary (LICENSE), but each of these
 * packages keeps its own license, and most of them ask for their notice in
 * each copy.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';

interface Notice {
  name: string;
  version: string;
  license: string;
  /** Its license files, each on its own: packages that ship the same file share one copy of it. */
  texts: string[];
  /** Where its source code is, when the license asks Moss to say so (MPL-2.0). */
  source?: string;
}

/** The fonts of Moss (src/design/fonts) are part of its bundle: each one keeps its OFL notice. */
const FONT_DIR = fileURLToPath(new URL('../src/design/fonts/', import.meta.url));
const licenseText = (id: string) =>
  readFileSync(fileURLToPath(new URL(`./licenses/${id}.txt`, import.meta.url)), 'utf8').trim();
/** The Apache License 2.0, in full: a package that bundles Apache code must give it with its notice. */
const APACHE_LICENSE = licenseText('Apache-2.0');
/**
 * The standard texts that Moss gives for a crate that ships no license file, in the order Moss
 * chooses among the licenses that a crate offers. MIT and BSD-3-Clause have no copyright line here:
 * the authors of the crate go above them.
 */
const STANDARD_LICENSES = ['MIT', 'Apache-2.0', 'BSD-3-Clause', 'MPL-2.0'];
/** The Rust workspace of Moss: the app and Enigma. */
const WORKSPACE = fileURLToPath(new URL('../Cargo.toml', import.meta.url));
/** The Mac app runs on Apple silicon: the crates of other platforms are not in it. */
const TARGET = 'aarch64-apple-darwin';

const FONT_NOTICES = [
  { name: 'Geist and Geist Mono (fonts)', file: 'OFL-geist.txt' },
  { name: 'Doto (font)', file: 'OFL-doto.txt' },
];

function fontNotices(): Notice[] {
  return FONT_NOTICES.map((f) => ({
    name: f.name,
    version: '',
    license: 'OFL-1.1',
    texts: [readFileSync(join(FONT_DIR, f.file), 'utf8').trim()],
  }));
}

/** The folder of the package of a file under node_modules: the nearest package.json with a name. */
function packageOf(file: string): Notice | null {
  let dir = dirname(file);
  while (dir.includes('node_modules') && dir !== dirname(dir)) {
    const json = join(dir, 'package.json');
    if (existsSync(json)) {
      const pkg = JSON.parse(readFileSync(json, 'utf8')) as {
        name?: string;
        version?: string;
        license?: unknown;
      };
      if (pkg.name && pkg.version) {
        // The license, and the NOTICE that Apache and some others ask for with it.
        const files = readdirSync(dir)
          .filter((f) => /^(licen[cs]e|copying|notice)(\.|$)/i.test(f))
          .sort();
        return {
          name: pkg.name,
          version: pkg.version,
          license: typeof pkg.license === 'string' ? pkg.license : 'see the package',
          texts: files.map((f) => readFileSync(join(dir, f), 'utf8').trim()),
        };
      }
    }
    dir = dirname(dir);
  }
  return null;
}

/**
 * metal-fx has the "liquidMetal" shader of Paper Design inside its bundle, "consumed unmodified"
 * (Apache-2.0, see the NOTICE of the package). So Moss gives that notice and the license itself.
 */
function paperNotice(): Notice {
  return {
    name: 'Paper Shaders (the liquidMetal shader and the sizing vertex shader inside metal-fx)',
    version: '0.0.80',
    license: 'Apache-2.0',
    texts: [
      [
        'Copyright (c) Paper Design, Inc.',
        'https://github.com/paper-design/shaders',
        'Licensed under the Apache License, Version 2.0. The shaders are used without changes.',
        '',
        APACHE_LICENSE,
      ].join('\n'),
    ],
  };
}

interface CratePackage {
  id: string;
  name: string;
  version: string;
  license: string | null;
  license_file: string | null;
  manifest_path: string;
  authors: string[];
  repository: string | null;
}

interface CargoMetadata {
  packages: CratePackage[];
  workspace_members: string[];
  resolve: {
    nodes: Array<{
      id: string;
      deps: Array<{ pkg: string; dep_kinds: Array<{ kind: string | null }> }>;
    }>;
  };
}

/** The license that Moss takes for a crate with no file: one of those it offers, or null. */
export function chosenLicense(expression: string): string | null {
  // "A AND B" needs both texts, and the crate's own file says how they go together.
  if (/\bAND\b/.test(expression)) return null;
  const offered = expression.split(/\s+OR\s+|\//).map((l) => l.replace(/[()]/g, '').trim());
  return STANDARD_LICENSES.find((l) => offered.includes(l)) ?? null;
}

function licenseFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((f) => /^(licen[cs]e|copying|notice)([-_.]|$)/i.test(f))
    .filter((f) => statSync(join(dir, f)).isFile())
    .sort();
}

/** The notice of a crate: its own license files, or the standard text of the license it offers. */
function crateNotice(p: CratePackage): Notice {
  const dir = dirname(p.manifest_path);
  const expression = p.license ?? 'no license given';
  const files = licenseFiles(dir);
  if (files.length === 0 && p.license_file) files.push(p.license_file);
  const source = /\bMPL-2\.0\b/.test(expression) ? (p.repository ?? undefined) : undefined;
  if (files.length > 0) {
    const texts = files.map((f) => readFileSync(join(dir, f), 'utf8').trim());
    return { name: p.name, version: p.version, license: expression, texts, source };
  }
  const chosen = chosenLicense(expression);
  if (!chosen) {
    throw new Error(
      `The crate ${p.name} ${p.version} ships no license file, and Moss has no text for "${expression}".`,
    );
  }
  const holders =
    p.authors.length > 0 ? p.authors.join(', ') : `see ${p.repository ?? 'crates.io'}`;
  const copyright =
    chosen === 'MIT' || chosen === 'BSD-3-Clause' ? `Copyright (c) ${holders}\n\n` : '';
  return {
    name: p.name,
    version: p.version,
    license: chosen === expression ? expression : `${expression}; Moss uses ${chosen}`,
    texts: [
      `The crate ships no license file: this is the standard text of its license.\n\n${copyright}${licenseText(chosen)}`,
    ],
    source,
  };
}

/**
 * The crates in the binary of Moss.app: what the app (moss-app) uses, crate after crate, without
 * the crates that only build it or test it, and without the crates of Moss itself.
 */
function crateNotices(): Notice[] {
  const metadata = JSON.parse(
    execFileSync(
      'cargo',
      [
        'metadata',
        '--format-version',
        '1',
        '--locked',
        '--offline',
        '--filter-platform',
        TARGET,
        '--manifest-path',
        WORKSPACE,
      ],
      { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
    ),
  ) as CargoMetadata;
  const byId = new Map(metadata.packages.map((p) => [p.id, p]));
  const nodes = new Map(metadata.resolve.nodes.map((n) => [n.id, n]));
  const app = metadata.packages.find((p) => p.name === 'moss-app');
  if (!app) throw new Error('The Rust workspace has no moss-app.');
  const seen = new Set([app.id]);
  const todo = [app.id];
  for (let id = todo.pop(); id !== undefined; id = todo.pop()) {
    for (const dep of nodes.get(id)?.deps ?? []) {
      if (seen.has(dep.pkg) || !dep.dep_kinds.some((k) => k.kind === null)) continue;
      seen.add(dep.pkg);
      todo.push(dep.pkg);
    }
  }
  const ours = new Set(metadata.workspace_members);
  return [...seen]
    .filter((id) => !ours.has(id))
    .map((id) => byId.get(id))
    .filter((p): p is CratePackage => p !== undefined)
    .map(crateNotice);
}

/**
 * One block for each license file, with every package that ships it above it: the text of the
 * Apache License, for one, shows once and not for each of hundreds of crates. Two files that differ
 * only in their spaces are the same file.
 */
function render(list: Notice[]): string {
  const groups = new Map<string, { text: string; ns: Notice[] }>();
  for (const n of list) {
    for (const text of n.texts.length > 0 ? n.texts : ['']) {
      const key = text.replace(/\s+/g, ' ');
      const group = groups.get(key) ?? { text, ns: [] };
      if (!group.ns.includes(n)) group.ns.push(n);
      groups.set(key, group);
    }
  }
  const blocks = [...groups.values()]
    .map(({ text, ns }) => ({
      text,
      ns: ns.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version)),
    }))
    .sort((a, b) => (a.ns[0] as Notice).name.localeCompare((b.ns[0] as Notice).name));
  const line = (n: Notice) =>
    `${`${n.name} ${n.version}`.trim()} (${n.license})${n.source ? `, source code: ${n.source}` : ''}`;
  return [
    'Moss includes the open-source packages below. Each one keeps its own license.',
    '',
    ...blocks.map(
      ({ text, ns }) =>
        `${'-'.repeat(72)}\n${ns.map(line).join('\n')}\n\n${text || 'The package has no license file.'}\n`,
    ),
  ].join('\n');
}

export function thirdPartyNotices(): Plugin {
  return {
    name: 'moss-third-party-notices',
    apply: 'build',
    generateBundle() {
      const notices = new Map<string, Notice>();
      for (const id of this.getModuleIds()) {
        const file = (id.split('?')[0] ?? '').replace(/^\0/, '');
        if (!file.includes('/node_modules/')) continue;
        const notice = packageOf(file);
        if (notice) notices.set(`${notice.name}@${notice.version}`, notice);
      }
      const found = [...notices.values()];
      const paper = found.some((n) => n.name === 'metal-fx') ? [paperNotice()] : [];
      let crates: Notice[] = [];
      try {
        crates = crateNotices();
      } catch (error) {
        // The build of the app (the Tauri CLI runs it) gives every notice, or it stops. A build of
        // the screens alone, on a machine with no cargo, goes on.
        if (process.env.TAURI_ENV_PLATFORM) throw error;
        this.warn(`THIRD-PARTY-NOTICES.txt has no Rust crates: ${(error as Error).message}`);
      }
      const source = render([...found, ...paper, ...fontNotices(), ...crates]);
      this.emitFile({ type: 'asset', fileName: 'THIRD-PARTY-NOTICES.txt', source });
    },
  };
}
