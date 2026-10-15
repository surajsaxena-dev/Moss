/**
 * Cells of a script for the Atman layout, as Spyder finds them: a line that
 * starts with "# %%", "#%%", "# In[" or "# <codecell>" starts a new cell.
 * The functions are pure, so the tests can check them with no browser.
 */

const MARK = /^\s*#\s*(%%|In\[|<codecell>)/;

export function isCellMark(line: string): boolean {
  return MARK.test(line);
}

export interface Cell {
  /** The offset of the first character of the cell (after its mark line). */
  from: number;
  /** The offset after the last character of the cell. */
  to: number;
  /** The offset of the start of the next cell, or the end of the text. */
  next: number;
  code: string;
}

/** The cell at a place in the text. */
export function cellAt(text: string, pos: number): Cell {
  const lines = text.split('\n');
  const starts: number[] = [];
  let at = 0;
  for (const line of lines) {
    starts.push(at);
    at += line.length + 1;
  }
  const lineOf = (offset: number) => {
    let i = 0;
    while (i + 1 < starts.length && (starts[i + 1] as number) <= offset) i++;
    return i;
  };
  const here = lineOf(Math.min(Math.max(0, pos), text.length));
  let first = here;
  while (first > 0 && !isCellMark(lines[first] as string)) first--;
  // The mark line itself is not code.
  const bodyStart = isCellMark(lines[first] as string) ? first + 1 : first;
  let last = here + 1;
  while (last < lines.length && !isCellMark(lines[last] as string)) last++;
  const from = bodyStart < lines.length ? (starts[bodyStart] as number) : text.length;
  const next = last < lines.length ? (starts[last] as number) : text.length;
  const to = Math.max(from, last < lines.length ? next - 1 : text.length);
  return { from, to, next, code: text.slice(from, to).replace(/\s+$/, '') };
}

/** The offsets of all cell marks (for the decorations of the editor). */
export function cellMarks(text: string): number[] {
  const out: number[] = [];
  let at = 0;
  for (const line of text.split('\n')) {
    if (isCellMark(line)) out.push(at);
    at += line.length + 1;
  }
  return out;
}
