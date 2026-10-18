/**
 * The switcher of the IDEs (⌃⌘M). Hold Control and Command and press M: the
 * switcher shows and the target moves to the next IDE (Shift and M go
 * back); let go of Control or Command and Moss changes to the target.
 * Control, Command and a number (1 to 4) go to an IDE at once. Escape
 * closes it, and nothing changes.
 *
 * - The pointer: pointing at an IDE moves the target, a click changes to
 *   it. Opened with the pointer (Moss Home, the palette), it waits for a
 *   click; the arrows and Tab move the target, and Return changes.
 * - The file in front comes with you when the target can show it; a
 *   notebook opens only in Zeal. The terminals, the kernels and the consents
 *   of the repo stay as they are. Over Moss Home, no file is in front.
 * - A screen reader hears a dialog, "Change the IDE", and the target.
 * - Its style is a setting of Moss (moss.ts switcherStyleOf): Bead pull (the
 *   first), Shuttle or Rail breath (switcher/). Each one works over every
 *   room, in every look, in Dark and Pastel. With "reduce motion" it fades.
 *
 * The switcher is for the IDEs only: another room of Moss is not in it.
 */
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { IDES, type IdeId } from './ides.ts';
import { type SwitcherStyleId, switcherStyleOf, useMoss } from './moss.ts';
import { BeadPull } from './switcher/BeadPull.tsx';
import { keyMove, pointerStart, releases, spokenText, stepIndex } from './switcher/model.ts';
import { type StyleProps, useCalm, useFinish, useLoads } from './switcher/parts.tsx';
import { RailBreath } from './switcher/RailBreath.tsx';
import { Shuttle } from './switcher/Shuttle.tsx';
import {
  cancelSwitch,
  changeTo,
  commitSwitch,
  ideIndex,
  LEAVE_MS,
  moveTo,
  noteKeys,
  noteTap,
  openAt,
  useSwitcher,
} from './switcher/state.ts';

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
      const s = useSwitcher.getState();
      if (s.open) noteKeys(e);
      const move = keyMove(e, s.open, IDES.length);
      if (!move) return;
      if ((move.do === 'step' || move.do === 'jump') && !mossInFront()) return;
      e.preventDefault();
      e.stopPropagation();
      if (move.do === 'step') {
        const index = stepIndex(
          s.open ? s.index : ideIndex(useMoss.getState().room),
          move.step,
          IDES.length,
        );
        if (s.open) {
          moveTo(index, move.step);
          // Opened with the pointer, M takes the switch to the keys: it changes when they go up.
          if (s.via !== 'keys') useSwitcher.setState({ via: 'keys' });
        } else openAt(index, move.step, 'keys');
        noteKeys(e);
        noteTap(move.step > 0 ? 'm' : 'mb');
      } else if (move.do === 'jump') {
        if (s.open) commitSwitch(move.index);
        else changeTo(IDES[move.index]?.id ?? '');
      } else if (move.do === 'move')
        moveTo((s.index + move.step + IDES.length) % IDES.length, move.step);
      else if (move.do === 'commit') commitSwitch();
      else cancelSwitch();
    };
    const up = (e: KeyboardEvent) => {
      const s = useSwitcher.getState();
      if (!s.open) return;
      noteKeys(e);
      // Let go of Control or Command: Moss changes to the target.
      if (s.via === 'keys' && releases(e)) commitSwitch();
    };
    const blur = () => cancelSwitch();
    window.addEventListener('keydown', down, true);
    window.addEventListener('keyup', up, true);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', down, true);
      window.removeEventListener('keyup', up, true);
      window.removeEventListener('blur', blur);
    };
  }, []);
}

/** Open the switcher with the pointer (Moss Home, the palette): it waits for a click. */
export function openSwitcher(): void {
  openAt(pointerStart(ideIndex(useMoss.getState().room)), 0, 'pointer');
}

const STYLES: Record<SwitcherStyleId, (p: StyleProps) => ReactNode> = {
  'bead-pull': BeadPull,
  shuttle: Shuttle,
  'rail-breath': RailBreath,
};

/** The switcher in its style, while it is open and while it goes away; and what a screen reader hears. */
export function SwitcherHud({ fits }: { fits: IdeId | null }) {
  const s = useSwitcher(
    useShallow((x) => ({
      open: x.open,
      index: x.index,
      via: x.via,
      from: x.from,
      ended: x.ended,
      show: x.show,
    })),
  );
  const chosen = useMoss((m) => switcherStyleOf(m));
  const finish = useFinish();
  const calm = useCalm();
  const live = useLoads(s.from);
  // The style, the finish and the tags of this show. While the switcher goes away, the room
  // changes under it: it keeps what it showed.
  const kept = useRef({ show: -1, style: chosen, mode: finish, loads: live });
  if (s.open) {
    const same = kept.current.show === s.show;
    kept.current = {
      show: s.show,
      style: same ? kept.current.style : chosen,
      mode: same ? kept.current.mode : finish,
      loads: live,
    };
  }
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (s.open) {
      setShown(true);
      return;
    }
    const t = window.setTimeout(() => setShown(false), LEAVE_MS);
    return () => window.clearTimeout(t);
  }, [s.open]);

  const { style, mode, loads } = kept.current;
  const target = IDES[s.index];
  const load = loads[s.index];
  const say = s.open && target && load ? spokenText(target, s.index, load.fate) : '';
  const Style = STYLES[style];
  return (
    <>
      <p className="tw-sw-say" aria-live="polite">
        {say}
      </p>
      {s.open || shown ? (
        <Style
          open={s.open}
          index={s.index}
          via={s.via}
          here={ideIndex(s.from)}
          ended={s.ended}
          show={s.show}
          loads={loads}
          mode={mode}
          calm={calm}
          fits={fits}
        />
      ) : null}
    </>
  );
}
