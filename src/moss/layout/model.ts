/**
 * The size of the panes of an IDE. A pane is the side view, the tools on the
 * right, the panel at the foot, one of the two groups of the editor, or one of
 * the two panes that stand on each other in the column of Atman. You drag the
 * border of a pane and it changes its size. A drag that makes the
 * pane too small closes it. A double-click on the border brings back the
 * first size.
 *
 * Every function here is pure. The store (store.ts) keeps the sizes in this
 * browser, one set for each IDE and each look. The border (Edge.tsx) drags.
 *
 * A size that you never changed is not saved: the look keeps its own first
 * size, which follows the size of the window.
 */
import type { IdeId } from '../ides.ts';
import type { LookId } from '../looks.ts';

export const PANE_IDS = ['side', 'tools', 'panel', 'split', 'stack'] as const;
export type PaneId = (typeof PANE_IDS)[number];

export function isPane(value: unknown): value is PaneId {
  return (PANE_IDS as readonly unknown[]).includes(value);
}

export interface PaneSpec {
  /** "x": a width. "y": a height. */
  axis: 'x' | 'y';
  /** A "ratio" is the share of the first group in its row: 0.2 to 0.8. */
  unit: 'px' | 'ratio';
  min: number;
  max: number;
  /** A drag below this size closes the pane. Null: the pane never closes. */
  fold: number | null;
  /** The room that the editor keeps, in px, when the pane gets larger. */
  keep: number;
  /** For a ratio: the smallest length of each of the two parts, in px. */
  floor: number;
  /** The name of the pane for people: "Files closed". */
  name: string;
}

export const PANES: Record<PaneId, PaneSpec> = {
  side: {
    axis: 'x',
    unit: 'px',
    min: 170,
    max: 560,
    fold: 110,
    keep: 320,
    floor: 0,
    name: 'The side view',
  },
  tools: {
    axis: 'x',
    unit: 'px',
    min: 220,
    max: 760,
    fold: 150,
    keep: 320,
    floor: 0,
    name: 'The tools',
  },
  panel: {
    axis: 'y',
    unit: 'px',
    min: 110,
    max: 620,
    fold: 70,
    keep: 150,
    floor: 0,
    name: 'The panel',
  },
  split: {
    axis: 'x',
    unit: 'ratio',
    min: 0.2,
    max: 0.8,
    fold: null,
    keep: 0,
    floor: 200,
    name: 'The editor groups',
  },
  stack: {
    axis: 'y',
    unit: 'ratio',
    min: 0.2,
    max: 0.8,
    fold: null,
    keep: 0,
    floor: 110,
    name: 'The two panes',
  },
};

/** The size of each pane that you changed. A pane that is not here has its first size. */
export type Sizes = Partial<Record<PaneId, number>>;

/** The room around a pane, measured when a drag starts. */
export interface Room {
  /** The size of the pane now, in px along its axis. */
  start: number;
  /** The size of the editor, in px along the axis of the pane. */
  fill: number;
  /** For a ratio: the length of the two parts together (the pane and the pane next to it), in px. */
  total?: number;
}

export interface Limits {
  min: number;
  max: number;
}

/** The smallest and the largest size of a pane in this room. */
export function limitsOf(id: PaneId, room: Room): Limits {
  const spec = PANES[id];
  if (spec.unit === 'ratio') {
    const total = room.total && room.total > 0 ? room.total : 0;
    const floor = total > 0 ? spec.floor / total : spec.min;
    const min = Math.min(Math.max(spec.min, floor), 0.5);
    return { min, max: Math.max(min, Math.min(spec.max, 1 - min)) };
  }
  const max = Math.min(spec.max, room.start + Math.max(0, room.fill - spec.keep));
  return { min: Math.min(spec.min, max), max };
}

export interface Resolved {
  size: number;
  /** True when a release now closes the pane. */
  folds: boolean;
}

/** The size that a drag gives: inside the limits, or "closes" when it is below the fold size. */
export function resolve(id: PaneId, raw: number, limits: Limits): Resolved {
  const spec = PANES[id];
  const size = Math.round(Math.min(limits.max, Math.max(limits.min, raw)) * 1000) / 1000;
  return {
    size: spec.unit === 'px' ? Math.round(size) : size,
    folds: spec.fold !== null && raw < spec.fold,
  };
}

/**
 * The size after a move of the pointer. `dir` is 1 when a move to the right
 * (or down) makes the pane larger, and -1 when it makes the pane smaller.
 */
export function dragged(start: number, delta: number, dir: 1 | -1): number {
  return start + dir * delta;
}

/** The direction of an edge: the border at the end of a pane (right, bottom) pulls with the pointer. */
export function directionOf(at: 'start' | 'end'): 1 | -1 {
  return at === 'end' ? 1 : -1;
}

/** The step of an arrow key on a border, in px (a ratio gets a tenth of it, in percent). */
export function keyStep(id: PaneId, shift: boolean, rootSize: number): number {
  const px = shift ? 32 : 8;
  return PANES[id].unit === 'px' ? px : rootSize > 0 ? px / rootSize : 0.02;
}

/** The sizes that a store may hold: known panes, in their range. Anything else goes away. */
export function cleanSizes(value: unknown): Sizes {
  if (!value || typeof value !== 'object') return {};
  const out: Sizes = {};
  for (const id of PANE_IDS) {
    const v = (value as Record<string, unknown>)[id];
    const spec = PANES[id];
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    if (v < spec.min || v > spec.max) continue;
    out[id] = v;
  }
  return out;
}

const VERSION = 1;

/** The text that the storage keeps. */
export function encodeSizes(sizes: Sizes): string {
  return JSON.stringify({ v: VERSION, sizes });
}

/** The sizes of a text of the storage. A text that is wrong or from a newer version gives no sizes. */
export function decodeSizes(raw: string | null): Sizes {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as { v?: unknown; sizes?: unknown } | null;
    if (!v || v.v !== VERSION) return {};
    return cleanSizes(v.sizes);
  } catch {
    return {};
  }
}

export const layoutKey = (ide: IdeId, look: LookId): string => `${ide}:${look}`;
export const storageKey = (ide: IdeId, look: LookId): string => `rumi.moss.layout.${ide}.${look}`;

/** The name of the CSS property of a pane: `--moss-size-side`. A look reads it with a fallback. */
export const sizeVar = (id: PaneId): string => `--moss-size-${id}`;

/** The value of the CSS property: "300px", or "0.4" for a ratio. */
export function cssValue(id: PaneId, size: number): string {
  return PANES[id].unit === 'px' ? `${size}px` : String(size);
}

/** The CSS properties of a set of sizes, for the style of the root of a look. */
export function varsOf(sizes: Sizes): Record<string, string> {
  const out: Record<string, string> = {};
  for (const id of PANE_IDS) {
    const v = sizes[id];
    if (v !== undefined) out[sizeVar(id)] = cssValue(id, v);
  }
  return out;
}
