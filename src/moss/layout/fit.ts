/**
 * The places of an IDE that fit in the window. A narrow window has no room
 * for the left side, the editor and the right side together: a side folds.
 * Your choice stays as it is (the stores keep it), and a wider window shows
 * the pane again. When only one of the two fits, the one where you opened a
 * pane last shows: open the tools on the right, and the left side folds.
 * The foot never folds by the width.
 *
 * A pane that does not fit beside the editor even alone opens as a sheet over
 * the editor; below 640 px the sheet of the assistant takes the whole width.
 *
 * The pure part (`fitOf`, `fitsAlone`) has the rules; the store keeps the
 * width of the window, the side where you opened a pane last, the panes that
 * the window folds now (the toggles read them: a toggle of a folded pane
 * shows it), the sheet, and where the panes of the IDE in front dock.
 */
import { useEffect } from 'react';
import { create } from 'zustand';
import { type Dock, type DockPane, PANES, placeOf } from './model.ts';

/**
 * The room around the editor and its panes, in px: one number for every look, so it is the
 * widest frame of the looks. Measured with one pane open (the window less the editor and the
 * pane, gap included): Strata 90 (its strip on the right), Tide 30–36, Threadwork 30,
 * Constellation 0. With GAP this is 107, so no look scrolls sideways; a look with a thinner
 * frame folds a pane up to 107 px earlier than it must.
 */
const FRAME = 95;
/** The gap between two panes, in px. */
const GAP = 12;

export type Side = 'left' | 'right';
export type Fit = Record<Side, boolean>;

/** The smallest width of each pane beside the editor, in px. */
export const PANE_MIN: Record<DockPane, number> = {
  side: PANES.left.min,
  tools: PANES.right.min,
  panel: PANES.right.min,
  ai: 320,
};

const FIRST_MIN: Record<Side, number> = {
  left: PANES.left.min,
  right: PANES.right.min,
};

/** The sides that show in a window of this width, of the sides that have an open pane. */
export function fitOf(
  width: number,
  open: Fit,
  last: Side,
  mins: Record<Side, number> = FIRST_MIN,
): Fit {
  const room = width - FRAME - PANES.left.keep;
  const left = mins.left + GAP;
  const right = mins.right + GAP;
  const fitsLeft = open.left && room >= left;
  const fitsRight = open.right && room >= right;
  if (fitsLeft && fitsRight && room < left + right)
    return last === 'right' ? { left: false, right: true } : { left: true, right: false };
  return { left: fitsLeft, right: fitsRight };
}

/** True when the pane fits beside the editor alone. Else its button shows it as a sheet over the editor. */
export function fitsAlone(width: number, pane: DockPane): boolean {
  return width - FRAME - PANES.left.keep >= PANE_MIN[pane] + GAP;
}

/** Below this width the sheet of the assistant takes the whole width of the window. */
export const FULL_SHEET = 640;

/** The form of a sheet: beside the edge of the window, or the whole width. */
export function sheetForm(pane: DockPane, width: number): 'sheet' | 'full' {
  return pane === 'ai' && width < FULL_SHEET ? 'full' : 'sheet';
}

interface WindowFit {
  width: number;
  last: Side;
  /** Where the panes of the IDE in front dock (the dock of its look sets it). */
  dock: Dock;
  /** The panes that are open but that the window folds now. */
  folded: Partial<Record<DockPane, boolean>>;
  /** The pane that shows as a sheet over the editor, in a window where it does not fit. */
  sheet: DockPane | null;
  /** True when the sheet opened with its pane (Esc then closes the pane), not by its button. */
  sheetAuto: boolean;
}

export const useWindowFit = create<WindowFit>(() => ({
  width: typeof window === 'undefined' ? Number.POSITIVE_INFINITY : window.innerWidth,
  last: 'left',
  dock: {},
  folded: {},
  sheet: null,
  sheetAuto: false,
}));

const sideOf = (pane: DockPane): Side | null => {
  const place = placeOf(useWindowFit.getState().dock, pane);
  return place === 'bottom' ? null : place;
};

if (typeof window !== 'undefined')
  window.addEventListener('resize', () => {
    const width = window.innerWidth;
    const { sheet } = useWindowFit.getState();
    // A window that has room for the pane again ends the sheet: the pane shows if you left it open.
    if (sheet && fitsAlone(width, sheet))
      useWindowFit.setState({
        width,
        sheet: null,
        sheetAuto: false,
        last: sideOf(sheet) ?? useWindowFit.getState().last,
      });
    else useWindowFit.setState({ width });
  });

/** A pane that you open: in a narrow window its side is the one that shows. */
export function opened(pane: DockPane): void {
  const side = sideOf(pane);
  if (side && useWindowFit.getState().last !== side) useWindowFit.setState({ last: side });
}

/** True when the pane is open but the window folds it now. */
export function foldedByWindow(pane: DockPane): boolean {
  return useWindowFit.getState().folded[pane] === true;
}

/** Show a pane as a sheet over the editor, or end the sheet (null). `auto`: it opened with its pane. */
export function setSheet(pane: DockPane | null, auto = false): void {
  useWindowFit.setState({ sheet: pane, sheetAuto: pane !== null && auto });
}

const NONE: WindowFit['folded'] = {};

/**
 * The sides that show, of the sides with an open pane. `panes` are the open panes on each side:
 * the panes of a side that folds are folded by the window.
 */
export function useFit(
  open: Fit,
  panes: Record<Side, readonly DockPane[]>,
  mins?: Record<Side, number>,
): Fit {
  const width = useWindowFit((s) => s.width);
  const last = useWindowFit((s) => s.last);
  const fit = fitOf(width, open, last, mins);
  const key = [
    ...(open.left && !fit.left ? panes.left : []),
    ...(open.right && !fit.right ? panes.right : []),
  ].join(',');
  useEffect(() => {
    const folded: WindowFit['folded'] = {};
    for (const p of key ? (key.split(',') as DockPane[]) : []) folded[p] = true;
    useWindowFit.setState({ folded });
    return () => useWindowFit.setState({ folded: NONE });
  }, [key]);
  return fit;
}

/**
 * Items of a row that drop out whole when the row is too narrow: each item
 * with `data-drop="<rank>"` can drop, the highest rank first. A dropped item
 * gets `hidden`, so it leaves the Tab order too. An item with no rank stays.
 */
export function dropToFit(row: HTMLElement): void {
  const items = [...row.querySelectorAll<HTMLElement>('[data-drop]')];
  for (const item of items) item.hidden = false;
  const order = items.sort((a, b) => Number(b.dataset.drop) - Number(a.dataset.drop));
  for (const item of order) {
    if (row.scrollWidth <= row.clientWidth + 1) return;
    item.hidden = true;
  }
}

/** Keep the items of a row that fit (dropToFit), after each change of its size or of its items. */
export function useDropToFit(ref: { current: HTMLElement | null }): void {
  useEffect(() => {
    const row = ref.current;
    if (!row) return;
    let frame = 0;
    const fit = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => dropToFit(row));
    };
    dropToFit(row);
    const size = new ResizeObserver(fit);
    size.observe(row);
    const items = new MutationObserver(fit);
    items.observe(row, { childList: true, subtree: true, characterData: true });
    return () => {
      cancelAnimationFrame(frame);
      size.disconnect();
      items.disconnect();
    };
  }, [ref]);
}
