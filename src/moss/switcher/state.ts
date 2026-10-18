/**
 * The state of the switcher (⌃⌘M): open or not, the target, how it opened
 * and how it ended, and the keys that are down. The keys and the pointer
 * change it (Switcher.tsx); each style shows it (BeadPull.tsx, Shuttle.tsx,
 * RailBreath.tsx), and the rail of the rooms reads it (railBreath.ts).
 */
import { create } from 'zustand';
import { IDES, isIde } from '../ides.ts';
import { openRoom, type Room, switchTo, useMoss } from '../moss.ts';
import { BREATH, breathFor } from './model.ts';

export interface SwitcherState {
  open: boolean;
  /** The index of the target in IDES. */
  index: number;
  /** The way of the last move: 1 with M, -1 with ⇧M, 0 with the pointer. */
  dir: -1 | 0 | 1;
  /** "keys": Moss changes when ⌃ or ⌘ goes up; "pointer": a click or Return changes it. */
  via: 'keys' | 'pointer';
  /** The room in front when the switcher opened. */
  from: Room;
  /** How it ended: Moss changed to the target ("commit"), or not ("cancel"). */
  ended: 'commit' | 'cancel' | null;
  /** Each show of the switcher has its own number: a style starts again on a new number. */
  show: number;
  /** The keys that are down, for the keycaps of the hint. */
  held: { ctrl: boolean; cmd: boolean; shift: boolean };
  /** The last M (or ⇧M) and its count, for its keycap. */
  tap: { key: 'm' | 'mb'; n: number } | null;
  /** Rail breath: the IDE where the pill of the rail is (it follows the target), or -1. */
  pill: number;
  /** Rail breath: the rail that breathes: the rail of the room ("real"), or the own rail of the switcher. */
  rail: 'real' | 'own';
  /** Rail breath: true for a moment after a change, while the rail breathes out. */
  exhale: boolean;
  /** Rail breath: how much the rail of the room grows (less in a narrow top bar). */
  breath: number;
}

export const useSwitcher = create<SwitcherState>(() => ({
  open: false,
  index: 0,
  dir: 0,
  via: 'keys',
  from: 'home',
  ended: null,
  show: 0,
  held: { ctrl: false, cmd: false, shift: false },
  tap: null,
  pill: -1,
  rail: 'real',
  exhale: false,
  breath: BREATH,
}));

/** The time that a style takes to go away after the switcher closes, in ms. */
export const LEAVE_MS = 520;

let exhaleTimer: ReturnType<typeof setTimeout> | undefined;

/** The index of an IDE in IDES, or -1 for a room that is not an IDE. */
export function ideIndex(room: string): number {
  return IDES.findIndex((d) => d.id === room);
}

/**
 * Go to an IDE. From an IDE, the file in front comes with you when the IDE
 * can show it (moss.ts switchTo). From another room (Moss Home), no file is
 * in front: the IDE opens with its own files.
 */
export function changeTo(id: string): void {
  const room = useMoss.getState().room;
  if (!isIde(id) || id === room) return;
  if (isIde(room)) switchTo(id);
  else openRoom(id);
}

/**
 * The rail of the rooms in the top bar of the room in front, when it shows:
 * a look with no rail has none, and a layer (Gauge) can cover it.
 */
export function visibleRail(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const el = document.querySelector<HTMLElement>('[data-testid="tw-rail"]');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (r.width === 0 || r.height === 0) return null;
  const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return top && el.contains(top) ? el : null;
}

/** How much a rail can grow without covering the parts of its top bar next to it. */
function roomToBreathe(rail: HTMLElement): number {
  const r = rail.getBoundingClientRect();
  const center = r.left + r.width / 2;
  let left = Number.NEGATIVE_INFINITY;
  let right = Number.POSITIVE_INFINITY;
  for (const el of Array.from(rail.parentElement?.children ?? [])) {
    const b = el.getBoundingClientRect();
    if (el === rail || b.width === 0) continue;
    if (b.right <= center) left = Math.max(left, b.right);
    else if (b.left >= center) right = Math.min(right, b.left);
  }
  return breathFor(rail.offsetWidth, center, left, right);
}

/** Open the switcher on the target `index`. */
export function openAt(index: number, dir: -1 | 0 | 1, via: 'keys' | 'pointer'): void {
  clearTimeout(exhaleTimer);
  const from = useMoss.getState().room;
  const here = ideIndex(from);
  const rail = visibleRail();
  useSwitcher.setState((s) => ({
    open: true,
    index,
    dir,
    via,
    from,
    ended: null,
    show: s.show + 1,
    tap: null,
    pill: here >= 0 ? here : index,
    rail: rail ? 'real' : 'own',
    exhale: false,
    breath: rail ? roomToBreathe(rail) : BREATH,
  }));
}

/** Move the target (the switcher stays open). */
export function moveTo(index: number, dir: -1 | 0 | 1): void {
  const s = useSwitcher.getState();
  if (!s.open || index === s.index || index < 0 || index >= IDES.length) return;
  useSwitcher.setState({ index, dir });
}

/** Close the switcher; Moss changes to the target (or, with `index`, to that IDE). */
export function commitSwitch(index?: number): void {
  const s = useSwitcher.getState();
  if (!s.open) return;
  const at = index ?? s.index;
  useSwitcher.setState({ open: false, ended: 'commit', index: at, exhale: true });
  clearTimeout(exhaleTimer);
  exhaleTimer = setTimeout(() => useSwitcher.setState({ exhale: false }), LEAVE_MS);
  const id = IDES[at]?.id;
  if (id) changeTo(id);
}

/** Close the switcher; nothing changes. */
export function cancelSwitch(): void {
  if (!useSwitcher.getState().open) return;
  useSwitcher.setState({ open: false, ended: 'cancel' });
}

/** The modifier keys that are down, for the keycaps (only while the switcher shows). */
export function noteKeys(e: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): void {
  const h = useSwitcher.getState().held;
  if (h.ctrl === e.ctrlKey && h.cmd === e.metaKey && h.shift === e.shiftKey) return;
  useSwitcher.setState({ held: { ctrl: e.ctrlKey, cmd: e.metaKey, shift: e.shiftKey } });
}

/** An M or ⇧M of the switcher, for the flash of its keycap. */
export function noteTap(key: 'm' | 'mb'): void {
  useSwitcher.setState((s) => ({ tap: { key, n: (s.tap?.n ?? 0) + 1 } }));
}

// ---- The pointer -------------------------------------------------------------------------------------

/** Where the pointer was when it last moved the target. */
let lastPoint: { x: number; y: number } | null = null;

/**
 * The pointer moves on an IDE: the target moves to it. Only a pointer that
 * moves picks: an IDE that slides under a still pointer does not. `busy`
 * (a thread that slides) picks nothing.
 */
export function pointAt(i: number, e: { clientX: number; clientY: number }, busy = false): void {
  if (lastPoint && lastPoint.x === e.clientX && lastPoint.y === e.clientY) return;
  if (busy) return;
  lastPoint = { x: e.clientX, y: e.clientY };
  moveTo(i, 0);
}
