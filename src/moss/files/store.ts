/**
 * The state that the file views share: the files that you selected (⌘-click
 * and ⇧-click), the order of the tree that a range needs, the files that are
 * new (the tree and Orbit show them once), and the menu of a file.
 *
 * The tree, Orbit and the "used by" lists of Blueprint all read this store, so
 * a selection in one shows in the others.
 */
import { useMemo } from 'react';
import { create } from 'zustand';
import type { DirEntry } from '../../files/access.ts';
import { useCode } from '../store.ts';
import { type Pick, pickOne, pickRange, pickToggle, remap, tidy } from './model.ts';

interface SelectionStore extends Pick {
  repoId: string | null;
}

export const useSelection = create<SelectionStore>(() => ({
  repoId: null,
  paths: [],
  anchor: null,
}));

/** How a click changes the selection. */
export type PickMode = 'one' | 'toggle' | 'range';

/** The mode of a click: ⌘ or Ctrl adds, ⇧ takes a range. */
export function modeOf(e: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }): PickMode {
  if (e.shiftKey) return 'range';
  if (e.metaKey || e.ctrlKey) return 'toggle';
  return 'one';
}

// ---- The order of the tree ----------------------------------------------------------------------

const listings = new Map<string, DirEntry[]>();

/** The tree tells the store what it shows in a folder, so a range knows the order of the rows. */
export function noteListing(repoId: string, folder: string, entries: DirEntry[]): void {
  listings.set(`${repoId}:${folder}`, entries);
}

/** The files that the tree shows now, from top to bottom. */
export function visibleFiles(repoId: string): string[] {
  const expanded = useCode.getState().expanded;
  const out: string[] = [];
  const walk = (folder: string) => {
    for (const e of listings.get(`${repoId}:${folder}`) ?? []) {
      const path = folder ? `${folder}/${e.name}` : e.name;
      if (e.type === 'dir') {
        if (expanded[`${repoId}:${path}`]) walk(path);
      } else out.push(path);
    }
  };
  walk('');
  return out;
}

/**
 * Select a path. A plain click selects one file. ⌘ adds or removes one. ⇧
 * takes the files between the anchor and the path, in the order of the tree.
 * `order` is for a view that is not the tree (Orbit): the order of its files.
 */
export function selectPath(
  repoId: string,
  path: string,
  mode: PickMode = 'one',
  order?: readonly string[],
): void {
  const cur = useSelection.getState();
  const base: Pick = cur.repoId === repoId ? cur : { paths: [], anchor: null };
  let next: Pick;
  if (mode === 'toggle') next = base.paths.length ? pickToggle(base, path) : pickOne(path);
  else if (mode === 'range') next = pickRange(base, path, order ?? visibleFiles(repoId));
  else next = pickOne(path);
  useSelection.setState({ repoId, paths: next.paths, anchor: next.anchor });
  useCode.setState({ selected: next.anchor });
}

export function clearSelection(): void {
  useSelection.setState({ repoId: null, paths: [], anchor: null });
}

/** The selection after a move or a rename: the paths under `from` take their new place. */
export function remapSelection(repoId: string, from: string, to: string): void {
  const cur = useSelection.getState();
  if (cur.repoId !== repoId) return;
  useSelection.setState({
    paths: cur.paths.map((p) => remap(p, from, to)),
    anchor: cur.anchor === null ? null : remap(cur.anchor, from, to),
  });
}

/** The selected files of a repo, when two or more are selected; otherwise null. */
export function manySelected(repoId: string): string[] | null {
  const s = useSelection.getState();
  return s.repoId === repoId && s.paths.length > 1 ? s.paths : null;
}

/** The hook of the same. The paths stay in the order of the tree when it is known; the array is stable between renders. */
export function useMany(repoId: string): string[] | null {
  const repo = useSelection((s) => s.repoId);
  const paths = useSelection((s) => s.paths);
  return useMemo(() => {
    if (repo !== repoId || paths.length < 2) return null;
    const order = visibleFiles(repoId);
    return order.length
      ? tidy(paths, order).concat(paths.filter((p) => !order.includes(p)))
      : paths;
  }, [repo, repoId, paths]);
}

// ---- New files ---------------------------------------------------------------------------------

interface FxStore {
  /** The paths that just came in (a drop, a new file, a duplicate), with the time. */
  fresh: Record<string, number>;
}

export const useFx = create<FxStore>(() => ({ fresh: {} }));

/** Mark paths as new. The tree flashes them and Orbit lets their nodes come in. */
export function markFresh(paths: readonly string[]): void {
  const at = Date.now();
  useFx.setState((s) => ({
    fresh: { ...s.fresh, ...Object.fromEntries(paths.map((p) => [p, at])) },
  }));
  window.setTimeout(
    () =>
      useFx.setState((s) => ({
        fresh: Object.fromEntries(Object.entries(s.fresh).filter(([, t]) => t !== at)),
      })),
    2400,
  );
}

// ---- The menu of a file ------------------------------------------------------------------------

export interface FileMenuState {
  repoId: string;
  /** A file or a folder of the repo; '' is the top folder. */
  path: string;
  kind: 'file' | 'dir';
  x: number;
  y: number;
}

interface MenuStore {
  menu: FileMenuState | null;
  /** The path that is renamed in place now, with the box of its name on screen. */
  renaming: { repoId: string; path: string; rect: DOMRect | null; isNew?: boolean } | null;
}

export const useFileMenu = create<MenuStore>(() => ({ menu: null, renaming: null }));

export function openFileMenu(state: FileMenuState): void {
  useFileMenu.setState({ menu: state });
}

export function closeFileMenu(): void {
  useFileMenu.setState({ menu: null });
}

export function startRename(
  repoId: string,
  path: string,
  rect: DOMRect | null,
  isNew = false,
): void {
  useFileMenu.setState({ menu: null, renaming: { repoId, path, rect, isNew } });
}

export function stopRename(): void {
  useFileMenu.setState({ renaming: null });
}
