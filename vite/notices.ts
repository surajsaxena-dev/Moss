/**
 * THIRD-PARTY-NOTICES.txt in the bundle: the licenses of the open-source
 * packages that the build of Moss puts in it. Moss itself is proprietary
 * (LICENSE), but each of these packages keeps its own license, and most of
 * them ask for their notice in each copy.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';

interface Notice {
  name: string;
  version: string;
  license: string;
  text: string;
}

/** The fonts of Moss (src/design/fonts) are part of its bundle: each one keeps its OFL notice. */
const FONT_DIR = fileURLToPath(new URL('../src/design/fonts/', import.meta.url));
/** The Apache License 2.0, in full: a package that bundles Apache code must give it with its notice. */
const APACHE_LICENSE = readFileSync(
  fileURLToPath(new URL('./licenses/Apache-2.0.txt', import.meta.url)),
  'utf8',
).trim();

const FONT_NOTICES = [
  { name: 'Geist and Geist Mono (fonts)', file: 'OFL-geist.txt' },
  { name: 'Doto (font)', file: 'OFL-doto.txt' },
];

function fontNotices(): Notice[] {
  return FONT_NOTICES.map((f) => ({
    name: f.name,
    version: '',
    license: 'OFL-1.1',
    text: readFileSync(join(FONT_DIR, f.file), 'utf8').trim(),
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
          text: files.map((f) => readFileSync(join(dir, f), 'utf8').trim()).join('\n\n'),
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
    text: [
      'Copyright (c) Paper Design, Inc.',
      'https://github.com/paper-design/shaders',
      'Licensed under the Apache License, Version 2.0. The shaders are used without changes.',
      '',
      APACHE_LICENSE,
    ].join('\n'),
  };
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
      const list = [...found, ...paper, ...fontNotices()].sort((a, b) =>
        a.name.localeCompare(b.name),
      );
      const source = [
        'Moss includes the open-source packages below. Each one keeps its own license.',
        '',
        ...list.map(
          (n) =>
            `${'-'.repeat(72)}\n${`${n.name} ${n.version}`.trim()} (${n.license})\n\n${n.text || 'The package has no license file.'}\n`,
        ),
      ].join('\n');
      this.emitFile({ type: 'asset', fileName: 'THIRD-PARTY-NOTICES.txt', source });
    },
  };
}
