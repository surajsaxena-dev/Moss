/**
 * The switcher of the IDEs: the compass. Hold Control and Command, and press
 * M to move the needle to the next IDE (Shift and M go back); let go to
 * change to the IDE at the needle. Control, Command and a number (1 to 4) go
 * to an IDE at once. Escape closes the compass.
 *
 * The file in front comes with you. Each IDE keeps its theme and its look;
 * the terminals, the kernels and the consents of the repo stay as they are.
 * The compass itself is thread/Compass.tsx; it works in every look.
 */
import { useEffect, useState } from 'react';
import { create } from 'zustand';
import { IDES, type IdeId, isIde } from './ides.ts';
import { switchTo, useMoss } from './moss.ts';
import { Compass } from './thread/Compass.tsx';
import { stepIndex } from './thread/compassModel.ts';

interface SwitcherState {
  open: boolean;
  /** The index of the IDE at the needle. */
  index: number;
  /** The way of the last move: 1 with M, -1 with Shift and M, 0 with the pointer. */
  dir: -1 | 0 | 1;
  /** "keys": the IDE changes when the keys go up; "pointer": a click changes it. */
  via: 'keys' | 'pointer';
}

const useSwitcher = create<SwitcherState>(() => ({
  open: false,
  index: 0,
  dir: 0,
  via: 'keys',
}));

/**
 * True when Moss has the focus, so its keys belong to it. Moss runs in its
 * own frame: the page has the focus only while its window is in front.
 */
function mossInFront(): boolean {
  return document.hasFocus();
}

/** The keys of the switcher. They work in all IDEs and all looks of Moss. */
export function useSwitcherKeys(): void {
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (!e.ctrlKey || !e.metaKey || e.altKey || !mossInFront()) return;
      const room = useMoss.getState().room;
      const at = IDES.findIndex((d) => d.id === room);
      if (e.key.toLowerCase() === 'm' || e.code === 'KeyM') {
        e.preventDefault();
        e.stopPropagation();
        const s = useSwitcher.getState();
        const step = e.shiftKey ? -1 : 1;
        const index = stepIndex(s.open ? s.index : at, step, IDES.length);
        useSwitcher.setState({ open: true, index, dir: step, via: 'keys' });
        return;
      }
      const n = Number(e.key);
      if (Number.isInteger(n) && n >= 1 && n <= IDES.length) {
        e.preventDefault();
        e.stopPropagation();
        useSwitcher.setState({ open: false });
        switchTo((IDES[n - 1] as (typeof IDES)[number]).id);
      }
    };
    const up = (e: KeyboardEvent) => {
      const s = useSwitcher.getState();
      if (!s.open || s.via !== 'keys') return;
      // Let go of Control or Command: change to the IDE at the needle.
      if (e.key === 'Control' || e.key === 'Meta' || !(e.ctrlKey && e.metaKey)) {
        useSwitcher.setState({ open: false });
        const target = IDES[s.index]?.id;
        if (target && target !== useMoss.getState().room) switchTo(target);
      }
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && useSwitcher.getState().open) {
        e.preventDefault();
        e.stopPropagation();
        useSwitcher.setState({ open: false });
      }
    };
    const blur = () => useSwitcher.setState({ open: false });
    window.addEventListener('keydown', down, true);
    window.addEventListener('keydown', esc, true);
    window.addEventListener('keyup', up, true);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', down, true);
      window.removeEventListener('keydown', esc, true);
      window.removeEventListener('keyup', up, true);
      window.removeEventListener('blur', blur);
    };
  }, []);
}

/** Open the switcher with the mouse (from the Moss menu or Moss Home): a click on an IDE changes to it. */
export function openSwitcher(): void {
  const room = useMoss.getState().room;
  const at = IDES.findIndex((d) => d.id === room);
  useSwitcher.setState({ open: true, index: Math.max(0, at), dir: 0, via: 'pointer' });
}

/** Change to the IDE number `i`, and close the compass. */
function pick(i: number): void {
  useSwitcher.setState({ open: false });
  const id = IDES[i]?.id;
  if (id && isIde(id) && id !== useMoss.getState().room) switchTo(id);
}

/** The compass of the switcher, while it is open and while it fades out. */
export function SwitcherHud({ fits }: { fits: IdeId | null }) {
  const open = useSwitcher((s) => s.open);
  const index = useSwitcher((s) => s.index);
  const dir = useSwitcher((s) => s.dir);
  const via = useSwitcher((s) => s.via);
  const [shown, setShown] = useState(open);
  useEffect(() => {
    if (open) {
      setShown(true);
      return;
    }
    // It fades out, then leaves the page.
    const t = window.setTimeout(() => setShown(false), 240);
    return () => window.clearTimeout(t);
  }, [open]);
  if (!open && !shown) return null;
  return (
    <Compass
      open={open && shown}
      index={index}
      dir={dir}
      pointer={via === 'pointer'}
      fits={fits}
      onPoint={(i) => useSwitcher.setState({ index: i, dir: 0 })}
      onPick={pick}
      onClose={() => useSwitcher.setState({ open: false })}
    />
  );
}
