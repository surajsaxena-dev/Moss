/**
 * The panes of Threadwork that fit in the window. A narrow window has no
 * room for the side view, the editor and the tools together: a pane folds,
 * the tools first. Your choice stays as it is (the stores keep it), and a
 * wider window shows the pane again. When only one of the two fits, the one
 * that you opened last shows: open the tools, and the side view folds.
 *
 * The pure part (`fitOf`) has the rule; the store keeps the width of the
 * window, the pane that you opened last, and the panes that the window
 * folds now (the toggles read them: a toggle of a folded pane shows it).
 */
import { useEffect } from 'react';
import { create } from 'zustand';
import { PANES } from './model.ts';

/** The rail of the views and the margins around the panes, in px. */
const FRAME = 95;
/** The gap between two panes, in px. */
const GAP = 12;

export type FitPane = 'side' | 'tools';
export type Fit = Record<FitPane, boolean>;

/** The panes that show in a window of this width, of the panes that are open. */
export function fitOf(width: number, open: Fit, last: FitPane): Fit {
  const room = width - FRAME - PANES.side.keep;
  const side = PANES.side.min + GAP;
  const tools = PANES.tools.min + GAP;
  const fitsSide = open.side && room >= side;
  const fitsTools = open.tools && room >= tools;
  if (fitsSide && fitsTools && room < side + tools)
    return last === 'tools' ? { side: false, tools: true } : { side: true, tools: false };
  return { side: fitsSide, tools: fitsTools };
}

/** True when the pane fits beside the editor alone. Else its button shows it as a sheet over the editor. */
export function fitsAlone(width: number, pane: FitPane): boolean {
  return width - FRAME - PANES.side.keep >= PANES[pane].min + GAP;
}

const NONE: Fit = { side: false, tools: false };

interface WindowFit {
  width: number;
  last: FitPane;
  /** The panes that are open but that the window folds now. */
  folded: Fit;
  /** The pane that shows as a sheet over the editor, in a window where it does not fit alone. */
  sheet: FitPane | null;
}

export const useWindowFit = create<WindowFit>(() => ({
  width: typeof window === 'undefined' ? Number.POSITIVE_INFINITY : window.innerWidth,
  last: 'side',
  folded: NONE,
  sheet: null,
}));

if (typeof window !== 'undefined')
  window.addEventListener('resize', () => {
    const width = window.innerWidth;
    const { sheet } = useWindowFit.getState();
    // A window that has room for the pane again ends the sheet: the pane shows if you left it open.
    useWindowFit.setState(
      sheet && fitsAlone(width, sheet) ? { width, sheet: null, last: sheet } : { width },
    );
  });

/** A pane that you open: in a narrow window it is the one that shows. */
export function opened(pane: FitPane): void {
  if (useWindowFit.getState().last !== pane) useWindowFit.setState({ last: pane });
}

/** True when the pane is open but the window folds it now. */
export function foldedByWindow(pane: FitPane): boolean {
  return useWindowFit.getState().folded[pane];
}

/** The panes of Threadwork that show, of the panes that are open. */
export function useFit(open: Fit): Fit {
  const width = useWindowFit((s) => s.width);
  const last = useWindowFit((s) => s.last);
  const fit = fitOf(width, open, last);
  const side = open.side && !fit.side;
  const tools = open.tools && !fit.tools;
  useEffect(() => {
    useWindowFit.setState({ folded: { side, tools } });
    return () => useWindowFit.setState({ folded: NONE });
  }, [side, tools]);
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
