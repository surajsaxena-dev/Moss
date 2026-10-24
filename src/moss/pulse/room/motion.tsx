/**
 * The motion of the room of Pulse. Each piece plays on a change of state
 * and moves only with transform and opacity. With "reduce motion", each one
 * is a short fade or nothing.
 *
 * - Odo: the digits of a number roll into place (a new answer).
 * - comet: a spark flies from Send to the answer.
 * - morphFrom: a panel grows out of the box it came from (the studio from its chip).
 * - useLean: Send leans toward the pointer when it comes near.
 * - SlideBar: a bar of choices whose pill slides to the choice.
 */
import { type CSSProperties, type ReactNode, useLayoutEffect, useRef } from 'react';
import { onTabKeys } from '../../thread/parts.tsx';
import { reducedMotion } from '../motion.ts';

/** A number whose digits roll into place when `roll` is true (keyed by the answer). */
export function Odo({ value, roll }: { value: number | string; roll: boolean }) {
  const text = String(value);
  const doRoll = roll && !reducedMotion();
  return (
    <span className={`pr-odo ${doRoll ? 'is-roll' : ''}`} role="img" aria-label={text}>
      {[...text].map((ch, i) =>
        /\d/.test(ch) ? (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: the digits of a number keep their places
            key={i}
            className="pr-ocol"
            aria-hidden
            style={{ '--n': ch, '--i': i } as CSSProperties}
          >
            <span className="pr-ostrip">
              {'0123456789'.split('').map((d) => (
                <i key={d}>{d}</i>
              ))}
            </span>
          </span>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: the digits of a number keep their places
          <span key={i} className="pr-och" aria-hidden>
            {ch}
          </span>
        ),
      )}
    </span>
  );
}

/** A spark that flies from one element to another along an arc, then fades. */
export function comet(from: Element | null, to: Element | null, host: Element | null): void {
  if (!from || !to || !host || reducedMotion()) return;
  const box = host.getBoundingClientRect();
  const a = from.getBoundingClientRect();
  const b = to.getBoundingClientRect();
  const x0 = a.left + a.width / 2 - box.left;
  const y0 = a.top + a.height / 2 - box.top;
  const x1 = b.left + 28 - box.left;
  const y1 = b.top + 18 - box.top;
  const mx = (x0 + x1) / 2;
  const my = Math.min(y0, y1) - 46;
  const spark = document.createElement('i');
  spark.className = 'pr-comet';
  spark.setAttribute('aria-hidden', 'true');
  host.appendChild(spark);
  const run = spark.animate(
    [
      { transform: `translate(${x0}px, ${y0}px) scale(0.5)`, opacity: 0 },
      { transform: `translate(${mx}px, ${my}px) scale(1.1)`, opacity: 1, offset: 0.45 },
      { transform: `translate(${x1}px, ${y1}px) scale(0.3)`, opacity: 0 },
    ],
    { duration: 700, easing: 'cubic-bezier(0.45, 0, 0.2, 1)' },
  );
  run.onfinish = () => spark.remove();
  run.oncancel = () => spark.remove();
}

/** Grow a panel out of a box: it starts at the box and settles in its own place. */
export function morphFrom(
  el: HTMLElement | null,
  from: { left: number; top: number; width: number; height: number } | null,
): void {
  if (!el) return;
  if (!from || reducedMotion()) {
    el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: 'linear' });
    return;
  }
  const r = el.getBoundingClientRect();
  if (r.width === 0 || r.height === 0) return;
  el.animate(
    [
      {
        transformOrigin: '0 0',
        transform: `translate(${from.left - r.left}px, ${from.top - r.top}px) scale(${from.width / r.width}, ${from.height / r.height})`,
        opacity: 0.15,
      },
      { transformOrigin: '0 0', transform: 'none', opacity: 1 },
    ],
    { duration: 600, easing: 'cubic-bezier(0.2, 0.9, 0.25, 1)' },
  );
}

/** Send leans toward the pointer when it comes near (at most a few pixels). */
export function useLean(ref: React.RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const el = ref.current;
    const host = el?.closest('.pr-room') ?? el?.parentElement;
    if (!el || !host) return;
    let near = false;
    const move = (e: Event) => {
      if (reducedMotion()) return;
      const p = e as PointerEvent;
      const r = el.getBoundingClientRect();
      const dx = p.clientX - (r.left + r.width / 2);
      const dy = p.clientY - (r.top + r.height / 2);
      const dist = Math.hypot(dx, dy);
      if (dist < 90) {
        const k = (1 - dist / 90) * 0.32;
        el.style.transform = `translate(${(dx * k).toFixed(1)}px, ${(dy * k).toFixed(1)}px) scale(1.06)`;
        el.classList.add('is-near');
        near = true;
      } else if (near) {
        el.style.transform = '';
        el.classList.remove('is-near');
        near = false;
      }
    };
    host.addEventListener('pointermove', move);
    return () => host.removeEventListener('pointermove', move);
  }, [ref]);
}

/**
 * A bar of choices with a pill that slides to the choice. The pill moves
 * with a transform from its last place, so a change of choice glides.
 */
export function SlideBar<T extends string>({
  items,
  value,
  onChange,
  label,
  className = '',
  testId,
}: {
  items: ReadonlyArray<{ id: T; name: ReactNode; title?: string }>;
  value: T;
  onChange: (id: T) => void;
  label: string;
  className?: string;
  testId?: string;
}) {
  const bar = useRef<HTMLDivElement | null>(null);
  const pill = useRef<HTMLElement | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the pill follows the choice and the items
  useLayoutEffect(() => {
    const host = bar.current;
    const p = pill.current;
    if (!host || !p) return;
    const place = () => {
      const on = host.querySelector<HTMLElement>('[aria-selected="true"]');
      if (!on) return;
      p.style.width = `${on.offsetWidth}px`;
      p.style.transform = `translateX(${on.offsetLeft}px)`;
    };
    place();
    // A narrow bar shows only the icons of the other choices: the pill takes its new place.
    const size = new ResizeObserver(place);
    size.observe(host);
    return () => size.disconnect();
  }, [value, items.length]);
  return (
    <div
      ref={bar}
      className={`pr-slide ${className}`}
      role="tablist"
      aria-label={label}
      onKeyDown={onTabKeys}
      data-testid={testId}
    >
      <i ref={pill} className="pr-slide-pill" aria-hidden />
      {items.map((it) => (
        <button
          key={it.id}
          type="button"
          role="tab"
          aria-selected={it.id === value}
          tabIndex={it.id === value ? 0 : -1}
          title={it.title}
          onClick={() => onChange(it.id)}
          data-testid={testId ? `${testId}-${it.id}` : undefined}
        >
          {it.name}
        </button>
      ))}
    </div>
  );
}
