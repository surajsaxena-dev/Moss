/**
 * The layout of an IDE: where each pane docks, and the size of each place.
 *
 * - A pane (the side view, the tools, the panel, the assistant) docks at a
 *   place: the left, the right or the foot. Two panes at one place share it
 *   as tabs. A pane that you never moved stays at its first place.
 * - A place has a size, not the pane in it: a tab that comes to the front
 *   keeps the size of the place. The groups of the editor ("split") and the
 *   two panes that stand on each other ("stack") have a share.
 * - You drag the border of a place and it changes its size. A drag that makes
 *   it too small closes the pane in front. A double-click brings back the
 *   first size.
 * - A layout (a preset) keeps the places, the sizes and the panes that are
 *   open. Focus, Balanced and Wide come with Moss; you can save your own.
 *
 * Every function here is pure. The store (store.ts) keeps the layout in this
 * browser, one for each IDE and each look. The border (Edge.tsx) drags.
 *
 * A size that you never changed is not saved: the look keeps its own first
 * size, which follows the size of the window.
 */
import type { IdeId } from '../ides.ts';
import type { LookId } from '../looks.ts';

export const PANE_IDS = ['left', 'right', 'bottom', 'split', 'stack'] as const;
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
  left: {
    axis: 'x',
    unit: 'px',
    min: 170,
    max: 560,
    fold: 110,
    keep: 320,
    floor: 0,
    name: 'The left side',
  },
  right: {
    axis: 'x',
    unit: 'px',
    min: 220,
    max: 760,
    fold: 150,
    keep: 320,
    floor: 0,
    name: 'The right side',
  },
  bottom: {
    axis: 'y',
    unit: 'px',
    min: 110,
    max: 620,
    fold: 70,
    keep: 150,
    floor: 0,
    name: 'The foot',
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

/** The places where a pane docks. */
export const PLACES = ['left', 'right', 'bottom'] as const;
export type Place = (typeof PLACES)[number];

/** The panes that dock. */
export const DOCK_PANES = ['side', 'tools', 'panel', 'ai'] as const;
export type DockPane = (typeof DOCK_PANES)[number];

/** The place of each pane that you never moved. */
export const FIRST_PLACE: Record<DockPane, Place> = {
  side: 'left',
  tools: 'right',
  panel: 'bottom',
  ai: 'right',
};

/** The name of each place for people: "Move to the foot". */
export const PLACE_NAMES: Record<Place, string> = { left: 'Left', right: 'Right', bottom: 'Foot' };

/** The place of each pane that you moved. A pane that is not here is at its first place. */
export type Dock = Partial<Record<DockPane, Place>>;

export const isPlace = (value: unknown): value is Place =>
  (PLACES as readonly unknown[]).includes(value);

export function placeOf(dock: Dock, pane: DockPane): Place {
  return dock[pane] ?? FIRST_PLACE[pane];
}

/** The dock after a pane moves to a place. A pane back at its first place leaves the record. */
export function docked(dock: Dock, pane: DockPane, place: Place): Dock {
  const next: Dock = { ...dock };
  if (place === FIRST_PLACE[pane]) delete next[pane];
  else next[pane] = place;
  return next;
}

/** The panes at a place, of the panes that show, in a fixed order. */
export function panesAt(dock: Dock, place: Place, shown: readonly DockPane[]): DockPane[] {
  return DOCK_PANES.filter((p) => shown.includes(p) && placeOf(dock, p) === place);
}

/** The places that a store may hold: known panes at known places, not at their first place. */
export function cleanDock(value: unknown): Dock {
  if (!value || typeof value !== 'object') return {};
  let out: Dock = {};
  for (const p of DOCK_PANES) {
    const v = (value as Record<string, unknown>)[p];
    if (isPlace(v)) out = docked(out, p, v);
  }
  return out;
}

/** What the storage keeps for an IDE in a look. */
export interface Layout {
  sizes: Sizes;
  dock: Dock;
}

const VERSION = 2;

/** The sizes of version 1 were kept by pane; the panes were at their first places. */
const V1: Record<string, PaneId> = {
  side: 'left',
  tools: 'right',
  panel: 'bottom',
  split: 'split',
  stack: 'stack',
};

/** The text that the storage keeps. */
export function encodeLayout(layout: Layout): string {
  return JSON.stringify({ v: VERSION, sizes: layout.sizes, dock: layout.dock });
}

/** The layout of a text of the storage. A text that is wrong or from a newer version gives the first layout. */
export function decodeLayout(raw: string | null): Layout {
  const none: Layout = { sizes: {}, dock: {} };
  if (!raw) return none;
  try {
    const v = JSON.parse(raw) as { v?: unknown; sizes?: unknown; dock?: unknown } | null;
    if (!v) return none;
    if (v.v === 1 && v.sizes && typeof v.sizes === 'object') {
      const moved: Record<string, unknown> = {};
      for (const [k, size] of Object.entries(v.sizes)) if (V1[k]) moved[V1[k]] = size;
      return { sizes: cleanSizes(moved), dock: {} };
    }
    if (v.v !== VERSION) return none;
    return { sizes: cleanSizes(v.sizes), dock: cleanDock(v.dock) };
  } catch {
    return none;
  }
}

/** The panes that a layout opens (true) or closes (false). A pane that is not here stays as it is. */
export type Open = Partial<Record<DockPane, boolean>>;

/** A layout with a name: Focus, Balanced and Wide come with Moss, the others are yours. */
export interface Preset extends Layout {
  id: string;
  name: string;
  open: Open;
  /** True for a layout that comes with Moss: it has no sizes or places of its own. */
  builtIn?: boolean;
}

export const BUILT_IN: readonly Preset[] = [
  {
    id: 'focus',
    name: 'Focus',
    builtIn: true,
    sizes: {},
    dock: {},
    open: { side: false, tools: false, panel: false, ai: false },
  },
  {
    id: 'balanced',
    name: 'Balanced',
    builtIn: true,
    sizes: {},
    dock: {},
    open: { side: true, tools: true, panel: true, ai: false },
  },
  {
    id: 'wide',
    name: 'Wide',
    builtIn: true,
    sizes: {},
    dock: {},
    open: { side: true, tools: false, panel: true, ai: false },
  },
];

/** At most this many layouts of your own, for each IDE in each look. */
export const MAX_PRESETS = 8;
export const PRESET_NAME_MAX = 24;

/** A name that people can read: one line, no longer than the limit. Empty when nothing is left. */
export function presetName(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim().slice(0, PRESET_NAME_MAX).trim();
}

function cleanOpen(value: unknown): Open {
  const out: Open = {};
  if (!value || typeof value !== 'object') return out;
  for (const p of DOCK_PANES) {
    const v = (value as Record<string, unknown>)[p];
    if (typeof v === 'boolean') out[p] = v;
  }
  return out;
}

/** Your layouts that a store may hold: each with an id and a name, no more than the limit. */
export function cleanPresets(value: unknown): Preset[] {
  if (!Array.isArray(value)) return [];
  const out: Preset[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const name = typeof r.name === 'string' ? presetName(r.name) : '';
    if (typeof r.id !== 'string' || !/^[a-z0-9-]{1,40}$/.test(r.id) || !name) continue;
    if (out.some((p) => p.id === r.id) || BUILT_IN.some((p) => p.id === r.id)) continue;
    out.push({
      id: r.id,
      name,
      sizes: cleanSizes(r.sizes),
      dock: cleanDock(r.dock),
      open: cleanOpen(r.open),
    });
    if (out.length === MAX_PRESETS) break;
  }
  return out;
}

export function encodePresets(presets: readonly Preset[]): string {
  return JSON.stringify({ v: 1, presets });
}

export function decodePresets(raw: string | null): Preset[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as { v?: unknown; presets?: unknown } | null;
    return v && v.v === 1 ? cleanPresets(v.presets) : [];
  } catch {
    return [];
  }
}

/**
 * Your list after you save the layout of now under a name. A layout with the same name gets the
 * new one; else it comes at the end, and the oldest goes when the list is full.
 */
export function savePreset(
  presets: readonly Preset[],
  name: string,
  layout: Layout,
  open: Open,
  id: string,
): Preset[] {
  const clean = presetName(name);
  if (!clean) return [...presets];
  const same = presets.find((p) => p.name.toLowerCase() === clean.toLowerCase());
  const next: Preset = {
    id: same?.id ?? id,
    name: clean,
    sizes: { ...layout.sizes },
    dock: { ...layout.dock },
    open: { ...open },
  };
  if (same) return presets.map((p) => (p === same ? next : p));
  return [...presets, next].slice(-MAX_PRESETS);
}

function sameRecord(a: object, b: object): boolean {
  const ka = Object.keys(a).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
  const kb = Object.keys(b).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
  return (
    ka.length === kb.length &&
    ka.every((k) => (a as Record<string, unknown>)[k] === (b as Record<string, unknown>)[k])
  );
}

/**
 * True when the layout of now is the layout of the preset: the same places, sizes and open panes.
 * `open` has the panes of the look; a pane that the look does not have does not count.
 */
export function isPreset(preset: Preset, layout: Layout, open: Open): boolean {
  if (!sameRecord(preset.dock, layout.dock) || !sameRecord(preset.sizes, layout.sizes))
    return false;
  return DOCK_PANES.every(
    (p) => preset.open[p] === undefined || open[p] === undefined || preset.open[p] === open[p],
  );
}

export const layoutKey = (ide: IdeId, look: LookId): string => `${ide}:${look}`;
export const storageKey = (ide: IdeId, look: LookId): string => `rumi.moss.layout.${ide}.${look}`;

/** The name of the CSS property of a place: `--moss-size-left`. A look reads it with a fallback. */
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
