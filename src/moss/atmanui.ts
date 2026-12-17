/**
 * The views of Atman: which one is in front in each of its two pools, the help text and the dialog.
 * They stay when the look changes.
 *
 * Show a view with `showTop` or `showBottom`, not with the store alone: the pane that holds the view
 * can be hidden, and then the view would change where nobody sees it.
 *
 * In Threadwork the plots have a place of their own under the values. Each of the two shows alone or
 * both show: the icon of one never hides the other.
 */
import { create } from 'zustand';
import {
  type Hideable,
  offerPane,
  paneShowsNow,
  setPane,
  showPane,
  togglePane,
  useHidden,
} from './layout/hide.ts';
import { lookOf } from './moss.ts';

export type TopPane =
  | 'help'
  | 'variables'
  | 'plots'
  | 'files'
  | 'outline'
  | 'find'
  | 'debugger'
  | 'problems';
export type BottomPane = 'console' | 'history' | 'terminal' | 'tests' | 'debug';

/** The two parts of the tools of Threadwork: the view in front (the values first), and the plots. */
export interface Parts {
  view: boolean;
  /** Null: hidden until there is a new plot. False: hidden by you. */
  plots: boolean | null;
}

export const useAtmanUi = create<{
  top: TopPane;
  bottom: BottomPane;
  parts: Parts;
  help: { name: string; body: string } | null;
  dialog: 'prefs' | 'keys' | null;
}>(() => ({
  top: 'variables',
  bottom: 'console',
  parts: { view: true, plots: null },
  help: null,
  dialog: null,
}));

const ATMAN = 'atman';
const BOTTOM: readonly string[] = ['console', 'history', 'terminal', 'tests', 'debug'];

type View = TopPane | BottomPane;
const isBottom = (view: View): view is BottomPane => BOTTOM.includes(view);

/** The pane that holds a view. Threadwork has the console, and the help, at the foot. */
export function paneOfView(view: View, look: string = lookOf(ATMAN)): Hideable {
  return look === 'threadwork' && (view === 'help' || isBottom(view)) ? 'panel' : 'tools';
}

/** The part of the tools that holds a view in Threadwork. Null: the pane has no parts. */
function partOf(view: View, look: string): keyof Parts | null {
  if (look !== 'threadwork' || paneOfView(view, look) === 'panel') return null;
  return view === 'plots' ? 'plots' : 'view';
}

/** What decides whether a view shows: the views in front, and the panes that show. */
export interface Shown {
  top: string;
  bottom: string;
  parts: Parts;
  tools: boolean;
  low: boolean;
}

/** A view shows: it is in front of its pool, and its pane shows. */
export function viewShows(view: View, s: Shown, look: string): boolean {
  if (!(paneOfView(view, look) === 'panel' ? s.low : s.tools)) return false;
  const part = partOf(view, look);
  if (part && !s.parts[part]) return false;
  if (part === 'plots') return true;
  return (isBottom(view) ? s.bottom : s.top) === view;
}

/** `offer`: something new is in the view (a run, a plot). It does not open what you hid. */
function show(view: View, offer: boolean): void {
  const pane = paneOfView(view);
  const part = partOf(view, lookOf(ATMAN));
  const { parts } = useAtmanUi.getState();
  if (part && !(offer && parts[part] === false)) {
    const alone: Parts =
      part === 'plots' ? { view: false, plots: true } : { view: true, plots: null };
    // A pane that was hidden comes back with the part that you asked for.
    const hidden = useHidden.getState().hidden[ATMAN] !== false && !paneShowsNow(ATMAN, pane);
    useAtmanUi.setState({ parts: hidden ? alone : { ...parts, [part]: true } });
  }
  if (offer) offerPane(ATMAN, pane);
  else showPane(ATMAN, pane);
}

/** Show a view of the upper pool: the variables, the plots, the outline… */
export function showTop(top: TopPane, offer = false): void {
  // The plots of Threadwork have their own place: the view above them stays.
  if (partOf(top, lookOf(ATMAN)) !== 'plots') useAtmanUi.setState({ top });
  show(top, offer);
}

/** Show a view of the lower pool: the console, the terminal, the tests… */
export function showBottom(bottom: BottomPane, offer = false): void {
  useAtmanUi.setState({ bottom });
  show(bottom, offer);
}

/** Hide one of the two parts of the tools. With the last one, the pane hides. */
export function hidePart(part: keyof Parts): void {
  const { parts } = useAtmanUi.getState();
  if (part === 'plots' ? parts.view : parts.plots)
    useAtmanUi.setState({ parts: { ...parts, [part]: false } });
  else if (paneShowsNow(ATMAN)) togglePane(ATMAN);
  else setPane(ATMAN, 'tools', false);
}

/** Hide a view that shows: its part in Threadwork, or the pane that holds it. */
export function hideView(view: View): void {
  const look = lookOf(ATMAN);
  const part = partOf(view, look);
  if (part) hidePart(part);
  else togglePane(ATMAN, paneOfView(view, look));
}

/** Show a view, or hide it when it shows (`only`: never hide). */
export function toggleView(view: View, only = false): void {
  const { top, bottom, parts } = useAtmanUi.getState();
  const tools = paneShowsNow(ATMAN);
  const low = paneShowsNow(ATMAN, 'panel');
  if (viewShows(view, { top, bottom, parts, tools, low }, lookOf(ATMAN))) {
    if (!only) hideView(view);
  } else if (isBottom(view)) showBottom(view);
  else showTop(view);
}
