/**
 * Vite plugin: give Moss its design tokens and fonts (src/design).
 *
 * - `virtual:moss-design.css` holds the theme variables and the @font-face rules.
 * - The font files come from src/design/fonts. In dev the plugin serves them.
 *   In a build it writes them to dist/fonts, each with its license (OFL).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';
import { fontFaceCss, themeCss } from '../src/design/css.ts';
import { fontFiles } from '../src/design/tokens.ts';

const VIRTUAL_ID = 'virtual:moss-design.css';
const RESOLVED_ID = '\0moss-design.css';
const FONT_DIR = fileURLToPath(new URL('../src/design/fonts/', import.meta.url));
const FONT_URL = '/fonts/';

function css(): string {
  return [fontFaceCss((file) => `${FONT_URL}${file}`), themeCss()].join('\n\n');
}

export function mossDesign(): Plugin {
  return {
    name: 'moss-design',
    resolveId(id) {
      return id === VIRTUAL_ID ? RESOLVED_ID : undefined;
    },
    load(id) {
      return id === RESOLVED_ID ? css() : undefined;
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = req.url ?? '';
        if (!url.startsWith(FONT_URL)) return next();
        const name = url.slice(FONT_URL.length).split('?')[0] ?? '';
        const known = fontFiles.find((f) => f.file === name);
        if (!known) return next();
        res.setHeader('Content-Type', 'font/woff2');
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        res.end(readFileSync(`${FONT_DIR}${known.file}`));
      });
    },
    generateBundle() {
      // The font files, and the license that goes with each copy of them.
      for (const file of [
        ...fontFiles.map((f) => f.file),
        ...readdirSync(FONT_DIR).filter((f) => f.startsWith('OFL-')),
      ]) {
        this.emitFile({
          type: 'asset',
          fileName: `fonts/${file}`,
          source: readFileSync(`${FONT_DIR}${file}`),
        });
      }
    },
  };
}
