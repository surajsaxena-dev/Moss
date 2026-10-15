/**
 * The switcher of the IDEs. Hold Control and Command, and press M to move
 * between the IDEs; let go to change to the one in the middle. Control,
 * Command and a number (1 to 4) go to an IDE at once.
 *
 * The file in front comes with you. Each IDE keeps its theme and its look;
 * the terminals, the kernels and the consents of the repo stay as they are.
 */
import { useEffect, useState } from 'react';
import { create } from 'zustand';
import { Glyph } from '../ui/icons.tsx';
import { IDES, type IdeId, isIde } from './ides.ts';
import { switchTo, useMoss } from './moss.ts';

interface SwitcherState {
  open: boolean;
  /** The index of the IDE in the middle. */
  index: number;
}

const useSwitcher = create<SwitcherState>(() => ({ open: false, index: 0 }));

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
      const at = Math.max(
        0,
        IDES.findIndex((d) => d.id === room),
      );
      if (e.key.toLowerCase() === 'm' || e.code === 'KeyM') {
        e.preventDefault();
        e.stopPropagation();
        const s = useSwitcher.getState();
        const step = e.shiftKey ? -1 : 1;
        const from = s.open ? s.index : at;
        useSwitcher.setState({ open: true, index: (from + step + IDES.length) % IDES.length });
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
      if (!s.open) return;
      // Let go of Control or Command: change to the IDE in the middle.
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

/** Open the switcher with the mouse (from the Moss menu): a click on an IDE changes to it. */
export function openSwitcher(): void {
  const room = useMoss.getState().room;
  const at = Math.max(
    0,
    IDES.findIndex((d) => d.id === room),
  );
  useSwitcher.setState({ open: true, index: at });
}

/** The HUD of the switcher: a card for each IDE, the one in the middle marked. */
export function SwitcherHud({ fits }: { fits: IdeId | null }) {
  const open = useSwitcher((s) => s.open);
  const index = useSwitcher((s) => s.index);
  const room = useMoss((s) => s.room);
  const [shown, setShown] = useState(open);
  useEffect(() => {
    if (open) setShown(true);
  }, [open]);
  if (!open && !shown) return null;
  return (
    <div
      className={`rumi-switcher-back ${open ? 'is-open' : ''}`}
      onAnimationEnd={(e) => {
        if (!open && e.target === e.currentTarget) setShown(false);
      }}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) useSwitcher.setState({ open: false });
      }}
    >
      <div
        className="rumi-switcher"
        role="dialog"
        aria-label="Change the IDE"
        data-testid="moss-switcher"
      >
        <p className="rumi-switcher-hint">
          Hold <kbd className="rumi-moss-kbd">⌃⌘</kbd>, press <kbd className="rumi-moss-kbd">M</kbd>{' '}
          to move between the IDEs
        </p>
        <div className="rumi-switcher-cards">
          {IDES.map((d, i) => (
            <button
              key={d.id}
              type="button"
              className={`rumi-switcher-card ${i === index ? 'is-on' : ''}`}
              aria-current={room === d.id ? 'true' : undefined}
              onClick={() => {
                useSwitcher.setState({ open: false });
                if (isIde(d.id) && d.id !== room) switchTo(d.id);
              }}
              onPointerEnter={() => useSwitcher.setState({ index: i })}
              data-testid={`moss-switch-${d.id}`}
            >
              <span className="rumi-switcher-mark" data-ide={d.id} aria-hidden>
                {d.mark}
              </span>
              <span className="rumi-switcher-name">{d.name}</span>
              <span className="rumi-switcher-idea">
                {d.engine === 'notebook'
                  ? 'Notebooks'
                  : d.engine === 'science'
                    ? 'Data and science'
                    : d.flavor === 'java'
                      ? 'Java'
                      : 'Any language'}{' '}
                · the {d.inspired} way
              </span>
              {room === d.id ? (
                <span className="rumi-switcher-state">
                  <span className="rumi-switcher-dot" aria-hidden /> in front
                </span>
              ) : (
                <kbd className="rumi-moss-kbd">⌃⌘{i + 1}</kbd>
              )}
              {fits === d.id ? <span className="rumi-switcher-fit">Fits this repo</span> : null}
            </button>
          ))}
        </div>
        <ul className="rumi-switcher-notes" aria-label="What comes with you">
          <li>
            <Glyph name="files" size={13} /> The file in front comes with you
          </li>
          <li>
            <Glyph name="sun" size={13} /> Each IDE keeps its theme and look
          </li>
          <li>
            <Glyph name="terminal" size={13} /> Terminals and kernels stay
          </li>
          <li>
            <Glyph name="lock" size={13} /> One set of consents
          </li>
        </ul>
      </div>
    </div>
  );
}
