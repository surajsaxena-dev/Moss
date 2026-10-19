/**
 * The sizes of the panes, for each IDE and each look. They stay in the
 * storage of this browser (`rumi.moss.layout.<ide>.<look>`). A private window
 * or a full storage does not stop Moss: the sizes then stay for this page.
 */
import type { CSSProperties } from 'react';
import { create } from 'zustand';
import type { IdeId } from '../ides.ts';
import type { LookId } from '../looks.ts';
import {
  decodeSizes,
  encodeSizes,
  layoutKey,
  type PaneId,
  type Sizes,
  storageKey,
  varsOf,
} from './model.ts';

interface LayoutStore {
  sizes: Record<string, Sizes>;
}

export const useLayout = create<LayoutStore>(() => ({ sizes: {} }));

/** The sizes of a key, as the storage gave them. One object for each key, so a render sees the same one. */
const saved = new Map<string, Sizes>();

/** No sizes: every pane has the first size of its look. */
const NONE: Sizes = Object.freeze({}) as Sizes;

function fromStorage(ide: IdeId, look: LookId): Sizes {
  try {
    const sizes = decodeSizes(localStorage.getItem(storageKey(ide, look)));
    return Object.keys(sizes).length > 0 ? sizes : NONE;
  } catch {
    return NONE;
  }
}

function toStorage(ide: IdeId, look: LookId, sizes: Sizes): void {
  try {
    if (Object.keys(sizes).length === 0) localStorage.removeItem(storageKey(ide, look));
    else localStorage.setItem(storageKey(ide, look), encodeSizes(sizes));
  } catch {
    // The sizes stay for this page.
  }
}

function load(ide: IdeId, look: LookId): Sizes {
  const key = layoutKey(ide, look);
  let have = saved.get(key);
  if (!have) {
    have = fromStorage(ide, look);
    saved.set(key, have);
  }
  return have;
}

/** The sizes of an IDE in a look now. */
export function sizesOf(ide: IdeId, look: LookId): Sizes {
  return useLayout.getState().sizes[layoutKey(ide, look)] ?? load(ide, look);
}

/** The sizes of an IDE in a look, for a component. */
export function useSizes(ide: IdeId, look: LookId): Sizes {
  return useLayout((s) => s.sizes[layoutKey(ide, look)] ?? load(ide, look));
}

function put(ide: IdeId, look: LookId, next: Sizes): void {
  const key = layoutKey(ide, look);
  saved.set(key, next);
  toStorage(ide, look, next);
  useLayout.setState((s) => ({ sizes: { ...s.sizes, [key]: next } }));
}

/** Change the size of one pane. Null: the pane goes back to the first size of its look. */
export function setSize(ide: IdeId, look: LookId, pane: PaneId, size: number | null): void {
  const next: Sizes = { ...sizesOf(ide, look) };
  if (size === null) delete next[pane];
  else next[pane] = size;
  put(ide, look, Object.keys(next).length > 0 ? next : NONE);
}

/** All the panes of an IDE in a look go back to their first sizes. */
export function resetLayout(ide: IdeId, look: LookId): void {
  put(ide, look, NONE);
}

/** The properties for the root of a look: its `data-moss-layout` and the sizes as CSS properties. */
export function useLayoutRoot(
  ide: IdeId,
  look: LookId,
): { 'data-moss-layout': IdeId; style: CSSProperties } {
  const sizes = useSizes(ide, look);
  return { 'data-moss-layout': ide, style: varsOf(sizes) as CSSProperties };
}
