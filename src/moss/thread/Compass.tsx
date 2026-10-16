/**
 * The compass (⌃⌘M): the change of the IDE, over the window.
 *
 * - A disc with ticks, and the IDEs as points around it: Soul at the top,
 *   then clockwise Atman, Zeal and Gusto. A small dot marks the room in front.
 * - The target takes the fill of its hue and a soft ring. The needle turns to
 *   it (420 ms, a spring); with "reduce motion" it does not turn, it fades.
 * - The core says what comes with you: the file in front, and small counts
 *   from the stores: the files open in the target, the terminals and the
 *   kernels of the repo (they stay as they are). A count of zero does not show.
 * - Hold ⌃⌘ and press M (⇧M goes back), let go to change; ⌃⌘1 to 4 change at
 *   once; Escape closes (Switcher.tsx). A click on a point changes; the
 *   pointer on a point moves the target.
 */
import { type CSSProperties, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useWorld } from '../../kernel/world.ts';
import { useTerms } from '../../terminal/store.ts';
import { IDES, type IdeId, ideDef, isIde } from '../ides.ts';
import { useJupyter } from '../jupyter.ts';
import { useMoss } from '../moss.ts';
import { useCode } from '../store.ts';
import { Icon, Mark } from './art.tsx';
import { angleOf, comesWith, pointOn, turnTo } from './compassModel.ts';
import { hueVars } from './parts.tsx';

/** The size of the compass, the radius of the points and of the ticks. */
const SIZE = 520;
const C = SIZE / 2;
const POINT_R = 168;
const DIAL = 380;

/** 48 ticks on the rim of the dial; a long one at each quarter. */
const TICKS = Array.from({ length: 48 }, (_, i) => {
  const deg = (i / 48) * 360;
  const long = i % 12 === 0;
  const a = pointOn(deg, 182, DIAL / 2, DIAL / 2);
  const b = pointOn(deg, long ? 168 : 176, DIAL / 2, DIAL / 2);
  return { key: i, a, b, long };
});

function reducedMotion(): boolean {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

/**
 * The angle of the needle. When the compass opens, the needle starts at the
 * room in front and turns to the target in the next frame; after that it
 * turns with each move of the target, in the way of the move.
 */
function useNeedle(
  open: boolean,
  index: number,
  dir: -1 | 0 | 1,
  here: number,
  calm: boolean,
): number {
  const [angle, setAngle] = useState(() => angleOf(here >= 0 ? here : index, IDES.length));
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    const n = IDES.length;
    const target = angleOf(index, n);
    if (!open) {
      wasOpen.current = false;
      return;
    }
    if (!wasOpen.current) {
      wasOpen.current = true;
      // With "reduce motion" the needle does not turn: it shows at the target.
      const start = here >= 0 && !calm ? angleOf(here, n) : target;
      setAngle(start);
      let second = 0;
      const first = requestAnimationFrame(() => {
        second = requestAnimationFrame(() => setAngle(turnTo(start, target, dir || 1)));
      });
      return () => {
        cancelAnimationFrame(first);
        cancelAnimationFrame(second);
      };
    }
    setAngle((a) => turnTo(a, target, dir));
  }, [open, index, dir, here, calm]);
  return angle;
}

export function Compass({
  open,
  index,
  dir,
  pointer,
  fits,
  onPoint,
  onPick,
  onClose,
}: {
  open: boolean;
  /** The index of the target in IDES. */
  index: number;
  /** The way of the last move of the target. */
  dir: -1 | 0 | 1;
  /** True when the compass opened with the pointer (the menu): the focus goes into it. */
  pointer: boolean;
  fits: IdeId | null;
  onPoint: (index: number) => void;
  onPick: (index: number) => void;
  onClose: () => void;
}) {
  const room = useMoss((s) => s.room);
  const mode = useMoss((s) => s.desktop);
  const picked = useCode((s) => s.repoId);
  const first = useWorld((s) => s.islands[0]?.repoId ?? null);
  const repoId = picked ?? first;
  const here = IDES.findIndex((d) => d.id === room);
  const target = IDES[index] ?? (IDES[0] as (typeof IDES)[number]);
  const [calm] = useState(reducedMotion);
  const angle = useNeedle(open, index, dir, here, calm);
  const box = useRef<HTMLDivElement | null>(null);

  const front = useCode(
    useShallow((s) => {
      const t = s.tabs.find((x) => x.id === s.active);
      return t ? { path: t.path, binary: t.binary, error: t.error } : null;
    }),
  );
  const from = useCode((s) => s.ide);
  const files = useCode(
    (s) => s.tabs.filter((t) => t.repoId === repoId && t.ides.includes(target.id)).length,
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

  // Opened with the pointer: the focus goes to the target, and comes back when the compass closes.
  useEffect(() => {
    if (!open || !pointer) return;
    const before = document.activeElement as HTMLElement | null;
    box.current?.querySelector<HTMLElement>('[data-target]')?.focus();
    return () => {
      if (before?.isConnected) before.focus();
    };
  }, [open, pointer]);

  const name = front?.path.split('/').pop() ?? null;
  const stays = isIde(room) ? ideDef(room).name : ideDef(from).name;
  const caption =
    target.id === room
      ? 'In front'
      : name === null || comesWith(front, target.engine)
        ? 'Comes with you'
        : `Stays in ${stays}`;

  const move = (step: 1 | -1) => {
    const next = (index + step + IDES.length) % IDES.length;
    onPoint(next);
    window.setTimeout(() =>
      box.current?.querySelector<HTMLElement>(`[data-index="${next}"]`)?.focus(),
    );
  };

  return (
    <div
      className={`tw-compass ${open ? 'is-open' : ''}`}
      style={hueVars(target.id, mode)}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={box}
        className="tw-compass-body"
        role="dialog"
        aria-modal="true"
        aria-label="Change the IDE"
        data-testid="moss-switcher"
        onKeyDown={(e) => {
          // Tab stays in the compass: it moves from point to point, as the arrows do.
          if (e.key === 'Tab') {
            e.preventDefault();
            move(e.shiftKey ? -1 : 1);
          } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
            e.preventDefault();
            move(1);
          } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
            e.preventDefault();
            move(-1);
          }
        }}
      >
        <div className="tw-compass-disc" aria-hidden />
        <svg
          className="tw-compass-ticks"
          width={DIAL}
          height={DIAL}
          viewBox={`0 0 ${DIAL} ${DIAL}`}
          aria-hidden
        >
          {TICKS.map((t) => (
            <line
              key={t.key}
              x1={t.a.x}
              y1={t.a.y}
              x2={t.b.x}
              y2={t.b.y}
              className={t.long ? 'is-long' : undefined}
            />
          ))}
        </svg>
        <div className="tw-compass-needle" aria-hidden>
          <i
            key={calm ? `n${index}` : 'needle'}
            className="tw-compass-arm"
            style={{ transform: `rotate(${angle}deg)` }}
          />
        </div>
        {IDES.map((d, i) => {
          const p = pointOn(angleOf(i, IDES.length), POINT_R, C, C);
          const isTarget = i === index;
          const isHere = d.id === room;
          return (
            <button
              key={d.id}
              type="button"
              className={`tw-compass-pt ${isTarget ? 'is-target' : ''} ${isHere ? 'is-here' : ''}`}
              style={{ left: p.x, top: p.y, ...hueVars(d.id, mode) } as CSSProperties}
              aria-current={isHere ? 'true' : undefined}
              aria-label={`${d.name}: ${d.way}${isHere ? ', in front' : ''}${fits === d.id ? ', fits this repo' : ''}. Control-Command-${i + 1}.`}
              data-target={isTarget ? '' : undefined}
              data-index={i}
              tabIndex={isTarget ? 0 : -1}
              onPointerEnter={() => onPoint(i)}
              onClick={() => {
                // A point of a compass that closes does nothing.
                if (open) onPick(i);
              }}
              data-testid={`moss-switch-${d.id}`}
            >
              <span className="tw-compass-mark">
                <Mark id={d.id} size={18} />
              </span>
              {d.name}
            </button>
          );
        })}
        <div className="tw-compass-core">
          <span className="tw-cap">{caption}</span>
          <b className={`tw-compass-file ${name ? '' : 'is-none'}`}>{name ?? 'No file open'}</b>
          <span className="tw-compass-counts">
            {files > 0 ? (
              <span title={`${files} ${files === 1 ? 'file' : 'files'} open in ${target.name}`}>
                <Icon name="files" size={11} />
                {files}
              </span>
            ) : null}
            {terms > 0 ? (
              <span
                title={`${terms} ${terms === 1 ? 'terminal runs' : 'terminals run'}: they stay`}
              >
                <Icon name="term" size={11} />
                {terms}
              </span>
            ) : null}
            {kernels > 0 ? (
              <span
                title={`${kernels} ${kernels === 1 ? 'kernel runs' : 'kernels run'}: they stay`}
              >
                <Icon name="kernel" size={11} />
                {kernels}
              </span>
            ) : null}
          </span>
        </div>
        <p className="tw-compass-hint">
          <kbd className="tw-kbd">⌃</kbd>
          <kbd className="tw-kbd">⌘</kbd> hold · <kbd className="tw-kbd">M</kbd> next
        </p>
      </div>
    </div>
  );
}
