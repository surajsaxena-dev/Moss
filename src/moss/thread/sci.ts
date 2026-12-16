/**
 * The pure parts of Threadwork for Atman (thread/Science.tsx):
 *
 * - the short tag of the type of a value ("frame", "series", "array"…),
 * - the name of a kernel for its chip ("Python 3.13"),
 * - the lines of the cell that a run ran, and the line in it that sets a value
 *   (a thread starts there),
 * - the levels of a strip of cells, the small picture of a table,
 * - the panes of the right column and of the bottom panel.
 *
 * Nothing here touches the page, so the unit tests check it with no browser.
 */
import { cellIo } from '../notebook/threads.ts';

/** The short tags of some types. Any other type keeps its own name. */
const TAGS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^DataFrame$/, 'frame'],
  [/^Series$/, 'series'],
  [/^(ndarray|matrix|MaskedArray)$/, 'array'],
  [/Index$/, 'index'],
  [/^(Timestamp|Timedelta|Period|datetime|date|time|timedelta|datetime64|timedelta64)$/, 'time'],
  [/^(str|bytes)$/, 'text'],
  [/^(Figure|Axes|AxesSubplot)$/, 'figure'],
];

/** A short tag for the type of a value: "frame", "series", "array", "time", "text", or the type itself. */
export function typeTag(type: string): string {
  const t = type.trim();
  for (const [re, tag] of TAGS) if (re.test(t)) return tag;
  if (!t) return 'value';
  return t.length > 9 ? `${t.slice(0, 8)}…` : t;
}

/**
 * The name of a kernel for its chip. A Python kernel tells its version in its
 * banner ("Python 3.13.3 (main, …)"): then the chip says "Python 3.13".
 * Otherwise it is the name of the kernel itself.
 */
export function kernelLabel(displayName: string, banner: string | null | undefined): string {
  const m = banner ? /^\s*Python (\d+\.\d+)(?:\.\d+)?\b/m.exec(banner) : null;
  if (m && /python/i.test(displayName)) return `Python ${m[1]}`;
  return displayName;
}

const CELL_TITLE = /^\s*#\s*(?:%%|In\[[^\]]*\]:?|<codecell>)\s*(.*)$/;

/**
 * The lines (from 0) of the cell of a script with a title: its mark line
 * ("# %% Weekly totals") and its last line. A cell with no title is "Cell at
 * line N", as the run river names it. Null: no cell has that title.
 */
export function cellLinesOf(
  lines: readonly string[],
  title: string,
): { first: number; last: number } | null {
  let first = -1;
  for (let i = 0; i < lines.length; i++) {
    const m = CELL_TITLE.exec(lines[i] ?? '');
    if (!m) continue;
    if (first >= 0) return { first, last: i - 1 };
    const own = m[1]?.trim() || `Cell at line ${i + 1}`;
    if (own === title.trim()) first = i;
  }
  return first >= 0 ? { first, last: lines.length - 1 } : null;
}

/**
 * The first line (from 0) between two lines (both in) that sets a name: an
 * assignment, an import, a "for" target, a "def" or a "class" (as the Loom
 * of Zeal reads it, notebook/threads.ts). Moss reads the code (nothing runs),
 * so it is a help, not a proof.
 */
export function assignLineOf(
  lines: readonly string[],
  name: string,
  from: number,
  to: number,
): number | null {
  const last = Math.min(to, lines.length - 1);
  for (let i = Math.max(0, from); i <= last; i++) {
    const text = (lines[i] ?? '').trim();
    if (!text || text.startsWith('#') || !text.includes(name)) continue;
    // A line that opens a block ("for x in rows:") parses with a body to close it.
    const code = text.endsWith(':') ? `${text}\n  pass` : text;
    if (cellIo(code).writes.includes(name)) return i;
  }
  return null;
}

/** A number of a cell of a table: a number, or the text of a number ("1,204.5"). */
function numberOf(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  const t = v.replace(/[,_\s]/g, '');
  return /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(t) ? Number(t) : null;
}

/**
 * The small picture of a table: the first rows and columns as levels from 0
 * to 1. Each column has its own scale, from all the rows given. A cell that
 * is not a number has no level (null).
 */
export function stripOf(
  rows: ReadonlyArray<ReadonlyArray<unknown>>,
  maxRows = 3,
  maxCols = 6,
): Array<Array<number | null>> {
  const cols = Math.min(maxCols, Math.max(0, ...rows.map((r) => r.length)));
  const scale: Array<[number, number] | null> = [];
  for (let j = 0; j < cols; j++) {
    let lo = Number.POSITIVE_INFINITY;
    let hi = Number.NEGATIVE_INFINITY;
    for (const r of rows) {
      const v = numberOf(r[j]);
      if (v === null) continue;
      lo = Math.min(lo, v);
      hi = Math.max(hi, v);
    }
    scale.push(lo <= hi ? [lo, hi] : null);
  }
  return rows.slice(0, maxRows).map((r) =>
    Array.from({ length: cols }, (_, j) => {
      const v = numberOf(r[j]);
      const s = scale[j];
      if (v === null || !s) return null;
      return s[1] === s[0] ? 0.5 : (v - s[0]) / (s[1] - s[0]);
    }),
  );
}

/** True for a value with two sides (a table, or an array of two dimensions): it gets a strip. */
export function isTable(type: string, size: string): boolean {
  if (type === 'DataFrame') return true;
  return type === 'ndarray' && /^\d+ x \d+$/.test(size.trim());
}

/** The panes of the right column. Plots have their own panel under it. */
export type SidePane = 'variables' | 'files' | 'outline' | 'find' | 'debugger' | 'problems';
/** The panes of the bottom panel. */
export type LowPane = 'console' | 'history' | 'help' | 'terminal' | 'tests' | 'debug';

export const SIDE_PANES: ReadonlyArray<{ id: SidePane; title: string; k: string }> = [
  { id: 'variables', title: 'Variables', k: 'V' },
  { id: 'files', title: 'Files', k: 'F' },
  { id: 'outline', title: 'Outline', k: 'O' },
  { id: 'find', title: 'Find', k: 'S' },
  { id: 'debugger', title: 'Debugger', k: 'D' },
  { id: 'problems', title: 'Problems', k: 'E' },
];

export const LOW_PANES: ReadonlyArray<{ id: LowPane; title: string }> = [
  { id: 'console', title: 'Console' },
  { id: 'history', title: 'History' },
  { id: 'help', title: 'Help' },
  { id: 'terminal', title: 'Terminal' },
  { id: 'tests', title: 'Tests' },
  { id: 'debug', title: 'Debug' },
];

export function isSidePane(id: string): id is SidePane {
  return SIDE_PANES.some((p) => p.id === id);
}

/** "8 runs", "1 run". */
export function runsText(n: number): string {
  return `${n} ${n === 1 ? 'run' : 'runs'}`;
}

/** "5 values", "1 value". */
export function valuesText(n: number): string {
  return `${n} ${n === 1 ? 'value' : 'values'}`;
}
