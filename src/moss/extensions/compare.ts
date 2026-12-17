/** The rows of a page that compares two texts: the lines that changed, with a few lines around them. */
import { lineDiff } from '../linediff.ts';

export interface CompareRow {
  id: number;
  kind: 'same' | 'add' | 'del' | 'gap';
  old?: number;
  now?: number;
  text: string;
}

const AROUND = 3;
const MOST = 4000;

export function compareRows(left: string, right: string): CompareRow[] {
  const a = left.split('\n');
  const b = right.split('\n');
  const { removed, added } = lineDiff(left, right);
  const gone = new Set(removed);
  const fresh = new Set(added);
  const all: CompareRow[] = [];
  let i = 1;
  let j = 1;
  while (i <= a.length || j <= b.length) {
    const id = all.length;
    if (i <= a.length && gone.has(i)) all.push({ id, kind: 'del', old: i, text: a[i++ - 1] ?? '' });
    else if (j <= b.length && fresh.has(j))
      all.push({ id, kind: 'add', now: j, text: b[j++ - 1] ?? '' });
    else if (i <= a.length && j <= b.length)
      all.push({ id, kind: 'same', old: i++, now: j++, text: b[j - 2] ?? '' });
    // Past the most lines that Moss compares, the texts may differ in length.
    else break;
  }
  const near = new Uint8Array(all.length);
  all.forEach((r, at) => {
    if (r.kind !== 'same')
      near.fill(1, Math.max(0, at - AROUND), Math.min(all.length, at + AROUND + 1));
  });
  const out: CompareRow[] = [];
  let hidden = 0;
  for (const [at, r] of all.entries()) {
    if (near[at]) {
      if (hidden) out.push({ id: r.id, kind: 'gap', text: lines(hidden) });
      hidden = 0;
      out.push(r);
    } else hidden++;
    if (out.length > MOST) return [...out, { id: -1, kind: 'gap', text: 'More lines follow.' }];
  }
  if (hidden && out.length) out.push({ id: all.length, kind: 'gap', text: lines(hidden) });
  return out;
}

const lines = (n: number) => `${n} ${n === 1 ? 'line' : 'lines'} with no change`;
