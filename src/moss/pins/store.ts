/**
 * The pins of the side view, and the one way to show or hide a view of it.
 *
 * The pins stay in the storage of this browser (`rumi.moss.pins`): one list for every IDE, look and
 * repo. A private window or a full storage does not stop Moss: the pins then stay for this page.
 */
import { create } from 'zustand';
import { useWorld } from '../../kernel/world.ts';
import { homeOf } from '../extensions/host.ts';
import { ideDef } from '../ides.ts';
import { fitsAlone, foldedByWindow, opened, setSheet, useWindowFit } from '../layout/fit.ts';
import { lookOf, useMoss } from '../moss.ts';
import { type SoulSide, useCode } from '../store.ts';
import {
  decodePins,
  FIRST_PINS,
  firstSize,
  isExtPin,
  moved,
  type Pin,
  type PinId,
  type Row,
  rowsOf,
} from './model.ts';

const KEY = 'rumi.moss.pins';

function load(): readonly Pin[] {
  try {
    return decodePins(localStorage.getItem(KEY)) ?? FIRST_PINS;
  } catch {
    return FIRST_PINS;
  }
}

interface PinsStore {
  pins: readonly Pin[];
  /** The height of the guest, when you changed it on this page. */
  guest: { id: PinId; size: number } | null;
  /** True while the IDE in front brings a view of its own (the contents of a notebook). */
  own: boolean;
  /** The view that you opened last. Only its icon puts it away: another icon brings you back to it. */
  last: PinId | null;
}

export const usePins = create<PinsStore>(() => ({
  pins: load(),
  guest: null,
  own: false,
  last: null,
}));

function save(pins: readonly Pin[]): void {
  usePins.setState({ pins });
  try {
    localStorage.setItem(KEY, JSON.stringify(pins));
  } catch {
    // No storage: the pins stay for this page.
  }
}

/** True when the IDE in front can show the view. */
export function fitsHere(id: PinId, ide = useCode.getState().ide): boolean {
  const def = ideDef(ide);
  if (id === 'own') return usePins.getState().own;
  // Threadwork shows Blueprint as its panel on the right.
  if (id === 'blueprint')
    return def.engine === 'workbench' && lookOf(def.id, useMoss.getState()) !== 'threadwork';
  if (id === 'debug') return def.engine !== 'notebook';
  // A view of an extension shows while its extension runs in the project. Its pin waits for it.
  if (isExtPin(id)) {
    const repoId = useCode.getState().repoId ?? useWorld.getState().islands[0]?.repoId ?? '';
    return homeOf(repoId).views.some((v) => `ext:${v.id}` === id);
  }
  return true;
}

/** The rows of the stack now. */
export function rowsNow(): Row[] {
  const { pins, guest } = usePins.getState();
  const side = useCode.getState().side;
  return rowsOf(pins, side, (id) => fitsHere(id), guest?.id === side ? guest.size : undefined);
}

/** True when the side view shows `id` with its contents: an open pin, or the guest. */
export function sideShows(
  id: PinId,
  s: { sidebar: boolean; side: SoulSide; pins: readonly Pin[] },
): boolean {
  if (!s.sidebar) return false;
  const pin = s.pins.find((p) => p.id === id);
  return pin ? pin.open : s.side === id;
}

/** Fold or open a row. */
export function setRowOpen(id: PinId, open: boolean): void {
  if (open) usePins.setState({ last: id });
  save(usePins.getState().pins.map((p) => (p.id === id ? { ...p, open } : p)));
}

/** True when the window has no room for the side view beside the editor: it is a sheet there. */
const asSheet = () => !fitsAlone(useWindowFit.getState().width, 'side');

/** Show a view of the side: its pin opens, or it joins as the guest. */
export function showSide(id: PinId): void {
  if (asSheet()) setSheet('side');
  else opened('side');
  // A view that shows elsewhere in this look (Blueprint in Threadwork) only says what you asked for.
  const pin = fitsHere(id) ? usePins.getState().pins.find((p) => p.id === id) : undefined;
  useCode.setState(pin || id === 'own' ? { sidebar: true } : { sidebar: true, side: id });
  usePins.setState({ last: id });
  if (pin && !pin.open) setRowOpen(id, true);
}

/** The guest leaves. With no pin to stay, the side view closes. */
export function dropGuest(): void {
  const pin = rowsNow().find((r) => r.pinned && r.id !== 'own');
  useCode.setState(pin ? { side: pin.id as SoulSide } : { sidebar: false });
}

/**
 * A click on a view (its icon in the bottom bar, or its key): show it, or put it away when it is the
 * view that you opened last. So Git and then Files keeps both: a pinned view never goes away when you
 * go back to it. With one open row, that row closes the side view, so it comes back with it.
 */
export function toggleSide(id: PinId): void {
  const s = useCode.getState();
  const { pins } = usePins.getState();
  const shows = sideShows(id, { sidebar: s.sidebar, side: s.side, pins });
  const sheet = asSheet();
  if (!shows || (sheet ? useWindowFit.getState().sheet !== 'side' : foldedByWindow('side')))
    showSide(id);
  else if (sheet) setSheet(null);
  else if (!rowsNow().some((r) => r.open && r.id !== id)) useCode.setState({ sidebar: false });
  else if (usePins.getState().last !== id) usePins.setState({ last: id });
  else if (pins.some((p) => p.id === id)) setRowOpen(id, false);
  else dropGuest();
}

/** Pin a view, or take its pin off. An open view stays as the guest until you open another one. */
export function togglePin(id: SoulSide): void {
  const { pins, guest } = usePins.getState();
  const pin = pins.find((p) => p.id === id);
  if (!pin) {
    const size = guest?.id === id ? guest.size : firstSize(id);
    save([...pins, { id, open: true, size }]);
    return;
  }
  const rest = pins.filter((p) => p.id !== id);
  const other = rest.find((p) => p.id !== 'own')?.id as SoulSide | undefined;
  save(rest);
  if (pin.open) useCode.setState({ side: id });
  else if (useCode.getState().side === id && other) useCode.setState({ side: other });
}

export function moveRow(id: PinId, to: number): void {
  save(moved(usePins.getState().pins, id, to, (p) => fitsHere(p)));
}

/** Keep the heights of the rows, after a drag of a border. */
export function setHeights(rows: readonly Row[], heights: readonly number[]): void {
  const of = new Map(rows.map((r, i) => [r.id, r.open ? (heights[i] ?? r.size) : r.size]));
  const guest = rows.find((r) => !r.pinned);
  if (guest) usePins.setState({ guest: { id: guest.id, size: of.get(guest.id) ?? guest.size } });
  save(usePins.getState().pins.map((p) => ({ ...p, size: of.get(p.id) ?? p.size })));
}

/** The first heights again (a double-click on a border). */
export function evenHeights(): void {
  usePins.setState({ guest: null });
  save(usePins.getState().pins.map((p) => ({ ...p, size: firstSize(p.id) })));
}

/** True while the files show in the side view. */
export function useFilesShow(): boolean {
  const pins = usePins((s) => s.pins);
  return useCode((s) => sideShows('files', { sidebar: s.sidebar, side: s.side, pins }));
}
