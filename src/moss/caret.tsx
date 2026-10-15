/**
 * Two small parts of the looks that follow the caret:
 *
 * - The caret tag: the line and the column (and the cell in a script with
 *   cells) in a small tag over the caret. It shows when the caret rests,
 *   and it hides while you type.
 * - The ebb of Tide: while you type, the controls of Tide fade away. They
 *   come back when the pointer moves, or after a short rest.
 *
 * Both change only opacity. The tag takes its place at once (no glide), so
 * it never drifts behind the caret.
 */
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { stateOf, viewOf } from './docs.ts';
import { useCaret } from './Editor.tsx';
import { useCode } from './store.ts';

/** The time with no typing after which the controls of Tide come back. */
export const EBB_REST_MS = 1200;
/** The time that the caret rests before its tag shows. */
const TAG_REST_MS = 450;

/** True while you type: Tide fades its controls. Off when "keep" is on. */
export function useEbb(root: RefObject<HTMLElement | null>, enabled: boolean): boolean {
  const [ebb, setEbb] = useState(false);
  const timer = useRef(0);
  useEffect(() => {
    if (!enabled) {
      setEbb(false);
      return;
    }
    let lastTyped = useCaret.getState().typedAt;
    const off = useCaret.subscribe((s) => {
      if (s.typedAt === lastTyped) return;
      lastTyped = s.typedAt;
      setEbb(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setEbb(false), EBB_REST_MS);
    });
    // A real move of the pointer (more than a few pixels) brings the controls back.
    let x = -1;
    let y = -1;
    const move = (e: PointerEvent) => {
      if (x >= 0 && Math.hypot(e.clientX - x, e.clientY - y) < 4) return;
      x = e.clientX;
      y = e.clientY;
      window.clearTimeout(timer.current);
      setEbb(false);
    };
    const el = root.current;
    el?.addEventListener('pointermove', move);
    return () => {
      off();
      window.clearTimeout(timer.current);
      el?.removeEventListener('pointermove', move);
    };
  }, [root, enabled]);
  return ebb;
}

/** The number of the cell ("# %%") at an offset of a text, and the number of cells, or null. */
export function cellNumberAt(text: string, head: number): { n: number; of: number } | null {
  const mark = /^\s*#\s*(%%|In\[|<codecell>)/;
  const lines = text.split('\n');
  let of = 0;
  let n = 0;
  let at = 0;
  for (const line of lines) {
    if (mark.test(line)) {
      of++;
      if (at <= head) n = of;
    }
    at += line.length + 1;
  }
  return of === 0 ? null : { n: Math.max(1, n), of };
}

/**
 * The tag of the caret, in the coordinates of the root of Moss. It shows
 * for the group with the focus, when the caret rests.
 */
export function CaretTag({
  root,
  cells = false,
}: {
  root: RefObject<HTMLElement | null>;
  /** Show the number of the cell too (Atman). */
  cells?: boolean;
}) {
  const pos = useCaret((s) => s.pos[s.group]);
  const typedAt = useCaret((s) => s.typedAt);
  const movedAt = useCaret((s) => s.movedAt);
  const active = useCode((s) => s.active);
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const [rest, setRest] = useState(false);
  const tag = useRef<HTMLSpanElement | null>(null);

  // The tag shows when the caret rests; it hides at once while you type.
  // biome-ignore lint/correctness/useExhaustiveDependencies: each move or each typed key starts the rest again
  useEffect(() => {
    setRest(false);
    const t = window.setTimeout(() => setRest(true), TAG_REST_MS);
    return () => window.clearTimeout(t);
  }, [movedAt, typedAt]);

  // Its place: over the caret, from the editor view. It follows a scroll of the editor too.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a move of the caret places the tag again
  useLayoutEffect(() => {
    const view = active ? viewOf(active) : null;
    const box = root.current;
    if (!view || !box) {
      setAt(null);
      return;
    }
    const place = () => {
      const c = view.coordsAtPos(view.state.selection.main.head);
      const r = box.getBoundingClientRect();
      const s = view.scrollDOM.getBoundingClientRect();
      if (!c || c.top < s.top || c.bottom > s.bottom) setAt(null);
      else setAt({ x: Math.round(c.left - r.left), y: Math.round(c.top - r.top) });
    };
    place();
    view.scrollDOM.addEventListener('scroll', place, { passive: true });
    window.addEventListener('resize', place);
    return () => {
      view.scrollDOM.removeEventListener('scroll', place);
      window.removeEventListener('resize', place);
    };
  }, [active, pos.head, pos.line, root]);

  if (!at) return null;
  const st = cells && active ? stateOf(active) : undefined;
  const cell = st ? cellNumberAt(st.doc.toString(), pos.head) : null;
  return (
    <span
      ref={tag}
      className={`rumi-caret-tag ${rest ? 'is-shown' : ''}`}
      style={{ transform: `translate(${at.x - 8}px, ${at.y - 22}px)` }}
      aria-hidden
      data-testid="moss-caret-tag"
    >
      {pos.line}
      <i>:</i>
      {pos.col}
      {cell ? (
        <>
          <i> · </i>
          <span className="is-cell">%% {cell.n}</span>
        </>
      ) : null}
    </span>
  );
}
