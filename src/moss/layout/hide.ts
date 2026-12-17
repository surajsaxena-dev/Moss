/**
 * The panes beside the code that you can hide: the tools of an IDE (Reach and Blueprint, the
 * variables and the plots of Atman, the loom of Zeal) and the console of Atman.
 *
 * - They start hidden, so the editor has the window. Their icon in the bottom bar shows them.
 * - What you leave open is open again the next time (this browser keeps it, for each IDE).
 * - A run can offer a pane (`offerPane`): the console with its output, the plots with a new plot. It
 *   opens for this page only, and not when you hid it yourself since Moss opened.
 *
 * The side view and the panel of Soul and Gusto keep their own switch (store.ts).
 */
import { create } from 'zustand';
import { fitsAlone, foldedByWindow, opened, setSheet, useWindowFit } from './fit.ts';
import { placeOf } from './model.ts';

export type Hideable = 'tools' | 'panel';

const KEY = 'rumi.moss.thread.tools';

const keyOf = (ide: string, pane: Hideable) => (pane === 'tools' ? ide : `${ide}:${pane}`);

function saved(): Record<string, boolean> {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? 'null') as unknown;
    return v && typeof v === 'object' ? (v as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

/** The panes by their key: false is open, true is hidden by you, and no entry is hidden as at first. */
export const useHidden = create<{ hidden: Record<string, boolean> }>(() => ({
  hidden: Object.fromEntries(Object.entries(saved()).filter(([, hidden]) => hidden === false)),
}));

export const isPaneOpen = (hidden: Record<string, boolean>, ide: string, pane: Hideable): boolean =>
  hidden[keyOf(ide, pane)] === false;

/** True when you left the pane open. (A narrow window can still fold it: fit.ts.) */
export function usePaneOpen(ide: string, pane: Hideable = 'tools'): boolean {
  return useHidden((s) => isPaneOpen(s.hidden, ide, pane));
}

/** Open or hide a pane, and keep the choice. */
export function setPane(ide: string, pane: Hideable, open: boolean): void {
  if (open) opened(pane);
  const key = keyOf(ide, pane);
  useHidden.setState((s) => ({ hidden: { ...s.hidden, [key]: !open } }));
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...saved(), [key]: !open }));
  } catch {
    // A private window: the choice stays for this page.
  }
}

/** A pane shows when you left it open and the window does not fold it, or as a sheet. */
export function paneShows(
  hidden: Record<string, boolean>,
  fit: { folded: Partial<Record<string, boolean>>; sheet: string | null },
  ide: string,
  pane: Hideable,
): boolean {
  return fit.sheet === pane || (isPaneOpen(hidden, ide, pane) && fit.folded[pane] !== true);
}

/** Does the pane show now? */
export const paneShowsNow = (ide: string, pane: Hideable = 'tools'): boolean =>
  paneShows(useHidden.getState().hidden, useWindowFit.getState(), ide, pane);

/** A window with no room for the pane beside the editor shows it as a sheet. The foot always fits. */
function asSheet(pane: Hideable): boolean {
  const { width, dock } = useWindowFit.getState();
  return placeOf(dock, pane) !== 'bottom' && !fitsAlone(width, pane);
}

/** Show a pane: where it docks, or as a sheet. The sheet does not change your choice of the pane. */
export function showPane(ide: string, pane: Hideable = 'tools'): void {
  if (asSheet(pane)) setSheet(pane);
  else setPane(ide, pane, true);
}

/** Show or hide a pane. One that the window folds (it is open) comes in the place of the side view. */
export function togglePane(ide: string, pane: Hideable = 'tools'): void {
  if (asSheet(pane)) setSheet(useWindowFit.getState().sheet === pane ? null : pane);
  else if (foldedByWindow(pane)) opened(pane);
  else setPane(ide, pane, !isPaneOpen(useHidden.getState().hidden, ide, pane));
}

/** Show a pane for something new in it, unless you hid the pane since Moss opened. */
export function offerPane(ide: string, pane: Hideable): void {
  const key = keyOf(ide, pane);
  if (useHidden.getState().hidden[key] !== undefined) return;
  useHidden.setState((s) => ({ hidden: { ...s.hidden, [key]: false } }));
}

/** The switch of a pane for its place: the × of its bar, a drag that makes it too small, a layout. */
export function paneFold(ide: string, pane: Hideable) {
  return { close: () => setPane(ide, pane, false), reopen: () => setPane(ide, pane, true) };
}
