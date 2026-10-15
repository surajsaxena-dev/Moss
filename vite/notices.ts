/**
 * THIRD-PARTY-NOTICES.txt in the bundle: the licenses of the open-source
 * packages that the build of Moss puts in it. Moss itself is proprietary
 * (LICENSE), but each of these packages keeps its own license, and most of
 * them ask for their notice in each copy.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Plugin } from 'vite';

interface Notice {
  name: string;
  version: string;
  license: string;
  text: string;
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
        const licenseFile = readdirSync(dir).find((f) =>
          /^(licen[cs]e|copying|notice)(\.|$)/i.test(f),
        );
        return {
          name: pkg.name,
          version: pkg.version,
          license: typeof pkg.license === 'string' ? pkg.license : 'see the package',
          text: licenseFile ? readFileSync(join(dir, licenseFile), 'utf8').trim() : '',
        };
      }
    }
    dir = dirname(dir);
  }
  return null;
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
      const list = [...notices.values()].sort((a, b) => a.name.localeCompare(b.name));
      const source = [
        'Moss includes the open-source packages below. Each one keeps its own license.',
        '',
        ...list.map(
          (n) =>
            `${'-'.repeat(72)}\n${n.name} ${n.version} (${n.license})\n\n${n.text || 'The package has no license file.'}\n`,
        ),
      ].join('\n');
      this.emitFile({ type: 'asset', fileName: 'THIRD-PARTY-NOTICES.txt', source });
    },
  };
}
