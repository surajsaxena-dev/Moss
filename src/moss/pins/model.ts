/**
 * The pins of the side view: the views that you keep on the left.
 *
 * - A pinned view is one row of the stack. It stays in every IDE and every look, in your order.
 * - A row folds to its title, moves to another place and has a height of your choice.
 * - A view that you open without a pin joins the stack as a guest, after the pins. The next view
 *   that you open takes its place. With nothing pinned, the side view shows one view at a time.
 * - "own" is the view that an IDE brings itself (the contents of a notebook). It has a row only there.
 *
 * Every function here is pure. The store (store.ts) keeps the pins in this browser, and the stack
 * (Stack.tsx) draws them.
 */
import type { SoulSide } from '../store.ts';

export type PinId = SoulSide | 'own';

export const PIN_IDS: readonly PinId[] = [
  'files',
  'own',
  'open',
  'search',
  'scm',
  'timeline',
  'problems',
  'debug',
  'blueprint',
];

export interface Pin {
  id: PinId;
  open: boolean;
  /** The height of the open row. Once you size a row, the open rows split the stack by these numbers. */
  size: number;
}

export interface Row extends Pin {
  /** False for the guest: the view that is open and not pinned. */
  pinned: boolean;
}

/** The first height of each view, in px of a stack of a usual window. */
const SIZES: Record<Exclude<PinId, `ext:${string}`>, number> = {
  files: 440,
  own: 300,
  open: 150,
  search: 320,
  scm: 320,
  timeline: 180,
  problems: 200,
  debug: 320,
  blueprint: 300,
};

export const firstSize = (id: PinId): number => SIZES[id as keyof typeof SIZES] ?? 260;

/** True for a view of an extension ("ext:" and the id of the view). */
export const isExtPin = (id: unknown): id is `ext:${string}` =>
  typeof id === 'string' && /^ext:[\w.:/-]{1,200}$/.test(id);

/** The smallest height of an open row, and the height of a folded one. */
export const ROW_MIN = 116;
export const ROW_LINE = 26;

/**
 * The views that are a short list or a form take the height that their contents need, at most this
 * part of the stack (in %). The other open views share the rest.
 */
const NEEDS: Partial<Record<PinId, number>> = { open: 35, scm: 60, timeline: 40, problems: 45 };

/**
 * The heights of the rows, as the tracks of a grid. They follow the contents until you size a row;
 * then they follow your sizes. `live` has the heights while you drag a border.
 */
export function tracksOf(rows: readonly Row[], live: readonly number[] | null = null): string {
  const open = rows.filter((r) => r.open);
  const yours = live !== null || open.some((r) => r.size !== firstSize(r.id));
  // One open view always takes the rest, so the stack has no empty end.
  const rest = open.some((r) => !NEEDS[r.id]) ? null : open.at(-1)?.id;
  return rows
    .map((r, i) => {
      if (!r.open) return `${ROW_LINE}px`;
      const need = NEEDS[r.id];
      if (!yours && need && r.id !== rest) return `fit-content(${need}%)`;
      const size = live?.[i] ?? r.size;
      return `minmax(${Math.min(ROW_MIN, size)}px, ${size}fr)`;
    })
    .join(' ');
}

const first = (id: PinId, open: boolean): Pin => ({ id, open, size: firstSize(id) });

/** The pins of a new Moss. */
export const FIRST_PINS: readonly Pin[] = [
  first('files', true),
  first('own', true),
  first('open', false),
  first('scm', false),
  first('timeline', false),
];

/** The rows of the stack: the pins that fit this IDE, then the guest. */
export function rowsOf(
  pins: readonly Pin[],
  side: SoulSide,
  fits: (id: PinId) => boolean,
  guestSize = firstSize(side),
): Row[] {
  const rows: Row[] = pins.filter((p) => fits(p.id)).map((p) => ({ ...p, pinned: true }));
  if (fits(side) && !pins.some((p) => p.id === side))
    rows.push({ id: side, open: true, size: guestSize, pinned: false });
  return rows;
}

/** Move the pin `id` to the place of the pin `to`. The pins that do not show here keep their places. */
export function moved(
  pins: readonly Pin[],
  id: PinId,
  to: number,
  fits: (id: PinId) => boolean,
): Pin[] {
  const shown = pins.filter((p) => fits(p.id));
  const from = shown.findIndex((p) => p.id === id);
  const pin = shown[from];
  if (!pin) return [...pins];
  shown.splice(from, 1);
  shown.splice(Math.max(0, Math.min(shown.length, to)), 0, pin);
  let i = 0;
  return pins.map((p) => (fits(p.id) ? (shown[i++] as Pin) : p));
}

/** The open row under row `i`: the one that gives or takes the height. -1: none. */
export function partnerOf(rows: readonly Row[], i: number): number {
  return rows.findIndex((r, k) => k > i && r.open);
}

/**
 * The heights after the border under row `i` moved by `by` px. `heights` are the real heights now
 * (a folded row: any number). Both rows keep at least `ROW_MIN`; the other rows do not change.
 */
export function resized(
  rows: readonly Row[],
  heights: readonly number[],
  i: number,
  by: number,
): number[] {
  const j = partnerOf(rows, i);
  const out = [...heights];
  if (j < 0) return out;
  const a = heights[i] ?? 0;
  const b = heights[j] ?? 0;
  const d = Math.max(Math.min(0, ROW_MIN - a), Math.min(Math.max(0, b - ROW_MIN), by));
  out[i] = a + d;
  out[j] = b - d;
  return out;
}

/** Read the saved pins. Text that is not a list of pins gives null (the first pins). */
export function decodePins(raw: string | null): Pin[] | null {
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(value)) return null;
  const pins: Pin[] = [];
  for (const v of value as Array<Partial<Pin> | null>) {
    const id = v?.id;
    if (!id || (!PIN_IDS.includes(id) && !isExtPin(id)) || pins.some((p) => p.id === id)) continue;
    const size = Number(v.size);
    pins.push({
      id,
      open: v.open === true,
      size: Number.isFinite(size) && size >= 1 && size <= 10_000 ? size : firstSize(id),
    });
  }
  // The view of the IDE itself has no other place, so it is always in the list.
  if (!pins.some((p) => p.id === 'own')) pins.push(first('own', true));
  return pins;
}
