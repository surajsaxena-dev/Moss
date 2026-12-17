/** The trees of your extensions: what a view has now, one branch at a time (pins: extensions/Views.tsx). */
import { create } from 'zustand';
import { type ExtIcon, hostAsk } from './host.ts';

export interface Branch {
  key: string;
  /** The own id of the item, when it has one: an open branch stays open after a change. */
  id?: string;
  label: string;
  description?: string;
  tooltip?: string;
  /** 0: no children, 1: closed, 2: open at first. */
  open: 0 | 1 | 2;
  icon?: ExtIcon;
  path?: string | null;
  command: boolean;
  context?: string;
}

export interface Branches {
  message?: string;
  items: Branch[];
}

/** The changes of each view, by "repoId:view": a view reads its branches again after one. */
export const useTrees = create<{ changes: Readonly<Record<string, number>> }>(() => ({
  changes: {},
}));

const timers = new Map<string, number>();

/** A tree has other items. Many changes at once read it once. */
export function treeChanged(repoId: string, view: string): void {
  const key = `${repoId}:${view}`;
  if (timers.has(key)) return;
  timers.set(
    key,
    window.setTimeout(() => {
      timers.delete(key);
      useTrees.setState((s) => ({ changes: { ...s.changes, [key]: (s.changes[key] ?? 0) + 1 } }));
    }, 80),
  );
}

/** The items of a branch, or of the whole view. Null: the extension gives no tree for it (yet). */
export const readBranch = (repoId: string, view: string, key?: string): Promise<Branches | null> =>
  hostAsk<Branches>(repoId, 'moss/branch', key ? { view, key } : { view });
