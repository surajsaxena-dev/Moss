/**
 * Vite plugin: decode the named character references of Markdown ("&nbsp;",
 * "&copy;") with a table, not with the DOM.
 *
 * The Markdown parser (micromark, mdast-util-from-markdown) uses the package
 * decode-named-character-reference. In a browser build it picks the DOM
 * version of that package, which sets `innerHTML` to a string. The CSP of a
 * Rumi app requires Trusted Types for such a write, so the parse would stop
 * at the first "&name;" in a Markdown cell. The plain version of the package
 * reads a table of the names (character-entities) and writes no HTML.
 */
import type { Plugin } from 'vite';

const PACKAGE = 'decode-named-character-reference';

export function plainEntities(): Plugin {
  return {
    name: 'moss-plain-entities',
    enforce: 'pre',
    async resolveId(id, importer, options) {
      if (id !== PACKAGE) return null;
      const resolved = await this.resolve(id, importer, { ...options, skipSelf: true });
      if (!resolved || !/[\\/]index\.dom\.js$/.test(resolved.id)) return resolved;
      return { ...resolved, id: resolved.id.replace(/index\.dom\.js$/, 'index.js') };
    },
  };
}
