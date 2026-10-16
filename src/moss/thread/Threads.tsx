/**
 * Threads: thin lines that link two parts that belong together, for example
 * a function in the code and its uses in the Reach panel, a cell and its
 * values, a plate of Moss Home and the folders that fit it.
 *
 * - The ends are anchors: elements with data-tw-anchor="<name>" inside the
 *   root. A thread finds them by name, so the parts need not know each other.
 * - A thread starts with a small ring and ends with a dot. It is a curve, or
 *   an elbow with round corners that turns in the gap between two panels.
 * - The lines follow the anchors when the window or a pane changes its size,
 *   and when a pane scrolls. A thread that cannot see one of its ends hides.
 * - A new thread draws itself once (520 ms). It never moves by itself; with
 *   "reduce motion", it fades in.
 */
import { type RefObject, useLayoutEffect, useState } from 'react';

export type Side = 'left' | 'right' | 'top' | 'bottom';

export interface Thread {
  /** The id of the thread: a new id draws it again. */
  id: string;
  from: string;
  to: string;
  fromSide?: Side;
  toSide?: Side;
  /** "curve" (the default), or "elbow": straight lines with round corners. */
  shape?: 'curve' | 'elbow';
  /**
   * Where an elbow turns: in the middle (the default), or at its "end", just
   * before the panel of its end. A thread along a line of code turns in the
   * gap next to the panel that it goes to, and never crosses the code.
   */
  turn?: 'middle' | 'end';
  /** A quiet thread: dashed and lighter, for example a link to an old value. */
  soft?: boolean;
}

interface Point {
  x: number;
  y: number;
}

interface Drawn {
  id: string;
  d: string;
  a: Point;
  b: Point;
  soft: boolean;
}

function edge(r: DOMRect, side: Side, box: DOMRect): Point {
  const x = side === 'left' ? r.left : side === 'right' ? r.right : r.left + r.width / 2;
  const y = side === 'top' ? r.top : side === 'bottom' ? r.bottom : r.top + r.height / 2;
  return { x: x - box.left, y: y - box.top };
}

/** True when an anchor shows: it has a size and lies in its scroll box. */
function shows(el: Element, r: DOMRect): boolean {
  if (r.width === 0 && r.height === 0) return false;
  let p = el.parentElement;
  while (p) {
    const s = getComputedStyle(p);
    if (/(auto|scroll|hidden)/.test(s.overflowY + s.overflowX)) {
      const pr = p.getBoundingClientRect();
      const midY = r.top + r.height / 2;
      const midX = r.left + r.width / 2;
      if (midY < pr.top - 1 || midY > pr.bottom + 1 || midX < pr.left - 1 || midX > pr.right + 1)
        return false;
    }
    if (p.hasAttribute('data-tw-root')) break;
    p = p.parentElement;
  }
  return true;
}

function curve(a: Point, b: Point, fromSide: Side, toSide: Side): string {
  const h = (s: Side) => s === 'left' || s === 'right';
  const k = Math.max(28, Math.abs(b.x - a.x) / 2, h(fromSide) ? 0 : Math.abs(b.y - a.y) / 2);
  const out = (s: Side, p: Point, sign: number) =>
    s === 'right'
      ? { x: p.x + k * sign, y: p.y }
      : s === 'left'
        ? { x: p.x - k * sign, y: p.y }
        : s === 'bottom'
          ? { x: p.x, y: p.y + k * sign }
          : { x: p.x, y: p.y - k * sign };
  const c1 = out(fromSide, a, 1);
  const c2 = out(toSide, b, 1);
  return `M${a.x},${a.y} C${c1.x},${c1.y} ${c2.x},${c2.y} ${b.x},${b.y}`;
}

/** An elbow: out of the start, along the middle (or just before the end), into the end, with corners of radius 8. */
function elbow(a: Point, b: Point, turn: 'middle' | 'end' = 'middle'): string {
  const mx = turn === 'end' ? b.x - Math.sign(b.x - a.x) * 9 : (a.x + b.x) / 2;
  const r = Math.min(8, Math.abs(b.y - a.y) / 2, Math.abs(mx - a.x));
  if (r < 1) return `M${a.x},${a.y} L${b.x},${b.y}`;
  const down = b.y > a.y ? 1 : -1;
  const right = b.x > a.x ? 1 : -1;
  return [
    `M${a.x},${a.y}`,
    `H${mx - r * right}`,
    `Q${mx},${a.y} ${mx},${a.y + r * down}`,
    `V${b.y - r * down}`,
    `Q${mx},${b.y} ${mx + r * right},${b.y}`,
    `H${b.x}`,
  ].join(' ');
}

function same(a: readonly Drawn[], b: readonly Drawn[]): boolean {
  return a.length === b.length && a.every((x, i) => x.id === b[i]?.id && x.d === b[i]?.d);
}

/**
 * The threads of a root element. The root needs `position: relative` and
 * the attribute data-tw-root; the threads draw over it.
 */
export function Threads({
  root,
  threads,
}: {
  root: RefObject<HTMLElement | null>;
  threads: readonly Thread[];
}) {
  const [drawn, setDrawn] = useState<Drawn[]>([]);
  const key = threads.map((t) => `${t.id}:${t.from}>${t.to}`).join('|');

  // biome-ignore lint/correctness/useExhaustiveDependencies: the key holds the threads
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const box = el.getBoundingClientRect();
      const out: Drawn[] = [];
      for (const t of threads) {
        const a = el.querySelector(`[data-tw-anchor="${CSS.escape(t.from)}"]`);
        const b = el.querySelector(`[data-tw-anchor="${CSS.escape(t.to)}"]`);
        if (!a || !b) continue;
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        if (!shows(a, ra) || !shows(b, rb)) continue;
        const fs = t.fromSide ?? 'right';
        const ts = t.toSide ?? 'left';
        const p = edge(ra, fs, box);
        const q = edge(rb, ts, box);
        const d = t.shape === 'elbow' ? elbow(p, q, t.turn) : curve(p, q, fs, ts);
        out.push({ id: t.id, d, a: p, b: q, soft: t.soft === true });
      }
      setDrawn((before) => (same(before, out) ? before : out));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    schedule();
    const resize = new ResizeObserver(schedule);
    resize.observe(el);
    const mutate = new MutationObserver(schedule);
    mutate.observe(el, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-tw-anchor', 'hidden', 'aria-expanded'],
    });
    el.addEventListener('scroll', schedule, true);
    window.addEventListener('resize', schedule);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      resize.disconnect();
      mutate.disconnect();
      el.removeEventListener('scroll', schedule, true);
      window.removeEventListener('resize', schedule);
    };
  }, [root, key]);

  if (drawn.length === 0) return null;
  return (
    <svg className="tw-threads" aria-hidden>
      {drawn.map((t) => (
        <g key={t.id} className={t.soft ? 'is-soft' : undefined}>
          {/* A full thread draws itself (a path length of 1); a quiet one keeps its dashes in pixels. */}
          <path className="tw-thread-path" d={t.d} pathLength={t.soft ? undefined : 1} />
          <circle className="tw-thread-node" cx={t.a.x} cy={t.a.y} r={4} />
          <circle className="tw-thread-dot" cx={t.b.x} cy={t.b.y} r={3.5} />
        </g>
      ))}
    </svg>
  );
}
