/**
 * The lines of a unified diff of one file (what `git.diff` gives), for the
 * peek of the Git sheet. The function is pure.
 */

export interface DiffLine {
  /** A number for each line of the diff, for the keys of a list. */
  id: number;
  kind: 'add' | 'del' | 'ctx' | 'note';
  text: string;
  /** The line number in the old file, or null for an added line. */
  old: number | null;
  /** The line number in the new file, or null for a removed line. */
  new: number | null;
}

export interface Hunk {
  id: number;
  header: string;
  lines: DiffLine[];
}

export interface ParsedDiff {
  hunks: Hunk[];
  added: number;
  removed: number;
  binary: boolean;
}

/** The hunks of a unified diff of one file. */
export function parseDiff(text: string): ParsedDiff {
  const out: ParsedDiff = { hunks: [], added: 0, removed: 0, binary: false };
  let hunk: Hunk | null = null;
  let oldNo = 0;
  let newNo = 0;
  let n = 0;
  for (const raw of text.split('\n')) {
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(raw);
    if (m) {
      hunk = { id: out.hunks.length, header: raw, lines: [] };
      out.hunks.push(hunk);
      oldNo = Number(m[1]);
      newNo = Number(m[2]);
      continue;
    }
    if (/^Binary files .* differ$/.test(raw)) {
      out.binary = true;
      continue;
    }
    if (!hunk) continue;
    if (raw.startsWith('+')) {
      hunk.lines.push({ id: n++, kind: 'add', text: raw.slice(1), old: null, new: newNo++ });
      out.added++;
    } else if (raw.startsWith('-')) {
      hunk.lines.push({ id: n++, kind: 'del', text: raw.slice(1), old: oldNo++, new: null });
      out.removed++;
    } else if (raw.startsWith(' ')) {
      hunk.lines.push({ id: n++, kind: 'ctx', text: raw.slice(1), old: oldNo++, new: newNo++ });
    } else if (raw.startsWith('\\')) {
      hunk.lines.push({ id: n++, kind: 'note', text: raw.slice(2), old: null, new: null });
    }
  }
  return out;
}

/** The first `max` lines of the hunks, with a flag when more lines come after them. */
export function peekLines(diff: ParsedDiff, max = 60): { hunks: Hunk[]; more: boolean } {
  const hunks: Hunk[] = [];
  let left = max;
  let more = false;
  for (const h of diff.hunks) {
    if (left <= 0) {
      more = true;
      break;
    }
    if (h.lines.length <= left) {
      hunks.push(h);
      left -= h.lines.length;
    } else {
      hunks.push({ ...h, lines: h.lines.slice(0, left) });
      left = 0;
      more = true;
    }
  }
  return { hunks, more };
}
