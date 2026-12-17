/**
 * The state of the page of a request in the room of Pulse: the part that is
 * open under the capsule, the view of the answer, the value under the lens,
 * the tries, Copy as code and Assist. One store for the room; the page of a
 * request reads it for the request that is open (usePulseUi.roomOpen).
 *
 * Motion plays when a state changes, never on a plain repaint: a new answer
 * (its shot number), a new view (the key of its panel), a new card.
 */
import { create } from 'zustand';
import type { AssistNeed } from '../assist.ts';
import type { ChartKind } from '../shape.ts';
import type { LineDraft } from './edits.ts';

/** The parts of a request, in the order of their chips. */
export type PartId = 'query' | 'auth' | 'headers' | 'body' | 'scripts' | 'checks' | 'settings';

/** The views of an answer, in the order of their bar. */
export type ViewId =
  | 'tree'
  | 'table'
  | 'chart'
  | 'preview'
  | 'raw'
  | 'shape'
  | 'similar'
  | 'diff'
  | 'stats';

export const VIEWS: ReadonlyArray<{ id: ViewId; name: string }> = [
  { id: 'tree', name: 'JSON' },
  { id: 'table', name: 'Table' },
  { id: 'chart', name: 'Chart' },
  { id: 'preview', name: 'Preview' },
  { id: 'raw', name: 'Raw' },
  { id: 'shape', name: 'Shape' },
  { id: 'similar', name: 'Similar' },
  { id: 'diff', name: 'Diff' },
  { id: 'stats', name: 'Stats' },
];

/** What Assist does for the request that is open. */
export type AssistTask = 'checks' | 'explain' | 'fix' | 'script' | 'name';

export interface AssistCard {
  task: AssistTask;
  /** The run of the agent, while it thinks and after. */
  runId: string | null;
  state: 'thinking' | 'ready' | 'failed';
  /** The words of a failure. */
  text: string | null;
  /** The proposals of Claude for this card (their shape depends on the task). */
  items: unknown[];
  /** A new card: its words appear one by one (once). */
  n: number;
  /** Your own words, for another try. */
  prompt?: string | undefined;
  /** What the run needs first (your OK, a sign-in, Claude Code): the card offers it. */
  need?: AssistNeed | null;
}

export interface ReqUi {
  /** The part that is open in a card under its chip, or null. */
  pop: PartId | null;
  /** Where the card of a part opens: the box of its chip (for its arrow). */
  popAt: { left: number; top: number; bottom: number } | null;
  /** The view that you picked, or null: then the kind of the answer picks it (a picture shows as one). */
  view: ViewId | null;
  /** The view is large, in front of the room. */
  front: boolean;
  /** The direction of the last change of view: the new view slides in from that side. */
  dir: 1 | -1;
  /** The path of the value under the lens ("body.data[0].status"), or null. */
  lens: string | null;
  /** The tries are open. */
  tries: boolean;
  /** The try that is picked in the tries, or null. */
  tryPick: string | null;
  /** Copy as code is open, and its language. */
  copy: boolean;
  copyLang: 'curl' | 'fetch' | 'python';
  /** Diff: the last answer, or the same GET to another place. */
  diffWith: 'last' | string;
  /** The card of Assist under the answer, or null. */
  card: AssistCard | null;
  /** The table: its column for the order, and the direction. */
  sort: { col: string | null; dir: 1 | -1 };
  /** The chart that you picked, or null: then the data picks it. */
  chart: ChartKind | null;
  /** The method and the address that you typed in the page; the file keeps its own until you save. */
  line: LineDraft | null;
}

const START: ReqUi = {
  pop: null,
  popAt: null,
  view: null,
  front: false,
  dir: 1,
  lens: null,
  tries: false,
  tryPick: null,
  copy: false,
  copyLang: 'curl',
  diffWith: 'last',
  card: null,
  sort: { col: null, dir: 1 },
  chart: null,
  line: null,
};

interface RoomUi {
  /** The state of each request page, by "repoId:path". */
  pages: Record<string, ReqUi>;
  /** Assist is on (a switch of the room; it stays for the session). */
  assist: boolean;
  /** The studio of scripts: the request and the side in front, or null. */
  studio: {
    repoId: string;
    path: string;
    side: 'pre' | 'post';
    /** The box that the studio grows out of (the Scripts chip), for its first motion. */
    from: { left: number; top: number; width: number; height: number } | null;
    n: number;
  } | null;
  /** Changes to write is open. */
  tray: boolean;
  /** The collections rail shows as a sheet: a narrow window folds the rail (ROOM_FOLD). */
  rail: boolean;
}

/** Below this width of the window, the collections rail of the room folds, and its button shows it as a sheet. */
export const ROOM_FOLD = 760;

export const useRoomUi = create<RoomUi>(() => ({
  pages: {},
  assist: false,
  studio: null,
  tray: false,
  rail: false,
}));

export const pageKey = (repoId: string, path: string) => `${repoId}:${path}`;

export function pageOf(repoId: string, path: string, s: RoomUi = useRoomUi.getState()): ReqUi {
  return s.pages[pageKey(repoId, path)] ?? START;
}

/** The state of a request page in a component. */
export function usePage(repoId: string, path: string): ReqUi {
  return useRoomUi((s) => s.pages[pageKey(repoId, path)] ?? START);
}

export function patchPage(repoId: string, path: string, patch: Partial<ReqUi>): void {
  const key = pageKey(repoId, path);
  useRoomUi.setState((s) => ({
    pages: { ...s.pages, [key]: { ...(s.pages[key] ?? START), ...patch } },
  }));
}

/** Show another view: the new one slides in from the side of its place in the bar. */
export function showView(repoId: string, path: string, view: ViewId): void {
  const now = pageOf(repoId, path);
  if (now.view === view) return;
  const at = (v: ViewId | null) => VIEWS.findIndex((x) => x.id === v);
  patchPage(repoId, path, { view, dir: at(view) >= at(now.view) ? 1 : -1, lens: null, pop: null });
}

/** The boxes that cards float in: the large view in front, else the page of the room. */
export const FLOAT_BOX = '.pr-frontb, .pr-main';

/**
 * The box of an anchor for a card that floats: in the coordinates of its
 * scroll box (FLOAT_BOX), so the card moves with the page. `edge` "right"
 * gives the right side of the anchor as `left` (a card that ends there).
 */
export function anchorOf(
  el: Element,
  edge: 'left' | 'right' = 'left',
): { left: number; top: number; bottom: number } | null {
  const main = el.closest(FLOAT_BOX);
  if (!main) return null;
  const h = main.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  return {
    left: (edge === 'right' ? r.right : r.left) - h.left + main.scrollLeft,
    top: r.top - h.top + main.scrollTop,
    bottom: r.bottom - h.top + main.scrollTop,
  };
}

/** Open or close the card of a part. Only one card is open at a time. */
export function togglePart(
  repoId: string,
  path: string,
  part: PartId,
  at: { left: number; top: number; bottom: number } | null,
): void {
  const now = pageOf(repoId, path);
  patchPage(repoId, path, {
    pop: now.pop === part ? null : part,
    popAt: at,
    lens: null,
    tries: false,
    copy: false,
  });
}

/** Close each card of the page: the part, the lens, the tries, Copy as code. */
export function closeCards(repoId: string, path: string): boolean {
  const now = pageOf(repoId, path);
  if (!now.pop && !now.lens && !now.tries && !now.copy) return false;
  patchPage(repoId, path, { pop: null, lens: null, tries: false, copy: false });
  return true;
}

let studioN = 0;

/** Open the studio of the scripts of a request, from a box (the chip) or from nowhere. */
export function openStudio(
  repoId: string,
  path: string,
  side: 'pre' | 'post' = 'pre',
  from: { left: number; top: number; width: number; height: number } | null = null,
): void {
  useRoomUi.setState({ studio: { repoId, path, side, from, n: ++studioN } });
}

export function closeStudio(): void {
  useRoomUi.setState({ studio: null });
}

export function setAssist(on: boolean): void {
  useRoomUi.setState({ assist: on });
}
