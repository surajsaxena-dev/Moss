/**
 * Vite plugin: give Moss the Rumi design tokens and fonts.
 *
 * - `virtual:rumi-design.css` holds the theme variables, the map looks and the
 *   @font-face rules.
 * - The font files come from node_modules/@rumi/design/fonts. In dev the
 *   plugin serves them. In a build it writes them to dist/fonts.
 *
 * @rumi/design ships TypeScript. Node does not strip the types of a file
 * under node_modules, so the hook of scripts/strip-types.ts loads it.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';
import '../scripts/strip-types.ts';

type Design = typeof import('@rumi/design');

const VIRTUAL_ID = 'virtual:rumi-design.css';
const RESOLVED_ID = '\0rumi-design.css';
const FONT_DIR = fileURLToPath(new URL('../node_modules/@rumi/design/fonts/', import.meta.url));
const FONT_URL = '/fonts/';

let design: Promise<Design> | null = null;

/** The design package, loaded once, after the hook that strips its types. */
function loadDesign(): Promise<Design> {
  design ??= import('@rumi/design');
  return design;
}

async function css(): Promise<string> {
  const { fontFaceCss, lookCss, themeCss } = await loadDesign();
  return [fontFaceCss((file) => `${FONT_URL}${file}`), themeCss(), lookCss()].join('\n\n');
}

export function rumiDesign(): Plugin {
  return {
    name: 'rumi-design',
    resolveId(id) {
      return id === VIRTUAL_ID ? RESOLVED_ID : undefined;
    },
    async load(id) {
      return id === RESOLVED_ID ? await css() : undefined;
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = req.url ?? '';
        if (!url.startsWith(FONT_URL)) return next();
        const name = url.slice(FONT_URL.length).split('?')[0] ?? '';
        loadDesign().then(
          ({ fontFiles }) => {
            const known = fontFiles.find((f) => f.file === name);
            if (!known) return next();
            res.setHeader('Content-Type', 'font/woff2');
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
            res.end(readFileSync(`${FONT_DIR}${known.file}`));
          },
          (error: unknown) => next(error),
        );
      });
    },
    async generateBundle() {
      const { fontFiles } = await loadDesign();
      for (const f of fontFiles) {
        this.emitFile({
          type: 'asset',
          fileName: `fonts/${f.file}`,
          source: readFileSync(`${FONT_DIR}${f.file}`),
        });
      }
    },
  };
}
