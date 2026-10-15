/**
 * The outline of a file for the Outline pane of the "science" engine: its
 * cells ("# %%"), classes and functions, with their lines. The function is
 * pure, so the tests can check it with no browser.
 */

export interface OutlineItem {
  kind: 'cell' | 'class' | 'function';
  name: string;
  /** The line, 1-based. */
  line: number;
  /** The depth from the indent: 0 at the left edge. */
  depth: number;
}

const PY = /^(\s*)(?:async\s+def|def|class)\s+([A-Za-z_]\w*)/;
const PY_CLASS = /^\s*class\s/;
const JS_FN = /^(\s*)(?:export\s+)?(?:default\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/;
const JS_CLASS = /^(\s*)(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/;
const R_FN = /^(\s*)([A-Za-z.][\w.]*)\s*(?:<-|=)\s*function\b/;
const JULIA = /^(\s*)(?:function|struct|mutable\s+struct|module)\s+([A-Za-z_][\w!]*)/;
const CELL = /^\s*(?:#|\/\/)\s*%%(.*)$/;

/** The cells, classes and functions of a text, by the extension of its file. */
export function outlineOf(text: string, path: string): OutlineItem[] {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  const out: OutlineItem[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length && out.length < 2000; i++) {
    const line = lines[i] as string;
    const cell = CELL.exec(line);
    if (cell) {
      out.push({
        kind: 'cell',
        name: cell[1]?.trim() || `Cell at line ${i + 1}`,
        line: i + 1,
        depth: 0,
      });
      continue;
    }
    let m: RegExpExecArray | null = null;
    let kind: OutlineItem['kind'] = 'function';
    if (ext === 'py' || ext === 'pyi') {
      m = PY.exec(line);
      if (m && PY_CLASS.test(line)) kind = 'class';
    } else if (['js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'mts', 'cts'].includes(ext)) {
      m = JS_CLASS.exec(line);
      if (m) kind = 'class';
      else m = JS_FN.exec(line);
    } else if (ext === 'r') {
      m = R_FN.exec(line);
    } else if (ext === 'jl') {
      m = JULIA.exec(line);
      if (m && /^\s*(?:mutable\s+)?struct\s/.test(line)) kind = 'class';
    }
    if (!m) continue;
    const indent = (m[1] ?? '').replace(/\t/g, '    ').length;
    out.push({ kind, name: m[2] as string, line: i + 1, depth: Math.floor(indent / 4) });
  }
  return out;
}
