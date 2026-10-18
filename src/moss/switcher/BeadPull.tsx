/**
 * Bead pull, the first style of the switcher (⌃⌘M). One thread across the
 * window with a bead for each IDE. Each M pulls the thread so that the next
 * bead slides into the knot in the middle: the knot takes its hue, its name
 * shows over it, and the file in front hangs from the knot as a small tag.
 * The thread is a loop: a bead that leaves on one side comes back on the
 * other.
 *
 * Motion, only on a change: the thread draws out of the knot (420 ms) and
 * pulls (440 ms; 560 ms for two beads), the bead in the knot takes the fill
 * of its hue (a spring, 380 ms), the tag swings (760 ms). Let go: the knot
 * opens (420 ms) and the switcher fades (220 ms). Escape pulls the thread
 * back to the room in front. With "reduce motion", the beads fade into their
 * places and nothing slides or swings.
 */
import { useLayoutEffect, useRef, useState } from 'react';
import { IDES } from '../ides.ts';
import { Mark } from '../thread/art.tsx';
import { hueVars } from '../thread/parts.tsx';
import { BEAD_GAP, beadSlots, pickLabel, pullTo } from './model.ts';
import {
  BEAD_SWING,
  jump,
  KeysHint,
  type StyleProps,
  swing,
  TagLines,
  tighten,
  usePointerFocus,
  useTimers,
} from './parts.tsx';
import { cancelSwitch, commitSwitch, pointAt } from './state.ts';

const N = IDES.length;
const px = (slot: number) => `${slot * BEAD_GAP}px`;

export function BeadPull({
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
  const thread = useRef<HTMLElement | null>(null);
  const ring = useRef<HTMLElement | null>(null);
  const swinger = useRef<HTMLDivElement | null>(null);
  const beads = useRef<Array<HTMLButtonElement | null>>([]);
  const motion = useRef({ slots: beadSlots(index, N), twist: 0, busyUntil: 0, pending: 0 });
  const wraps = useRef<number[]>([]);
  const seen = useRef({ show: 0, index });
  const now = useRef(index);
  now.current = index;
  const timers = useTimers();
  const [on, setOn] = useState(false);
  /** The bead in the knot. */
  const [knot, setKnot] = useState(index);
  /** The IDE that the title and the tag show. */
  const [label, setLabel] = useState(index);
  const [swap, setSwap] = useState(false);
  const [opening, setOpening] = useState(false);

  usePointerFocus(open, via, index, (i) => beads.current[i]);

  /** Pull the thread so that the bead `to` comes into the knot. */
  const pull = (to: number) => {
    const m = motion.current;
    const plan = pullTo(m.slots, to);
    m.busyUntil = Date.now() + plan.ms;
    root.current?.style.setProperty('--sw-pull', `${plan.ms}ms`);
    m.twist += plan.shift * BEAD_GAP;
    thread.current?.style.setProperty('--twist', `${m.twist}px`);
    beads.current.forEach((el, k) => {
      if (!el) return;
      window.clearTimeout(wraps.current[k]);
      const next = plan.slots[k] ?? 0;
      if (calm) {
        // Reduce motion: the bead fades out, and fades in at its new place.
        el.style.setProperty('--o', '0');
        wraps.current[k] = window.setTimeout(() => {
          jump(el, (b) => b.style.setProperty('--x', px(next)));
          el.style.setProperty('--o', '1');
        }, 120);
        return;
      }
      if (!plan.wraps[k]) {
        el.style.setProperty('--x', px(next));
        el.style.setProperty('--o', '1');
        return;
      }
      // The bead goes out on one side and comes back on the other, as on a loop.
      el.style.setProperty('--x', px((m.slots[k] ?? 0) + plan.shift));
      el.style.setProperty('--o', '0');
      wraps.current[k] = window.setTimeout(() => {
        jump(el, (b) => b.style.setProperty('--x', px(next - plan.shift)));
        el.style.setProperty('--x', px(next));
        el.style.setProperty('--o', '1');
      }, plan.ms * 0.42);
    });
    m.slots = plan.slots;
    setKnot(to);
    setSwap(true);
    timers.later(130, () => {
      setLabel(to);
      setSwap(false);
    });
    if (!calm) {
      swing(swinger.current, plan.shift < 0 ? 1 : -1, 760, BEAD_SWING);
      timers.later(plan.ms * 0.7, () => tighten(ring.current));
    }
  };

  // A new show: the beads stand with the room in front in the knot, then the thread pulls once.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once for each show
  useLayoutEffect(() => {
    if (!open || seen.current.show === show) return;
    seen.current = { show, index };
    const m = motion.current;
    timers.clear(m.pending);
    for (const t of wraps.current) window.clearTimeout(t);
    const start = here >= 0 && !calm ? here : index;
    m.slots = beadSlots(start, N);
    beads.current.forEach((el, k) => {
      jump(el, (b) => {
        b.style.setProperty('--x', px(m.slots[k] ?? 0));
        b.style.setProperty('--o', '1');
      });
    });
    setKnot(start);
    setLabel(index);
    setSwap(false);
    setOpening(false);
    void root.current?.offsetWidth;
    setOn(true);
    if (start !== index)
      m.pending = timers.later(60, () => {
        if ((m.slots[now.current] ?? 0) !== 0) pull(now.current);
      });
  }, [open, show]);

  // A move of the target: the thread pulls its bead into the knot.
  // biome-ignore lint/correctness/useExhaustiveDependencies: on each move of the target
  useLayoutEffect(() => {
    if (!open || seen.current.show !== show || seen.current.index === index) return;
    seen.current.index = index;
    const m = motion.current;
    timers.clear(m.pending);
    if ((m.slots[index] ?? 0) === 0) return;
    pull(index);
  }, [index]);

  // The end: the knot opens (a change), or the thread goes back to the room in front (Escape).
  const wasOpen = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: when it closes
  useLayoutEffect(() => {
    if (open) {
      wasOpen.current = true;
      return;
    }
    if (!wasOpen.current) return;
    wasOpen.current = false;
    const m = motion.current;
    timers.clear(m.pending);
    if (ended === 'commit') {
      setOpening(true);
      setOn(false);
      return;
    }
    if (here >= 0 && (m.slots[here] ?? 0) !== 0) pull(here);
    timers.later(calm ? 0 : 160, () => setOn(false));
  }, [open]);

  const target = IDES[label] ?? (IDES[0] as (typeof IDES)[number]);
  const load = loads[label];
  const busy = () => Date.now() < motion.current.busyUntil;
  return (
    <div
      ref={root}
      className={`tw-sw tw-bd ${on ? 'is-on' : ''} ${calm ? 'is-calm' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label="Change the IDE"
      aria-hidden={!open}
      data-testid="moss-switcher"
    >
      <div
        className="tw-bd-scrim"
        onPointerDown={(e) => {
          if (e.target === e.currentTarget) cancelSwitch();
        }}
      />
      <div className="tw-bd-thread" aria-hidden>
        <i ref={thread} />
      </div>
      <div className={`tw-bd-title ${swap ? 'is-swap' : ''}`} style={hueVars(target.id, mode)}>
        <b>{target.name}</b>
        <span className="tw-sw-cap">{target.way}</span>
      </div>
      <div
        className={`tw-bd-knot ${opening ? 'is-go' : ''}`}
        style={hueVars(IDES[knot]?.id ?? target.id, mode)}
        aria-hidden
      >
        <i ref={ring} />
      </div>
      {IDES.map((d, k) => (
        <button
          key={d.id}
          ref={(el) => {
            beads.current[k] = el;
          }}
          type="button"
          className={`tw-bd-bead ${k === knot ? 'is-to' : ''} ${k === here ? 'is-here' : ''}`}
          style={hueVars(d.id, mode)}
          aria-label={pickLabel(d, k, { here: k === here, fits: fits === d.id })}
          aria-pressed={k === index}
          tabIndex={k === index ? 0 : -1}
          data-pick={k}
          data-testid={`moss-switch-${d.id}`}
          onPointerMove={(e) => pointAt(k, e, busy())}
          // A click takes the bead in the knot: the beads move, so the one under the pointer may be another.
          onClick={() => commitSwitch()}
        >
          <span className="tw-bd-b">
            <Mark id={d.id} size={20} />
          </span>
          <span className="tw-bd-name">
            <b>{k + 1}</b>
            {d.name}
          </span>
        </button>
      ))}
      <div className="tw-bd-drop" style={hueVars(target.id, mode)}>
        <div ref={swinger} className="tw-bd-swing">
          <i className={`tw-bd-cord ${load?.fate.stays ? 'is-soft' : ''}`} />
          <div className="tw-bd-tag tw-sw-glass">
            <span className={`tw-bd-load ${swap ? 'is-swap' : ''}`}>
              {load ? <TagLines load={load} targetName={target.name} /> : null}
            </span>
          </div>
        </div>
      </div>
      <div className="tw-bd-hint tw-sw-glass">
        <KeysHint via={via} />
      </div>
    </div>
  );
}
