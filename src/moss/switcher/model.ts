/**
 * The switcher of the IDEs (⌃⌘M): its pure parts. The styles and their
 * names, the keys, the order of the targets, the beads of Bead pull, the
 * threads of Shuttle, the breath of the rail, the words of the tag (what
 * comes with you) and the words that a screen reader says.
 */
import type { IdeEngine } from '../ides.ts';
import type { SwitcherStyleId } from '../moss.ts';
import { isNotebook } from '../notebook/kinds.ts';

/** The styles of the switcher, in the order of their commands (moss.ts SWITCHER_STYLE_IDS). */
export const SWITCHER_STYLES: ReadonlyArray<{ id: SwitcherStyleId; name: string; idea: string }> = [
  {
    id: 'bead-pull',
    name: 'Bead pull',
    idea: 'One thread with a bead for each IDE: each M pulls the next bead into the knot.',
  },
  {
    id: 'shuttle',
    name: 'Shuttle',
    idea: 'A thread for each IDE: a shuttle carries the file in front from thread to thread.',
  },
  {
    id: 'rail-breath',
    name: 'Rail breath',
    idea: 'The rail of the rooms takes a breath, and its pill moves to the IDE.',
  },
];

export function switcherStyleName(id: SwitcherStyleId): string {
  return SWITCHER_STYLES.find((s) => s.id === id)?.name ?? id;
}

// ---- The keys ----------------------------------------------------------------------------------

/** A key, as the switcher reads it. */
export interface KeyLike {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/** What a key does to the switcher. */
export type KeyMove =
  /** ⌃⌘M opens the switcher or moves the target; ⇧ goes back. */
  | { do: 'step'; step: 1 | -1 }
  /** ⌃⌘1 to 4: Moss changes to that IDE at once. */
  | { do: 'jump'; index: number }
  /** The arrows and Tab, while it is open: the target moves. */
  | { do: 'move'; step: 1 | -1 }
  /** Return or Space, while it is open: Moss changes to the target. */
  | { do: 'commit' }
  /** Escape, while it is open: nothing changes. */
  | { do: 'cancel' };

/** What a key that goes down does, with the switcher open or not, for `n` IDEs. Null: nothing. */
export function keyMove(e: KeyLike, open: boolean, n: number): KeyMove | null {
  if (open && e.key === 'Escape') return { do: 'cancel' };
  if (e.ctrlKey && e.metaKey && !e.altKey) {
    if (e.code === 'KeyM' || e.key.toLowerCase() === 'm')
      return { do: 'step', step: e.shiftKey ? -1 : 1 };
    const digit = /^Digit(\d)$/.exec(e.code ?? '')?.[1] ?? (/^\d$/.test(e.key) ? e.key : null);
    const d = Number(digit);
    if (digit !== null && d >= 1 && d <= n && !e.shiftKey) return { do: 'jump', index: d - 1 };
    return null;
  }
  if (!open || e.ctrlKey || e.metaKey || e.altKey) return null;
  if (e.key === 'ArrowRight' || e.key === 'ArrowDown' || (e.key === 'Tab' && !e.shiftKey))
    return { do: 'move', step: 1 };
  if (e.key === 'ArrowLeft' || e.key === 'ArrowUp' || (e.key === 'Tab' && e.shiftKey))
    return { do: 'move', step: -1 };
  if (e.key === 'Enter' || e.key === ' ') return { do: 'commit' };
  return null;
}

/** True when a key that goes up ends a switch with the keys: Control or Command is up. */
export function releases(e: { key: string; ctrlKey: boolean; metaKey: boolean }): boolean {
  return e.key === 'Control' || e.key === 'Meta' || !(e.ctrlKey && e.metaKey);
}

// ---- The order of the targets --------------------------------------------------------------------

/**
 * The next target: one step from the target, or from the room in front. From
 * a room that is not an IDE (Moss Home), M goes to the first IDE and ⇧M to
 * the last one.
 */
export function stepIndex(from: number, step: 1 | -1, n: number): number {
  if (n <= 0) return 0;
  if (from < 0 || from >= n) return step > 0 ? 0 : n - 1;
  return (from + step + n) % n;
}

/** The target that the switcher opens on with the pointer: the room in front, or the first IDE. */
export function pointerStart(here: number): number {
  return Math.max(0, here);
}

// ---- Bead pull ------------------------------------------------------------------------------------

/** The space between two beads on the thread, in px. */
export const BEAD_GAP = 172;

/**
 * The place of each bead on the thread, in steps from the knot, when the
 * bead `knot` is in the knot: the bead before it on the left (-1), the next
 * ones on the right (1, 2…). The thread is a loop: the order stays.
 */
export function beadSlots(knot: number, n: number): number[] {
  return Array.from({ length: n }, (_, k) => {
    const d = (((k - knot) % n) + n) % n;
    return d === n - 1 && n > 2 ? -1 : d;
  });
}

/** A pull of the thread: the places after it, the steps of the thread, and the beads that go round. */
export interface Pull {
  slots: number[];
  /** The steps of the pull: -1 pulls the thread one bead to the left. */
  shift: number;
  /** For each bead: true when it leaves the thread on one side and comes back on the other. */
  wraps: boolean[];
  /** The time of the pull, in ms: longer for more than one bead. */
  ms: number;
}

/** Pull the thread so that the bead `to` comes into the knot. All beads move by the same steps. */
export function pullTo(slots: readonly number[], to: number): Pull {
  const next = beadSlots(to, slots.length);
  const shift = (next[to] ?? 0) - (slots[to] ?? 0);
  return {
    slots: next,
    shift,
    wraps: slots.map((s, k) => s + shift !== next[k]),
    ms: Math.abs(shift) > 1 ? 560 : 440,
  };
}

// ---- Shuttle -----------------------------------------------------------------------------------------

/** The space between two threads of Shuttle: 200 px, less in a narrow window. */
export function threadGap(width: number): number {
  return Math.max(120, Math.min(200, Math.round((width - 440) / 3)));
}

/** The x of the thread of the IDE number `i` of `n`, from the middle of the window. */
export function threadX(i: number, n: number, gap: number): number {
  return (i - (n - 1) / 2) * gap;
}

/**
 * The weft that the shuttle leaves behind it: from the thread of the room in
 * front to the thread of the target (x from the middle). Over a room that is
 * not an IDE, or at the room in front, it has no length.
 */
export function weftOf(
  here: number,
  target: number,
  n: number,
  gap: number,
): { left: number; width: number } {
  const t = threadX(target, n, gap);
  if (here < 0 || here === target) return { left: t, width: 0 };
  const h = threadX(here, n, gap);
  return { left: Math.min(h, t), width: Math.abs(t - h) };
}

// ---- Rail breath --------------------------------------------------------------------------------------

/** How much the rail grows while it is the switcher. */
export const BREATH = 1.14;

/** The x of a point of the rail once it grew: the rail grows from the middle of its top edge. */
export function grownX(center: number, x: number, scale = BREATH): number {
  return center + (x - center) * scale;
}

/**
 * How much the rail can grow in its top bar: up to BREATH, less when it
 * would cover the parts next to it (the path, the chips), never less than 1.
 * `left` and `right` are the nearest edges of those parts; `gap` stays free.
 */
export function breathFor(
  width: number,
  center: number,
  left: number,
  right: number,
  gap = 10,
): number {
  if (width <= 0) return BREATH;
  const half = Math.min(center - left, right - center) - gap;
  const scale = (2 * half) / width;
  return Math.round(Math.max(1, Math.min(BREATH, scale)) * 1000) / 1000;
}

// ---- The tag: what comes with you ------------------------------------------------------------------

/** The file in front, as the switcher needs it. */
export interface FrontFile {
  path: string;
  binary: boolean;
  error: string | null;
}

/**
 * True when the file in front comes with you to an IDE: it opens there too.
 * A notebook shows only in a notebook IDE, and the notebook IDE shows only
 * notebooks. A file that did not load stays where it is.
 */
export function comesWith(front: FrontFile | null, engine: IdeEngine): boolean {
  if (!front || front.binary || front.error) return false;
  const notebook = isNotebook(front.path);
  return notebook === (engine === 'notebook');
}

/** The words of the tag: its caption, the name of the file (or none) and whether the file stays. */
export interface Fate {
  cap: string;
  file: string | null;
  stays: boolean;
}

/**
 * What happens to the file in front when Moss changes to the target. Over a
 * room that is not an IDE (Moss Home), no file is in front: "No file open".
 */
export function fateOf(o: {
  /** The IDE in front, or null over another room. */
  here: { id: string; name: string } | null;
  target: { id: string; engine: IdeEngine };
  front: FrontFile | null;
}): Fate {
  const file = o.here && o.front ? (o.front.path.split('/').pop() ?? o.front.path) : null;
  if (o.here && o.target.id === o.here.id) return { cap: 'In front', file, stays: false };
  if (!o.here || !file || comesWith(o.front, o.target.engine))
    return { cap: 'Comes with you', file, stays: false };
  return { cap: `Stays in ${o.here.name}`, file, stays: true };
}

/** The small counts of the tag: only what is real, and never a zero. */
export interface Counts {
  /** The files open in the target. */
  files: number;
  /** The terminals that run (they stay as they are). */
  terms: number;
  /** The kernels that live (they stay as they are). */
  kernels: number;
}

/** The counts that show, with their icon, their number and their title. */
export function countChips(
  c: Counts,
  targetName: string,
): Array<{ id: 'files' | 'term' | 'kernel'; n: number; title: string }> {
  const out: Array<{ id: 'files' | 'term' | 'kernel'; n: number; title: string }> = [];
  if (c.files > 0)
    out.push({
      id: 'files',
      n: c.files,
      title: `${c.files} ${c.files === 1 ? 'file' : 'files'} open in ${targetName}`,
    });
  if (c.terms > 0)
    out.push({
      id: 'term',
      n: c.terms,
      title: c.terms === 1 ? '1 terminal runs: it stays' : `${c.terms} terminals run: they stay`,
    });
  if (c.kernels > 0)
    out.push({
      id: 'kernel',
      n: c.kernels,
      title: c.kernels === 1 ? '1 kernel runs: it stays' : `${c.kernels} kernels run: they stay`,
    });
  return out;
}

/** The name of an IDE of the switcher for a screen reader: "Zeal: Code, notes and charts on one page, in front. Control-Command-3." */
export function pickLabel(
  d: { id: string; name: string; way: string },
  index: number,
  o: { here: boolean; fits: boolean },
): string {
  return `${d.name}: ${d.way}${o.here ? ', in front' : ''}${o.fits ? ', fits this repo' : ''}. Control-Command-${index + 1}.`;
}

/** What a screen reader says for the target: its name, its way, the file and its key. */
export function spokenText(
  target: { name: string; way: string },
  index: number,
  fate: Fate,
): string {
  const cap = fate.cap.charAt(0).toLowerCase() + fate.cap.slice(1);
  const file = fate.file ? `${fate.file}: ${cap}.` : 'No file open.';
  return `${target.name}. ${target.way}. ${file} Control-Command-${index + 1}.`;
}
