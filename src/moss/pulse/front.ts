/**
 * Where Pulse is in front: the quick sheet (⌃⌘R), the room on the rail, or a
 * request page in an IDE. "The request in front" is the request that ⌘↩
 * sends and whose set ⇧⌘↩ runs.
 */
import { create } from 'zustand';
import { isIde } from '../ides.ts';
import { useMoss } from '../moss.ts';
import { useNotebooks } from '../notebook/docs.ts';
import { useCode } from '../store.ts';
import { isRequestPath } from './format.ts';

interface PulseUi {
  /** The quick sheet is open. */
  sheet: boolean;
  /** The request of the sheet (a path), or null. */
  sheetPath: string | null;
  /** The set in front in the room (its folder), and the request open in it. */
  roomSet: string | null;
  roomOpen: string | null;
  /** The page of the room: a set, the page of one request, or where the values come from. */
  roomPage: 'sets' | 'request' | 'places';
  /** The cURL sheet of the room is open (a paste, a variant, a save). */
  curl: boolean;
  /** A cURL that you pasted elsewhere (the quick sheet): the cURL sheet reads it when it opens. */
  curlText: string | null;
  /** The last run of each request page: a send, or a run of its set (for the words of its button). */
  last: Record<string, 'send' | 'set'>;
  /** Zeal shows a request page, by repo: the tab id (a notebook in front gives null). */
  zeal: Record<string, string | null>;
}

export const usePulseUi = create<PulseUi>(() => ({
  sheet: false,
  sheetPath: null,
  roomSet: null,
  roomOpen: null,
  roomPage: 'sets',
  curl: false,
  curlText: null,
  last: {},
  zeal: {},
}));

export function openSheet(path?: string | null): void {
  usePulseUi.setState((s) => ({ sheet: true, sheetPath: path ?? s.sheetPath }));
}

export function closeSheet(): void {
  usePulseUi.setState({ sheet: false });
}

export function toggleSheet(): void {
  if (usePulseUi.getState().sheet) closeSheet();
  else openSheet();
}

/** The part of Moss in front for Pulse: the sheet, the room, or the request page of an IDE. */
export function surfaceNow(): 'sheet' | 'room' | 'page' {
  if (usePulseUi.getState().sheet) return 'sheet';
  return useMoss.getState().room === 'pulse' ? 'room' : 'page';
}

/** Remember the last run of a request page (a send or its set). */
export function noteRun(repoId: string, path: string, kind: 'send' | 'set'): void {
  usePulseUi.setState((s) => ({ last: { ...s.last, [`${repoId}:${path}`]: kind } }));
}

/** The request in front: of the sheet, of the room, or the request page of the IDE in front. */
export function frontRequest(): { repoId: string; path: string } | null {
  const code = useCode.getState();
  const repoId = code.repoId;
  if (!repoId) return null;
  const ui = usePulseUi.getState();
  if (ui.sheet) return ui.sheetPath ? { repoId, path: ui.sheetPath } : null;
  const room = useMoss.getState().room;
  if (room === 'pulse') return ui.roomOpen ? { repoId, path: ui.roomOpen } : null;
  if (!isIde(room)) return null;
  if (room === 'zeal') {
    const tab = zealTab(repoId, ui.zeal, code);
    return tab ? { repoId, path: tab.path } : null;
  }
  const tab = code.tabs.find((t) => t.id === code.groupActive[code.focus]);
  return tab && tab.repoId === repoId && isRequestPath(tab.path)
    ? { repoId, path: tab.path }
    : null;
}

/**
 * Zeal shows notebooks; a request that comes to the front shows as its
 * request page, until a notebook comes to the front again.
 */
let watching = false;
export function watchZeal(): void {
  if (watching) return;
  watching = true;
  useCode.subscribe((s, b) => {
    // The IDE comes to the front before its room does: the IDE of the code store tells.
    if (s.active === b.active || s.ide !== 'zeal') return;
    const tab = s.tabs.find((t) => t.id === s.active);
    if (!tab) return;
    usePulseUi.setState((u) => ({
      zeal: { ...u.zeal, [tab.repoId]: isRequestPath(tab.path) ? tab.id : null },
    }));
  });
  useNotebooks.subscribe((s, b) => {
    for (const [repoId, key] of Object.entries(s.active)) {
      if (key !== b.active[repoId] && usePulseUi.getState().zeal[repoId])
        usePulseUi.setState((u) => ({ zeal: { ...u.zeal, [repoId]: null } }));
    }
  });
}

type CodeState = ReturnType<typeof useCode.getState>;

/** The request tab of Zeal: the one that came to the front last, or the tab in front before any. */
function zealTab(repoId: string, zeal: PulseUi['zeal'], s: CodeState) {
  const id = repoId in zeal ? zeal[repoId] : s.active;
  const tab = id ? s.tabs.find((t) => t.id === id && t.ides.includes('zeal')) : undefined;
  return tab && tab.repoId === repoId && isRequestPath(tab.path) ? tab : null;
}

/** The request tab that Zeal shows in front, or null. */
export function useZealRequest(repoId: string) {
  const zeal = usePulseUi((s) => s.zeal);
  return useCode((s) => zealTab(repoId, zeal, s));
}
