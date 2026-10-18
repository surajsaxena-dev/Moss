/**
 * The parts that the three styles of the switcher share: what the tag says
 * (the file in front and the small counts), the hint of the keys with its
 * keycaps, the finish of the room in front, "reduce motion", the focus for
 * the pointer and the swing of a tag.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useWorld } from '../../kernel/world.ts';
import { useTerms } from '../../terminal/store.ts';
import { IDES, ideDef, isIde } from '../ides.ts';
import { useJupyter } from '../jupyter.ts';
import { type Room, themeOf, useMoss } from '../moss.ts';
import { useCode } from '../store.ts';
import { type ThreadMode, themeDef } from '../themes.ts';
import { Icon } from '../thread/art.tsx';
import { type Counts, countChips, type Fate, fateOf } from './model.ts';
import { useSwitcher } from './state.ts';

/** What the tag of an IDE shows: the words about the file in front, and the counts. */
export interface Load {
  fate: Fate;
  counts: Counts;
}

/** What each style of the switcher gets from Switcher.tsx. */
export interface StyleProps {
  /** True while it is open; false while it goes away. */
  open: boolean;
  /** The index of the target in IDES. */
  index: number;
  via: 'keys' | 'pointer';
  /** The index of the room in front in IDES, or -1 (Moss Home). */
  here: number;
  ended: 'commit' | 'cancel' | null;
  /** The number of the show: a style starts again on a new one. */
  show: number;
  /** The tag of each IDE. */
  loads: Load[];
  mode: ThreadMode;
  /** "Reduce motion": fades only. */
  calm: boolean;
  /** The IDE that fits the repo best, for the names that a screen reader says. */
  fits: string | null;
}

/** The tag of each IDE (in the order of IDES), for a switch from the room `from`. Real counts only. */
export function useLoads(from: Room): Load[] {
  const picked = useCode((s) => s.repoId);
  const first = useWorld((s) => s.islands[0]?.repoId ?? null);
  const repoId = picked ?? first;
  const front = useCode(
    useShallow((s) => {
      const t = s.tabs.find((x) => x.id === s.active);
      return t ? { path: t.path, binary: t.binary, error: t.error } : null;
    }),
  );
  const files = useCode(
    useShallow((s) =>
      IDES.map((d) => s.tabs.filter((t) => t.repoId === repoId && t.ides.includes(d.id)).length),
    ),
  );
  const terms = useTerms(
    (s) =>
      Object.values(s.terms).filter(
        (t) => t.repoId === repoId && t.state === 'running' && t.kind !== 'task',
      ).length,
  );
  const kernels = useJupyter(
    (s) =>
      Object.values(s.sessions).filter((x) => x.repoId === repoId && x.state !== 'dead').length,
  );
  return useMemo(() => {
    const here = isIde(from) ? ideDef(from) : null;
    return IDES.map((d, i) => ({
      fate: fateOf({ here, target: d, front }),
      counts: { files: files[i] ?? 0, terms, kernels },
    }));
  }, [from, front, files, terms, kernels]);
}

/** The finish of the room in front: Dark or Pastel (a light named theme counts as Pastel). */
export function useFinish(): ThreadMode {
  return useMoss((s) => {
    const theme = isIde(s.room) ? themeOf(s.room, s) : null;
    const dark = theme ? themeDef(theme).dark : s.desktop === 'dark';
    return dark ? 'dark' : 'pastel';
  });
}

function reducedMotion(): boolean {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

/** True with "reduce motion": the switcher only fades. */
export function useCalm(): boolean {
  const [calm, setCalm] = useState(reducedMotion);
  useEffect(() => {
    let m: MediaQueryList;
    try {
      m = window.matchMedia('(prefers-reduced-motion: reduce)');
    } catch {
      return;
    }
    const on = () => setCalm(m.matches);
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, []);
  return calm;
}

/**
 * Opened with the pointer, the focus goes to the target (a screen reader
 * says it), and comes back when the switcher closes. It waits a moment: the
 * palette gives the focus back to the editor when it closes.
 */
export function usePointerFocus(
  open: boolean,
  via: 'keys' | 'pointer',
  index: number,
  target: (i: number) => HTMLElement | null | undefined,
): void {
  const before = useRef<HTMLElement | null>(null);
  const find = useRef(target);
  find.current = target;
  useEffect(() => {
    if (!open || via !== 'pointer') return;
    const t = window.setTimeout(() => {
      const el = find.current(index);
      if (!el) return;
      if (!before.current) before.current = document.activeElement as HTMLElement | null;
      el.focus({ preventScroll: true });
    }, 60);
    return () => window.clearTimeout(t);
  }, [open, via, index]);
  useEffect(() => {
    if (open || !before.current) return;
    const el = before.current;
    before.current = null;
    // After a change of IDE, the editor before is gone: Moss itself takes the focus, so its keys work.
    if (el.isConnected) el.focus({ preventScroll: true });
    else
      document
        .querySelector<HTMLElement>('[data-testid="moss-app"]')
        ?.focus({ preventScroll: true });
  }, [open]);
}

const EASE = 'cubic-bezier(0.2, 0.8, 0.2, 1)';

/** The turns of a swing: [degrees, the moment from 0 to 1], smaller each time. */
export const BEAD_SWING: ReadonlyArray<readonly [number, number]> = [
  [5, 0.18],
  [-2.5, 0.46],
  [1, 0.72],
];
export const RAIL_SWING: ReadonlyArray<readonly [number, number]> = [
  [7, 0.2],
  [-3, 0.48],
  [1.2, 0.74],
];

/**
 * A tag swings when its thread moves: a few turns that get smaller. `side`
 * is the way of the first turn. The callers skip it with "reduce motion".
 */
export function swing(
  el: HTMLElement | null,
  side: 1 | -1,
  ms: number,
  turns: ReadonlyArray<readonly [number, number]>,
): void {
  if (!el?.animate) return;
  for (const a of el.getAnimations()) a.cancel();
  el.animate(
    [
      { transform: 'none', offset: 0, easing: EASE },
      ...turns.map(([deg, offset]) => ({
        transform: `rotate(${side * deg}deg)`,
        offset,
        easing: EASE,
      })),
      { transform: 'none', offset: 1 },
    ],
    { duration: ms },
  );
}

/** The knot tightens on the bead that comes in. */
export function tighten(el: HTMLElement | null): void {
  if (!el?.animate) return;
  el.animate(
    [
      { transform: 'none', offset: 0, easing: EASE },
      { transform: 'scale(0.94)', offset: 0.4, easing: EASE },
      { transform: 'none', offset: 1 },
    ],
    { duration: 320 },
  );
}

/** Put an element in a new place at once, with no motion (its transitions wait for the next change). */
export function jump(el: HTMLElement | null | undefined, apply: (el: HTMLElement) => void): void {
  if (!el) return;
  el.style.transition = 'none';
  apply(el);
  void el.offsetWidth;
  el.style.transition = '';
}

/** Timers that end with the component. */
export function useTimers(): {
  later(ms: number, fn: () => void): number;
  clear(id: number): void;
} {
  const ids = useRef(new Set<number>());
  useEffect(() => {
    const all = ids.current;
    return () => {
      for (const id of all) window.clearTimeout(id);
      all.clear();
    };
  }, []);
  return useMemo(
    () => ({
      later(ms: number, fn: () => void): number {
        const id = window.setTimeout(() => {
          ids.current.delete(id);
          fn();
        }, ms);
        ids.current.add(id);
        return id;
      },
      clear(id: number): void {
        window.clearTimeout(id);
        ids.current.delete(id);
      },
    }),
    [],
  );
}

/** The caption of the tag, the name of the file in front (or "No file open"), and the counts. */
export function TagLines({ load, targetName }: { load: Load; targetName: string }) {
  return (
    <>
      <span className="tw-sw-cap">{load.fate.cap}</span>
      <FileName fate={load.fate} />
      <CountRow counts={load.counts} targetName={targetName} />
    </>
  );
}

/** The name of the file in front: hatched when it stays, quiet when no file is open. */
export function FileName({ fate }: { fate: Fate }) {
  if (!fate.file) return <span className="tw-sw-file is-none">No file open</span>;
  return (
    <span className={`tw-sw-file ${fate.stays ? 'is-stays' : ''}`}>
      <span>{fate.file}</span>
    </span>
  );
}

/** The small counts: the files open in the target, the terminals and the kernels (they stay). */
export function CountRow({ counts, targetName }: { counts: Counts; targetName: string }) {
  const chips = countChips(counts, targetName);
  if (chips.length === 0) return null;
  return (
    <span className="tw-sw-counts">
      {chips.map((c) => (
        <span key={c.id} title={c.title}>
          <Icon name={c.id} size={11} />
          {c.n}
        </span>
      ))}
    </span>
  );
}

/**
 * The hint of the keys. With the keys: ⌃ ⌘ hold · M next · ⇧ M back · esc,
 * and the keycaps go down while you hold them. With the pointer: the arrows
 * move, Return changes.
 */
export function KeysHint({ via }: { via: 'keys' | 'pointer' }) {
  const held = useSwitcher(useShallow((s) => s.held));
  const tap = useSwitcher((s) => s.tap);
  const [flash, setFlash] = useState<'m' | 'mb' | null>(null);
  useEffect(() => {
    if (!tap) return;
    setFlash(tap.key);
    const t = window.setTimeout(() => setFlash(null), 160);
    return () => window.clearTimeout(t);
  }, [tap]);
  const cap = (on: boolean) => `tw-sw-kbd ${on ? 'is-down' : ''}`;
  if (via === 'pointer')
    return (
      <span className="tw-sw-keys">
        <kbd className={cap(false)}>←</kbd>
        <kbd className={cap(false)}>→</kbd>
        move
        <span className="tw-sw-sep">·</span>
        <kbd className={cap(false)}>↩</kbd>
        change
        <span className="tw-sw-sep">·</span>
        <kbd className={cap(false)}>esc</kbd>
      </span>
    );
  return (
    <span className="tw-sw-keys">
      <kbd className={cap(held.ctrl)}>⌃</kbd>
      <kbd className={cap(held.cmd)}>⌘</kbd>
      hold
      <span className="tw-sw-sep">·</span>
      <kbd className={cap(flash === 'm')}>M</kbd>
      next
      <span className="tw-sw-sep">·</span>
      <kbd className={cap(held.shift)}>⇧</kbd>
      <kbd className={cap(flash === 'mb')}>M</kbd>
      back
      <span className="tw-sw-sep">·</span>
      <kbd className={cap(false)}>esc</kbd>
    </span>
  );
}
