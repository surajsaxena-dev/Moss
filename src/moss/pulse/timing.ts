/**
 * The time of an answer in its real phases, from the timings of Rumi (each
 * one in ms from the start of the request, or null when the phase did not
 * happen: no name lookup for an address, no secure link for http):
 *
 *     name lookup · connect · secure link · first byte · done
 *
 * The thread of the time draws each phase to scale, with a floor so each
 * name can be read. All functions here are pure.
 */
import { msText } from './checks.ts';

export interface Timings {
  lookup: number | null;
  connect: number | null;
  secure: number | null;
  firstByte: number | null;
  total: number;
}

export type PhaseKey = 'lookup' | 'connect' | 'secure' | 'first' | 'done';

export interface Phase {
  key: PhaseKey;
  name: string;
  ms: number;
}

const NAMES: Record<PhaseKey, string> = {
  lookup: 'Name lookup',
  connect: 'Connect',
  secure: 'Secure link',
  first: 'First byte',
  done: 'Done',
};

/** The phases out (to the first byte), the last phase (the rest of the answer), and the whole time. */
export function phasesOf(t: Timings): { out: Phase[]; done: Phase; total: number } {
  const out: Phase[] = [];
  let last = 0;
  const add = (key: PhaseKey, at: number | null) => {
    if (at === null || !Number.isFinite(at)) return;
    out.push({ key, name: NAMES[key], ms: Math.max(0, at - last) });
    last = at;
  };
  add('lookup', t.lookup);
  add('connect', t.connect);
  add('secure', t.secure);
  add('first', t.firstByte);
  const total = Math.max(t.total, last);
  return { out, done: { key: 'done', name: NAMES.done, ms: Math.max(0, total - last) }, total };
}

/** A time with its unit: "12 ms", "0.4 ms". */
export function msLabel(ms: number): string {
  return `${msText(ms)} ms`;
}

/** The widths of the parts: as their time, with a floor so each name can be read. */
export function spans(ms: readonly number[], width: number, min: number): number[] {
  const fixed = new Set<number>();
  let w: number[] = ms.map(() => 0);
  for (let k = 0; k <= ms.length; k++) {
    const free = ms.reduce((a, m, i) => a + (fixed.has(i) ? 0 : m), 0);
    const room = width - fixed.size * min;
    let again = false;
    w = ms.map((m, i) =>
      fixed.has(i) ? min : free > 0 ? (room * m) / free : room / (ms.length - fixed.size),
    );
    w.forEach((x, i) => {
      if (!fixed.has(i) && x < min) {
        fixed.add(i);
        again = true;
      }
    });
    if (!again) break;
  }
  return w;
}

/** The width of a label of a phase: its name in small mono capitals, or its time. */
export function labelWidth(name: string, ms: number): number {
  // Geist Mono: a character is 0.6 em wide; the name is 8.5 px with 0.14 em spacing, the time 12.5 px.
  const nameW = name.length * 8.5 * (0.6 + 0.14);
  const msW = msLabel(ms).length * 12.5 * 0.6;
  return Math.ceil(Math.max(nameW, msW));
}

/**
 * Where the labels start: at their part, nudged right so none overlaps the
 * one before; the last one ends at the end of the thread.
 */
export function labelXs(xs: readonly number[], widths: readonly number[], gap = 14): number[] {
  const out: number[] = [];
  const n = widths.length;
  for (let i = 0; i < n; i++) {
    let x = (xs[i] as number) + (i ? 6 : 2);
    const prev = out[i - 1];
    if (i && prev !== undefined && x < prev + (widths[i - 1] as number) + gap)
      x = prev + (widths[i - 1] as number) + gap;
    out.push(x);
  }
  const end = xs[xs.length - 1] as number;
  const lastW = widths[n - 1];
  const last = out[n - 1];
  if (n > 0 && last !== undefined && lastW !== undefined && last + lastW > end + 2) {
    const before = n > 1 ? (out[n - 2] as number) + (widths[n - 2] as number) + gap : 0;
    out[n - 1] = Math.max(end - lastW, before);
  }
  return out;
}

/** The plan of a thread of phases: the x of each knot (from x0) and the x of each label. */
export function threadPlan(
  phases: readonly Phase[],
  width: number,
  { x0 = 7, min = 14, gap = 14 }: { x0?: number; min?: number; gap?: number } = {},
): { xs: number[]; labels: number[] } {
  const w = spans(
    phases.map((p) => p.ms),
    width,
    min,
  );
  const xs = [x0];
  for (const x of w) xs.push((xs[xs.length - 1] as number) + x);
  const labels = labelXs(
    xs,
    phases.map((p) => labelWidth(p.name, p.ms)),
    gap,
  );
  return { xs, labels };
}

/** A size for people: "412 B", "2.1 KB", "18 KB", "3.4 MB". */
export function sizeLabel(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 10_000) return `${(bytes / 1000).toFixed(1).replace(/\.0$/, '')} KB`;
  if (bytes < 1_000_000) return `${Math.round(bytes / 1000)} KB`;
  return `${(bytes / 1_000_000).toFixed(1).replace(/\.0$/, '')} MB`;
}
