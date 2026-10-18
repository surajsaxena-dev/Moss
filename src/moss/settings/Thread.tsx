/**
 * The thread of Settings: from the option that you point at (or the row of an
 * IDE whose sheet is open) to the margin, where it shows larger. It runs to
 * the right, turns in the gutter before the margin, and ends with a dot at the
 * preview. It lies under the sheet: it passes behind the other options of the
 * row, as a thread in cloth.
 *
 * Its ends are elements with data-mset-from and data-mset-to. A new pair draws
 * the thread once (520 ms; with "reduce motion" it fades in). It follows its
 * ends when the sheet scrolls or the window changes its size, and it hides
 * when its start scrolls out of view.
 */
import { type CSSProperties, type RefObject, useLayoutEffect, useState } from 'react';

interface Drawn {
  d: string;
  a: { x: number; y: number };
  b: { x: number; y: number };
}

/** A path through points with round corners. */
export function route(pts: ReadonlyArray<readonly [number, number]>, r = 10): string {
  const first = pts[0];
  if (!first) return '';
  let d = `M${first[0]} ${first[1]}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const [x0, y0] = pts[i - 1] as readonly [number, number];
    const [x1, y1] = pts[i] as readonly [number, number];
    const [x2, y2] = pts[i + 1] as readonly [number, number];
    const l1 = Math.hypot(x1 - x0, y1 - y0);
    const l2 = Math.hypot(x2 - x1, y2 - y1);
    if (l1 === 0 || l2 === 0) continue;
    const rr = Math.min(r, l1 / 2, l2 / 2);
    const ax = x1 - ((x1 - x0) / l1) * rr;
    const ay = y1 - ((y1 - y0) / l1) * rr;
    const bx = x1 + ((x2 - x1) / l2) * rr;
    const by = y1 + ((y2 - y1) / l2) * rr;
    d += ` L${ax} ${ay} Q${x1} ${y1} ${bx} ${by}`;
  }
  const last = pts[pts.length - 1] as readonly [number, number];
  return `${d} L${last[0]} ${last[1]}`;
}

/** The thread of a root (position: relative), from its data-mset-from to its data-mset-to. */
export function SettingsThread({
  root,
  id,
  style,
  gap = 18,
}: {
  root: RefObject<HTMLElement | null>;
  /** A new id draws the thread again. */
  id: string | null;
  /** The hue of the thread (--hue). */
  style?: CSSProperties;
  /** How far right of its start the thread begins. */
  gap?: number;
}) {
  const [drawn, setDrawn] = useState<Drawn | null>(null);

  useLayoutEffect(() => {
    const el = root.current;
    if (!el || id === null) {
      setDrawn(null);
      return;
    }
    let frame = 0;
    const measure = () => {
      frame = 0;
      const from = el.querySelector<HTMLElement>('[data-mset-from]');
      const to = el.querySelector<HTMLElement>('[data-mset-to]');
      const scroller = el.querySelector<HTMLElement>('[data-mset-scroll]');
      if (!from || !to) {
        setDrawn(null);
        return;
      }
      const box = el.getBoundingClientRect();
      const f = from.getBoundingClientRect();
      const t = to.getBoundingClientRect();
      const view = scroller?.getBoundingClientRect() ?? box;
      const fy = f.top + f.height / 2;
      if (fy < view.top + 4 || fy > view.bottom - 4 || f.width === 0) {
        setDrawn(null);
        return;
      }
      const a = { x: f.right + gap - box.left, y: fy - box.top };
      const ty = Math.min(Math.max(t.top + t.height / 2, view.top + 12), view.bottom - 12);
      const b = { x: t.left - 10 - box.left, y: ty - box.top };
      // The turn: in the gutter, 30 px before the margin.
      const gx = Math.max(a.x + 12, b.x - 22);
      const d = route(
        [
          [a.x, a.y],
          [gx, a.y],
          [gx, b.y],
          [b.x, b.y],
        ],
        10,
      );
      setDrawn((before) => (before && before.d === d ? before : { d, a, b }));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    measure();
    const resize = new ResizeObserver(schedule);
    resize.observe(el);
    el.addEventListener('scroll', schedule, true);
    // The preview and the sheet of an IDE come in with a small move: the end follows them.
    el.addEventListener('animationend', schedule, true);
    window.addEventListener('resize', schedule);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      resize.disconnect();
      el.removeEventListener('scroll', schedule, true);
      el.removeEventListener('animationend', schedule, true);
      window.removeEventListener('resize', schedule);
    };
  }, [root, id, gap]);

  if (!drawn || id === null) return null;
  return (
    <svg className="mset-threads" aria-hidden style={style}>
      <g key={id}>
        <path className="tw-thread-path" d={drawn.d} pathLength={1} />
        <circle className="tw-thread-node" cx={drawn.a.x} cy={drawn.a.y} r={4.5} />
        <circle className="tw-thread-dot mset-thread-dot" cx={drawn.b.x} cy={drawn.b.y} r={3.5} />
      </g>
    </svg>
  );
}
