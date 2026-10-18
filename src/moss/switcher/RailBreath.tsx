/**
 * Rail breath, a style of the switcher (⌃⌘M): no overlay. The rail of the
 * rooms in the top bar is the switcher (railBreath.ts): it takes a breath
 * and grows, the keys 1 to 4 show on it, and its pill slides to the target
 * on each M. The file in front hangs from the pill on a thread and swings
 * after it, and the window takes a faint wash of the hue of the target, as a
 * preview of the room.
 *
 * A look with no rail in its top bar (Tide, Strata, Constellation, and the
 * notebook looks Folio, Loom and Lens), or a rail under a layer: the switcher
 * shows a rail of its own at the top middle for the time of the switch. It
 * fades in as it breathes, and fades out as it breathes out.
 *
 * Motion, only on a change: the breath (420 ms, a spring), the pill (420 ms),
 * the wash (320 ms), the swing of the tag (820 ms). Let go: the rail breathes
 * out (420 ms), the tag goes up into the pill (200 ms), the wash goes
 * (260 ms). With "reduce motion" the rail does not grow, the tag does not
 * swing, and things fade.
 */
import { type CSSProperties, useLayoutEffect, useRef, useState } from 'react';
import { IDES } from '../ides.ts';
import { Mark } from '../thread/art.tsx';
import { hueVars } from '../thread/parts.tsx';
import { BREATH, grownX, pickLabel } from './model.ts';
import {
  jump,
  KeysHint,
  RAIL_SWING,
  type StyleProps,
  swing,
  TagLines,
  usePointerFocus,
  useTimers,
} from './parts.tsx';
import { cancelSwitch, commitSwitch, pointAt, useSwitcher, visibleRail } from './state.ts';

/** The rooms of the own rail: Moss Home, then the IDEs (as the rail of Threadwork). */
const ROOMS: ReadonlyArray<{ id: string; name: string }> = [
  { id: 'home', name: 'Home' },
  ...IDES.map((d) => ({ id: d.id, name: d.name })),
];

/** The point under the pill of a rail, in the window: where the thread of the tag starts. */
function pillPoint(
  rail: HTMLElement,
  button: HTMLElement,
  host: HTMLElement,
  scale: number,
): { x: number; y: number } {
  const h = host.getBoundingClientRect();
  const r = rail.getBoundingClientRect();
  // The rail grows from the middle of its top edge: that point stays.
  const cx = r.left + r.width / 2 - h.left;
  const left = cx - rail.offsetWidth / 2 + rail.clientLeft;
  // The pill sits 3 px before its button (thread/Window.tsx).
  const mid = left + button.offsetLeft - 3 + button.offsetWidth / 2;
  return { x: grownX(cx, mid, scale), y: r.top - h.top + rail.offsetHeight * scale };
}

export function RailBreath({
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
  const hang = useRef<HTMLDivElement | null>(null);
  const swinger = useRef<HTMLDivElement | null>(null);
  const own = useRef<HTMLElement | null>(null);
  const ownIdes = useRef<Array<HTMLButtonElement | null>>([]);
  const seen = useRef({ show: 0, index });
  const now = useRef(index);
  now.current = index;
  const pending = useRef(0);
  const placed = useRef(false);
  const timers = useTimers();
  const pill = useSwitcher((s) => s.pill);
  const rail = useSwitcher((s) => s.rail);
  const breath = useSwitcher((s) => s.breath);
  const [on, setOn] = useState(false);
  const [label, setLabel] = useState(index);
  const [swap, setSwap] = useState(false);
  /** After a change to a room with no rail, the own rail breathes out where the rail was. */
  const [ghost, setGhost] = useState(false);
  const [ownPill, setOwnPill] = useState<{ x: number; w: number } | null>(null);
  const ownRail = rail === 'own' || ghost;

  usePointerFocus(open, via, index, (i) =>
    rail === 'real'
      ? document.querySelector<HTMLElement>(`[data-testid="tw-rail-${IDES[i]?.id}"]`)
      : ownIdes.current[i],
  );

  // A new show: the rail breathes, then its pill slides from the room in front to the target.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once for each show
  useLayoutEffect(() => {
    if (!open || seen.current.show === show) return;
    seen.current = { show, index };
    timers.clear(pending.current);
    setLabel(index);
    setSwap(false);
    setGhost(false);
    placed.current = false;
    const start = here >= 0 && !calm ? here : index;
    useSwitcher.setState({ pill: start });
    void root.current?.offsetWidth;
    setOn(true);
    pending.current = timers.later(start === index ? 0 : 110, () => {
      const target = now.current;
      useSwitcher.setState({ pill: target });
      if (!calm && target !== start)
        swing(swinger.current, target > start ? 1 : -1, 820, RAIL_SWING);
    });
  }, [open, show]);

  // A move of the target: the pill slides, and the tag swings after it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: on each move of the target
  useLayoutEffect(() => {
    if (!open || seen.current.show !== show || seen.current.index === index) return;
    const from = seen.current.index;
    seen.current.index = index;
    timers.clear(pending.current);
    useSwitcher.setState({ pill: index });
    setSwap(true);
    timers.later(calm ? 0 : 120, () => {
      setLabel(index);
      setSwap(false);
    });
    if (!calm) swing(swinger.current, index > from ? 1 : -1, 820, RAIL_SWING);
  }, [index]);

  // The end: the rail breathes out and the tag goes up into the pill. Escape: the pill goes back.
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
    setOn(false);
    if (ended !== 'commit') {
      if (here >= 0) useSwitcher.setState({ pill: here });
    } else if (rail === 'real' && !document.querySelector('[data-testid="tw-rail"]'))
      setGhost(true);
  }, [open]);

  // The pill of the own rail sits on its IDE.
  useLayoutEffect(() => {
    if (!ownRail) return;
    const b = ownIdes.current[pill];
    setOwnPill(b ? { x: b.offsetLeft, w: b.offsetWidth } : null);
  }, [ownRail, pill]);

  // The tag hangs under the pill: it follows the pill as it slides.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the place follows the pill and the rail
  useLayoutEffect(() => {
    const host = root.current;
    const id = IDES[pill]?.id;
    if (!host || !id || (!open && placed.current)) return;
    const railEl = ownRail ? own.current : visibleRail();
    const button = ownRail
      ? ownIdes.current[pill]
      : railEl?.querySelector<HTMLElement>(`[data-testid="tw-rail-${id}"]`);
    if (!railEl || !button) return;
    const p = pillPoint(railEl, button, host, calm ? 1 : ownRail ? BREATH : breath);
    const place = (el: HTMLElement) => {
      el.style.setProperty('--x', `${p.x}px`);
      el.style.setProperty('--y', `${p.y}px`);
    };
    if (placed.current) {
      if (hang.current) place(hang.current);
    } else {
      jump(hang.current, place);
      placed.current = true;
    }
  }, [pill, rail, ownRail, ownPill, show, open, breath]);

  const target = IDES[label] ?? (IDES[0] as (typeof IDES)[number]);
  const load = loads[label];
  const washHue = (hueVars(IDES[index]?.id ?? target.id, mode) as Record<string, string>)['--hue'];
  const pillHue = IDES[pill]?.id ?? target.id;
  return (
    <div
      ref={root}
      className={`tw-sw tw-rb ${on ? 'is-on' : ''} ${calm ? 'is-calm' : ''}`}
      data-rail={ownRail ? 'own' : 'real'}
    >
      <div className="tw-rb-wash" style={{ '--sw-wash': washHue } as CSSProperties} aria-hidden />
      {open && via === 'pointer' ? (
        // Opened with the pointer, a click out of the switcher closes it.
        <div className="tw-rb-catch" onPointerDown={() => cancelSwitch()} aria-hidden />
      ) : null}
      {rail === 'own' && !ghost ? (
        // The top bar of a look with no rail steps back under a veil while the own rail shows.
        <div className="tw-rb-veil" aria-hidden />
      ) : null}
      {ownRail ? (
        <nav
          ref={own}
          className={`tw-rail tw-sw-rail ${on && !ghost ? 'is-on' : ''} ${on && !ghost && !calm ? 'is-breath' : ''} ${ghost ? 'is-gone' : ''}`}
          style={hueVars(pillHue, mode)}
          aria-label="Change the IDE: the IDEs"
        >
          {ownPill ? (
            <span
              className="tw-rail-pill"
              aria-hidden
              style={{ transform: `translateX(${ownPill.x - 3}px)`, width: ownPill.w }}
            />
          ) : null}
          {ROOMS.map((r) => {
            const i = IDES.findIndex((d) => d.id === r.id);
            const d = IDES[i];
            if (!d)
              return (
                <button
                  key={r.id}
                  type="button"
                  tabIndex={-1}
                  aria-hidden
                  aria-current={here < 0 ? 'page' : undefined}
                >
                  <Mark id={r.id} size={15} />
                  {r.name}
                </button>
              );
            return (
              <button
                key={r.id}
                ref={(el) => {
                  ownIdes.current[i] = el;
                }}
                type="button"
                style={hueVars(d.id, mode)}
                aria-current={i === here ? 'page' : undefined}
                aria-label={pickLabel(d, i, { here: i === here, fits: fits === d.id })}
                aria-pressed={i === index}
                tabIndex={i === index ? 0 : -1}
                data-key={i + 1}
                data-to={i === pill ? '' : undefined}
                data-testid={`moss-switch-${d.id}`}
                onPointerMove={(e) => pointAt(i, e)}
                onClick={() => commitSwitch(i)}
              >
                <Mark id={d.id} size={15} />
                {d.name}
              </button>
            );
          })}
        </nav>
      ) : null}
      <div
        ref={hang}
        className="tw-rb-hang"
        style={hueVars(target.id, mode)}
        role="dialog"
        aria-label="Change the IDE"
        aria-hidden={!open}
        data-testid="moss-switcher"
      >
        <div ref={swinger} className="tw-rb-swing">
          <i className={`tw-rb-cord ${load?.fate.stays ? 'is-soft' : ''}`} />
          <div className="tw-rb-tag tw-sw-glass">
            <span className={`tw-rb-load ${swap ? 'is-swap' : ''}`}>
              {load ? <TagLines load={load} targetName={target.name} /> : null}
            </span>
            <span className="tw-rb-keys">
              <KeysHint via={via} />
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
