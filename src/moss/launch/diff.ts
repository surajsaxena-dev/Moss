/**
 * The preview before a write: for each file that Moss wants to write, the
 * lines that it adds and the lines that it takes away, against the file that
 * is there now. Pure, so the tests check it with no browser.
 */

export interface DiffLine {
  kind: ' ' | '+' | '-';
  text: string;
}

/** The lines of a text. A last line break does not make an empty line. */
export function linesOf(text: string): string[] {
  if (text === '') return [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Above this many cells the diff does not look for the common lines: all old lines go, all new ones come. */
const MAX_CELLS = 4_000_000;

/** The difference between two texts, line by line (a longest common subsequence). */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = linesOf(before);
  const b = linesOf(after);
  // The common start and end are cut first: most changes are in the middle.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const head = a.slice(0, start).map((text): DiffLine => ({ kind: ' ', text }));
  const tail = a.slice(endA).map((text): DiffLine => ({ kind: ' ', text }));
  const x = a.slice(start, endA);
  const y = b.slice(start, endB);
  const middle: DiffLine[] = [];
  if (x.length * y.length > MAX_CELLS) {
    for (const text of x) middle.push({ kind: '-', text });
    for (const text of y) middle.push({ kind: '+', text });
  } else {
    // lcs[i][j]: the length of the common part of x[i..] and y[j..].
    const w = y.length + 1;
    const lcs = new Uint32Array((x.length + 1) * w);
    for (let i = x.length - 1; i >= 0; i--)
      for (let j = y.length - 1; j >= 0; j--)
        lcs[i * w + j] =
          x[i] === y[j]
            ? (lcs[(i + 1) * w + j + 1] ?? 0) + 1
            : Math.max(lcs[(i + 1) * w + j] ?? 0, lcs[i * w + j + 1] ?? 0);
    let i = 0;
    let j = 0;
    while (i < x.length && j < y.length) {
      if (x[i] === y[j]) {
        middle.push({ kind: ' ', text: x[i] as string });
        i++;
        j++;
      } else if ((lcs[(i + 1) * w + j] ?? 0) >= (lcs[i * w + j + 1] ?? 0)) {
        middle.push({ kind: '-', text: x[i] as string });
        i++;
      } else {
        middle.push({ kind: '+', text: y[j] as string });
        j++;
      }
    }
    for (; i < x.length; i++) middle.push({ kind: '-', text: x[i] as string });
    for (; j < y.length; j++) middle.push({ kind: '+', text: y[j] as string });
  }
  return [...head, ...middle, ...tail];
}

/** A file in the preview. */
export interface PreviewFile {
  path: string;
  /** The text to write. */
  text: string;
  /** Why Moss writes it, in a few words. */
  why: string;
  /** The text of the file now, or null when the file is new. */
  before: string | null;
  /** The SHA of the file now, to write against it, or null. */
  sha: string | null;
  adds: number;
  removes: number;
  lines: DiffLine[];
  /** True when the file is there already with this very text: nothing to write. */
  same: boolean;
}

export function previewOf(
  path: string,
  text: string,
  why: string,
  before: string | null,
  sha: string | null,
): PreviewFile {
  const lines =
    before === null
      ? linesOf(text).map((t): DiffLine => ({ kind: '+', text: t }))
      : diffLines(before, text);
  const adds = lines.filter((l) => l.kind === '+').length;
  const removes = lines.filter((l) => l.kind === '-').length;
  return {
    path,
    text,
    why,
    before,
    sha,
    adds,
    removes,
    lines,
    same: before !== null && adds + removes === 0,
  };
}

/** "+14 lines", "+3 −1 lines", "No change". */
export function addsOf(f: Pick<PreviewFile, 'adds' | 'removes' | 'same'>): string {
  if (f.same) return 'No change';
  const plus = `+${f.adds}`;
  if (f.removes === 0) return `${plus} ${f.adds === 1 ? 'line' : 'lines'}`;
  return `${plus} −${f.removes} lines`;
}

/**
 * The lines to show first: for a new file its first lines; for a changed file the changed lines
 * with two lines around each (a gap shows as one "…" line).
 */
export function headOf(f: Pick<PreviewFile, 'lines' | 'before'>, max = 8): DiffLine[] {
  if (f.before === null) return f.lines.slice(0, max);
  const keep = new Set<number>();
  f.lines.forEach((l, i) => {
    if (l.kind === ' ') return;
    for (let k = Math.max(0, i - 2); k <= Math.min(f.lines.length - 1, i + 2); k++) keep.add(k);
  });
  const out: DiffLine[] = [];
  let gap = false;
  f.lines.forEach((l, i) => {
    if (!keep.has(i)) {
      gap = true;
      return;
    }
    if (gap && out.length > 0) out.push({ kind: ' ', text: '…' });
    gap = false;
    out.push(l);
  });
  return out.slice(0, Math.max(max, 12));
}

/** A path that Moss may write: inside the repo, with plain characters, never the folder of git. */
export function safePath(path: string): string | null {
  const p = path.trim().replace(/^\.\//, '');
  if (!p || p.length > 200 || p.startsWith('/') || p.endsWith('/')) return null;
  if (!/^[A-Za-z0-9._@+/-]+$/.test(p)) return null;
  const parts = p.split('/');
  if (parts.some((s) => s === '' || s === '.' || s === '..')) return null;
  if (parts[0]?.toLowerCase() === '.git' || parts.some((s) => s.toLowerCase() === '.git'))
    return null;
  return p;
}
