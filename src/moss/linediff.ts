/**
 * A diff of two texts by lines (the Myers algorithm), for the time scrubber
 * of Moss and the previews of quick fixes. It tells which lines of each text
 * are not in the other one.
 */

export interface LineDiff {
  /** The 1-based numbers of the lines of the first text that the second text does not have. */
  removed: number[];
  /** The 1-based numbers of the lines of the second text that the first text does not have. */
  added: number[];
}

/** The most lines that the diff compares; a larger text gives a diff of its start only. */
const MAX_LINES = 20_000;
/** The most edit steps; past it, the rest of the texts count as changed. */
const MAX_D = 4000;

export function lineDiff(a: string, b: string): LineDiff {
  const x = a.split('\n').slice(0, MAX_LINES);
  const y = b.split('\n').slice(0, MAX_LINES);
  // The common start and end are no change: only the middle needs the search.
  let start = 0;
  while (start < x.length && start < y.length && x[start] === y[start]) start++;
  let endX = x.length;
  let endY = y.length;
  while (endX > start && endY > start && x[endX - 1] === y[endY - 1]) {
    endX--;
    endY--;
  }
  const xs = x.slice(start, endX);
  const ys = y.slice(start, endY);
  const keepX = new Uint8Array(xs.length);
  const keepY = new Uint8Array(ys.length);
  matchLines(xs, ys, keepX, keepY);
  const removed: number[] = [];
  const added: number[] = [];
  keepX.forEach((k, i) => {
    if (!k) removed.push(start + i + 1);
  });
  keepY.forEach((k, i) => {
    if (!k) added.push(start + i + 1);
  });
  return { removed, added };
}

/** Mark the lines of the longest common subsequence (Myers, with the trace of each step). */
function matchLines(x: string[], y: string[], keepX: Uint8Array, keepY: Uint8Array): void {
  const n = x.length;
  const m = y.length;
  if (n === 0 || m === 0) return;
  const max = Math.min(n + m, MAX_D);
  const off = max;
  const v = new Int32Array(2 * max + 2);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let px: number;
      if (k === -d || (k !== d && (v[off + k - 1] as number) < (v[off + k + 1] as number)))
        px = v[off + k + 1] as number;
      else px = (v[off + k - 1] as number) + 1;
      let py = px - k;
      while (px < n && py < m && x[px] === y[py]) {
        px++;
        py++;
      }
      v[off + k] = px;
      if (px >= n && py >= m) {
        found = d;
        break;
      }
    }
  }
  if (found < 0) return; // Too many changes: all lines of the middle count as changed.
  // Walk back through the trace and mark the diagonals (the equal lines).
  let px = n;
  let py = m;
  for (let d = found; d > 0; d--) {
    const tv = trace[d] as Int32Array;
    const k = px - py;
    const down = k === -d || (k !== d && (tv[off + k - 1] as number) < (tv[off + k + 1] as number));
    const prevK = down ? k + 1 : k - 1;
    const prevX = tv[off + prevK] as number;
    const prevY = prevX - prevK;
    while (px > prevX && py > prevY) {
      px--;
      py--;
      keepX[px] = 1;
      keepY[py] = 1;
    }
    px = prevX;
    py = prevY;
  }
  while (px > 0 && py > 0) {
    px--;
    py--;
    keepX[px] = 1;
    keepY[py] = 1;
  }
}
