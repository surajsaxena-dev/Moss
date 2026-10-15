/**
 * File paths in the output of a terminal, for example "src/app.ts:12:4" in a
 * test failure. A click on one opens the file in Moss. The functions
 * are pure, so the tests can check them with no browser.
 */

export interface PathHit {
  /** The place of the path in the line (from, to). */
  start: number;
  end: number;
  text: string;
  path: string;
  line: number | null;
  column: number | null;
}

/**
 * A relative path with a file extension, with an optional ":line" and
 * ":line:column" (or "(line,column)"). It does not start inside a word, a
 * URL or another path.
 */
const PATH =
  /(?<![\w/.@:-])((?:\.{1,2}\/)*(?:[\w@+-][\w@.+-]*\/)*[\w@+-][\w@.+-]*\.[A-Za-z][A-Za-z0-9]{0,9})(?::(\d{1,7})(?::(\d{1,5}))?|\((\d{1,7}),(\d{1,5})\))?/g;

const CODE_EXT =
  /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|pyi|go|rs|swift|java|kt|kts|rb|php|c|h|cc|cpp|hpp|cs|m|mm|r|json|ya?ml|toml|md|mdx|txt|html?|css|scss|sh|bash|zsh|sql|xml|gradle|vue|svelte|lock|cfg|ini|conf|csv|tsv)$/i;

export function findPaths(line: string): PathHit[] {
  const hits: PathHit[] = [];
  for (const m of line.matchAll(PATH)) {
    const start = m.index ?? 0;
    const path = m[1] as string;
    // A host name of a URL, or an email address, is not a path.
    const before = line.slice(Math.max(0, start - 3), start);
    if (before.endsWith('://') || /^www\./.test(path)) continue;
    // A name with no folder needs a known extension ("e.g" is not a file).
    if (!path.includes('/') && !CODE_EXT.test(path)) continue;
    const lineNo = m[2] ?? m[4];
    const col = m[3] ?? m[5];
    hits.push({
      start,
      end: start + m[0].length,
      text: m[0],
      path,
      line: lineNo ? Number(lineNo) : null,
      column: col ? Number(col) : null,
    });
  }
  return hits;
}

/** The repo path of a path in a terminal folder. Null when it leaves the repo. */
export function resolvePath(cwd: string | null, path: string): string | null {
  if (cwd === null || path.startsWith('/')) return null;
  const parts = cwd ? cwd.split('/').filter(Boolean) : [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.length > 0 ? parts.join('/') : null;
}
