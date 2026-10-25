/**
 * The layout of each IDE in each look: the sizes of the places and where each
 * pane docks (model.ts), and your saved layouts. They stay in the storage of
 * this browser (`rumi.moss.layout.<ide>.<look>`, `rumi.moss.layouts.<ide>.<look>`).
 * A private window or a full storage does not stop Moss: the layout then stays
 * for this page.
 */
import type { CSSProperties } from 'react';
import { create } from 'zustand';
import type { IdeId } from '../ides.ts';
import type { LookId } from '../looks.ts';
import {
  type Dock,
  type DockPane,
  decodeLayout,
  decodePresets,
  docked,
  encodeLayout,
  encodePresets,
  type Layout,
  layoutKey,
  type Open,
  type PaneId,
  type Place,
  type Preset,
  type Sizes,
  savePreset,
  storageKey,
  varsOf,
} from './model.ts';

interface LayoutStore {
  layouts: Record<string, Layout>;
  presets: Record<string, Preset[]>;
}

export const useLayout = create<LayoutStore>(() => ({ layouts: {}, presets: {} }));

/** The layouts and the lists that the storage gave, one object for each key, so a render sees the same one. */
const saved = new Map<string, Layout>();
const savedPresets = new Map<string, Preset[]>();

/** The first layout: every pane at its first place and size. */
const NONE: Layout = Object.freeze({
  sizes: Object.freeze({}) as Sizes,
  dock: Object.freeze({}) as Dock,
}) as Layout;
const NO_PRESETS: Preset[] = Object.freeze([]) as unknown as Preset[];

export const presetsKey = (ide: IdeId, look: LookId): string => `rumi.moss.layouts.${ide}.${look}`;

const isEmpty = (l: Layout): boolean =>
  Object.keys(l.sizes).length === 0 && Object.keys(l.dock).length === 0;

function fromStorage(ide: IdeId, look: LookId): Layout {
  try {
    const layout = decodeLayout(localStorage.getItem(storageKey(ide, look)));
    return isEmpty(layout) ? NONE : layout;
  } catch {
    return NONE;
  }
}

function toStorage(ide: IdeId, look: LookId, layout: Layout): void {
  try {
    if (isEmpty(layout)) localStorage.removeItem(storageKey(ide, look));
    else localStorage.setItem(storageKey(ide, look), encodeLayout(layout));
  } catch {
    // The layout stays for this page.
  }
}

function load(ide: IdeId, look: LookId): Layout {
  const key = layoutKey(ide, look);
  let have = saved.get(key);
  if (!have) {
    have = fromStorage(ide, look);
    saved.set(key, have);
  }
  return have;
}

/** The layout of an IDE in a look now. */
export function layoutOf(ide: IdeId, look: LookId): Layout {
  return useLayout.getState().layouts[layoutKey(ide, look)] ?? load(ide, look);
}

/** The layout of an IDE in a look, for a component. */
export function useLayoutOf(ide: IdeId, look: LookId): Layout {
  return useLayout((s) => s.layouts[layoutKey(ide, look)] ?? load(ide, look));
}

/** The sizes of an IDE in a look now. */
export function sizesOf(ide: IdeId, look: LookId): Sizes {
  return layoutOf(ide, look).sizes;
}

/** The sizes of an IDE in a look, for a component. */
export function useSizes(ide: IdeId, look: LookId): Sizes {
  return useLayoutOf(ide, look).sizes;
}

/** Where the panes of an IDE in a look dock, for a component. */
export function useDock(ide: IdeId, look: LookId): Dock {
  return useLayoutOf(ide, look).dock;
}

function put(ide: IdeId, look: LookId, next: Layout): void {
  const key = layoutKey(ide, look);
  const layout = isEmpty(next) ? NONE : next;
  saved.set(key, layout);
  toStorage(ide, look, layout);
  useLayout.setState((s) => ({ layouts: { ...s.layouts, [key]: layout } }));
}

/** Change the size of one place. Null: the place goes back to the first size of its look. */
export function setSize(ide: IdeId, look: LookId, pane: PaneId, size: number | null): void {
  const now = layoutOf(ide, look);
  const sizes: Sizes = { ...now.sizes };
  if (size === null) delete sizes[pane];
  else sizes[pane] = size;
  put(ide, look, { ...now, sizes });
}

/** Dock a pane at a place. */
export function movePane(ide: IdeId, look: LookId, pane: DockPane, place: Place): void {
  const now = layoutOf(ide, look);
  put(ide, look, { ...now, dock: docked(now.dock, pane, place) });
}

/** Give an IDE in a look the places and the sizes of a layout. */
export function setLayout(ide: IdeId, look: LookId, layout: Layout): void {
  put(ide, look, { sizes: { ...layout.sizes }, dock: { ...layout.dock } });
}

/** Every pane of an IDE in a look goes back to its first place and size. */
export function resetLayout(ide: IdeId, look: LookId): void {
  put(ide, look, NONE);
}

/** Your saved layouts of an IDE in a look. */
export function presetsOf(ide: IdeId, look: LookId): Preset[] {
  const key = layoutKey(ide, look);
  const have = useLayout.getState().presets[key] ?? savedPresets.get(key);
  if (have) return have;
  let list = NO_PRESETS;
  try {
    const read = decodePresets(localStorage.getItem(presetsKey(ide, look)));
    if (read.length > 0) list = read;
  } catch {
    // No list in a private window.
  }
  savedPresets.set(key, list);
  return list;
}

/** Your saved layouts of an IDE in a look, for a component. */
export function usePresets(ide: IdeId, look: LookId): Preset[] {
  return useLayout((s) => s.presets[layoutKey(ide, look)] ?? presetsOf(ide, look));
}

function putPresets(ide: IdeId, look: LookId, list: Preset[]): void {
  const key = layoutKey(ide, look);
  savedPresets.set(key, list);
  try {
    if (list.length === 0) localStorage.removeItem(presetsKey(ide, look));
    else localStorage.setItem(presetsKey(ide, look), encodePresets(list));
  } catch {
    // The list stays for this page.
  }
  useLayout.setState((s) => ({ presets: { ...s.presets, [key]: list } }));
}

/** Save the layout of now under a name (a layout with that name gets the new one). Returns its id. */
export function saveLayoutAs(ide: IdeId, look: LookId, name: string, open: Open): string | null {
  const before = presetsOf(ide, look);
  const id = `mine-${Date.now().toString(36)}`;
  const list = savePreset(before, name, layoutOf(ide, look), open, id);
  if (list.length === before.length && list.every((p, i) => p === before[i])) return null;
  putPresets(ide, look, list);
  const lower = name.replace(/\s+/g, ' ').trim().toLowerCase();
  return list.find((p) => p.name.toLowerCase() === lower)?.id ?? id;
}

/** Forget one of your layouts. */
export function deleteLayout(ide: IdeId, look: LookId, id: string): void {
  putPresets(
    ide,
    look,
    presetsOf(ide, look).filter((p) => p.id !== id),
  );
}

/** The properties for the root of a look: its `data-moss-layout` and the sizes as CSS properties. */
export function useLayoutRoot(
  ide: IdeId,
  look: LookId,
): { 'data-moss-layout': IdeId; style: CSSProperties } {
  const sizes = useSizes(ide, look);
  return { 'data-moss-layout': ide, style: varsOf(sizes) as CSSProperties };
}
