/**
 * Shuttle, a style of the switcher (⌃⌘M). Four warp threads across the
 * window, one for each IDE, faint, in its hue, with its name and its key.
 * A shuttle with the file in front glides from thread to thread on each M,
 * and leaves its weft behind it, from the thread of the room in front to the
 * target. The target thread lights from the top down.
 *
 * Motion, only on a change: the threads draw down (380 ms, 30 ms apart),
 * the shuttle glides (420 ms; 540 ms for more than one thread) and its load
 * changes on the way (110 ms), the target thread lights (340 ms). Let go:
 * the target thread flares (320 ms) and the switcher fades (220 ms). Escape
 * sends the shuttle back. With "reduce motion", things only fade.
 */
import { type CSSProperties, useLayoutEffect, useRef, useState } from 'react';
import { IDES } from '../ides.ts';
import { Mark } from '../thread/art.tsx';
import { hueVars } from '../thread/parts.tsx';
import { pickLabel, threadGap, threadX, weftOf } from './model.ts';
import {
  CountRow,
  FileName,
  jump,
  KeysHint,
  type StyleProps,
  usePointerFocus,
  useTimers,
} from './parts.tsx';
import { cancelSwitch, commitSwitch, pointAt } from './state.ts';

const N = IDES.length;

export function Shuttle({
  open,
  index,
  via,
  here,
  ended,
  show,
  loads,
  mode,
  calm,
  fits,
}: StyleProps) {
  const root = useRef<HTMLDivElement | null>(null);
  const shuttle = useRef<HTMLDivElement | null>(null);
  const weft = useRef<HTMLDivElement | null>(null);
  const labels = useRef<Array<HTMLButtonElement | null>>([]);
  const seen = useRef({ show: 0, index });
  const now = useRef(index);
  now.current = index;
  const pending = useRef(0);
  const timers = useTimers();
  const [gap, setGap] = useState(200);
  const gapNow = useRef(200);
  const [on, setOn] = useState(false);
  /** The thread that is lit, the threads that fade out, and the thread that flares. */
  const [lit, setLit] = useState(-1);
  const [out, setOut] = useState<number[]>([]);
  const [flare, setFlare] = useState(-1);
  /** The IDE whose load the shuttle carries (it changes on the way), and the hue of the weft. */
  const [load, setLoad] = useState(index);
  const [swap, setSwap] = useState(false);
  const [weftAt, setWeftAt] = useState(index);
  const litNow = useRef(-1);
  /** The name in the fill of its hue: the target. */
  const [named, setNamed] = useState(index);

  usePointerFocus(open, via, index, (i) => labels.current[i]);

  const x = (i: number) => threadX(i, N, gapNow.current);

  const glideTo = (i: number, steps: number) => {
    root.current?.style.setProperty('--sw-glide-ms', `${steps > 1 ? 540 : 420}ms`);
    shuttle.current?.style.setProperty('--x', `${x(i)}px`);
    const w = weftOf(here, i, N, gapNow.current);
    weft.current?.style.setProperty('--l', `${w.left}px`);
    weft.current?.style.setProperty('--w', `${w.width}px`);
    setWeftAt(i);
  };

  /** The target thread lights from the top down; the thread before fades where it is. */
  const light = (i: number) => {
    const before = litNow.current;
    litNow.current = i;
    if (before >= 0 && before !== i) {
      setOut((o) => [...o.filter((k) => k !== i), before]);
      timers.later(170, () => setOut((o) => o.filter((k) => k !== before)));
    }
    setLit(i);
  };

  // A new show: the shuttle stands on the thread of the room in front, then glides to the target.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once for each show
  useLayoutEffect(() => {
    if (!open || seen.current.show === show) return;
    seen.current = { show, index };
    timers.clear(pending.current);
    const g = threadGap(root.current?.clientWidth ?? 1600);
    gapNow.current = g;
    setGap(g);
    const start = here >= 0 && !calm ? here : index;
    jump(shuttle.current, (el) => el.style.setProperty('--x', `${x(start)}px`));
    jump(weft.current, (el) => {
      el.style.setProperty('--l', `${x(start)}px`);
      el.style.setProperty('--w', '0px');
    });
    setLoad(index);
    setSwap(false);
    setWeftAt(index);
    setNamed(index);
    litNow.current = -1;
    setLit(-1);
    setOut([]);
    setFlare(-1);
    void root.current?.offsetWidth;
    setOn(true);
    pending.current = timers.later(calm ? 0 : 90, () => {
      // A second M may have come already: the shuttle goes to the target of now.
      glideTo(now.current, 1);
      light(now.current);
    });
  }, [open, show]);

  // A move of the target: the shuttle glides on, and its load changes on the way.
  // biome-ignore lint/correctness/useExhaustiveDependencies: on each move of the target
  useLayoutEffect(() => {
    if (!open || seen.current.show !== show || seen.current.index === index) return;
    const from = seen.current.index;
    seen.current.index = index;
    timers.clear(pending.current);
    setSwap(true);
    timers.later(calm ? 0 : 120, () => {
      setLoad(index);
      setSwap(false);
    });
    const steps = Math.abs(index - from);
    const el = shuttle.current;
    if (calm && el) {
      el.style.opacity = '0';
      timers.later(120, () => {
        jump(el, () => glideTo(index, steps));
        el.style.opacity = '';
      });
    } else glideTo(index, steps);
    setNamed(index);
    light(index);
  }, [index]);

  // The end: the target thread flares (a change), or the shuttle goes back (Escape).
  const wasOpen = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: when it closes
  useLayoutEffect(() => {
    if (open) {
      wasOpen.current = true;
      return;
    }
    if (!wasOpen.current) return;
    wasOpen.current = false;
    timers.clear(pending.current);
    setNamed(-1);
    if (ended === 'commit') {
      setFlare(index);
      setOn(false);
      return;
    }
    if (here >= 0) glideTo(here, 1);
    timers.later(calm ? 0 : 140, () => setOn(false));
    timers.later(400, () => {
      litNow.current = -1;
      setLit(-1);
    });
  }, [open]);

  const carried = IDES[load] ?? (IDES[0] as (typeof IDES)[number]);
  const carriedLoad = loads[load];
  const weftIde = IDES[weftAt] ?? carried;
  return (
    <div
      ref={root}
      className={`tw-sw tw-sh ${on ? 'is-on' : ''} ${calm ? 'is-calm' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label="Change the IDE"
      aria-hidden={!open}
      data-testid="moss-switcher"
    >
      <div
        className="tw-sh-scrim"
        onPointerDown={(e) => {
          if (e.target === e.currentTarget) cancelSwitch();
        }}
      />
      {IDES.map((d, i) => (
        <div
          key={d.id}
          className={`tw-sh-warp ${i === lit ? 'is-lit' : ''} ${out.includes(i) ? 'is-out' : ''} ${i === flare ? 'is-flare' : ''}`}
          style={
            {
              ...hueVars(d.id, mode),
              left: `calc(50% + ${threadX(i, N, gap)}px)`,
              '--d': `${i * 30}ms`,
            } as CSSProperties
          }
          aria-hidden
        >
          <i className="tw-sh-base" />
          <i className="tw-sh-lit" />
        </div>
      ))}
      <div
        ref={weft}
        className={`tw-sh-weft ${loads[weftAt]?.fate.stays ? 'is-soft' : ''}`}
        style={hueVars(weftIde.id, mode)}
        aria-hidden
      />
      {here >= 0 ? (
        <i
          className="tw-sh-ring"
          style={{ ...hueVars(weftIde.id, mode), left: `calc(50% + ${threadX(here, N, gap)}px)` }}
          aria-hidden
        />
      ) : null}
      {IDES.map((d, i) => (
        <button
          key={d.id}
          ref={(el) => {
            labels.current[i] = el;
          }}
          type="button"
          className={`tw-sh-label ${i === named ? 'is-to' : ''}`}
          style={{ ...hueVars(d.id, mode), left: `calc(50% + ${threadX(i, N, gap)}px)` }}
          aria-label={pickLabel(d, i, { here: i === here, fits: fits === d.id })}
          aria-pressed={i === index}
          tabIndex={i === index ? 0 : -1}
          data-pick={i}
          data-testid={`moss-switch-${d.id}`}
          onPointerMove={(e) => pointAt(i, e)}
          onClick={() => commitSwitch(i)}
        >
          <b>{i + 1}</b>
          {d.name}
        </button>
      ))}
      <div ref={shuttle} className="tw-sh-shuttle" style={hueVars(carried.id, mode)}>
        <div className="tw-sh-hull tw-sw-glass">
          <span className={`tw-sh-load ${swap ? 'is-swap' : ''}`}>
            <span className="tw-sh-mark">
              <Mark id={carried.id} size={19} />
            </span>
            {carriedLoad ? (
              <>
                <span className="tw-sh-what">
                  <span className="tw-sw-cap">{carriedLoad.fate.cap}</span>
                  <FileName fate={carriedLoad.fate} />
                </span>
                <CountRow counts={carriedLoad.counts} targetName={carried.name} />
              </>
            ) : null}
          </span>
        </div>
      </div>
      <div className="tw-sh-hint tw-sw-glass">
        <KeysHint via={via} />
      </div>
    </div>
  );
}
