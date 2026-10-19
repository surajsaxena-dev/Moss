/**
 * The border of a pane. Point at it: the pointer changes to the arrows of a
 * resize, and nothing else changes. Drag it: the pane and the editor change
 * size together, and the text in them follows. Drag it very small and the
 * pane closes when you let go. A double-click gives the pane its first size
 * back. The arrow keys move a focused border by 8 px (32 px with Shift), and
 * Enter closes the pane.
 *
 * The border draws no line. While you drag it, or when it has the focus
 * (the keys), a thin line of the hue of the IDE shows where it is.
 *
 * How it finds things:
 * - `[data-moss-layout]`: the root of the look. The sizes are CSS properties
 *   of that root (`--moss-size-side`, …), so a drag changes one property and
 *   the browser does the layout. The store keeps the size when you let go.
 * - `[data-moss-fill]`: the editor of the look. It tells how much room the
 *   pane may take: the editor always keeps a part of it.
 */
import {
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { toast } from '../../ui/toast.ts';
import type { IdeId } from '../ides.ts';
import { lookOf, useMoss } from '../moss.ts';
import {
  cssValue,
  directionOf,
  dragged,
  keyStep,
  type Limits,
  limitsOf,
  PANES,
  type PaneId,
  type Resolved,
  type Room,
  resolve,
  sizeVar,
} from './model.ts';
import { setSize, sizesOf, useLayoutRoot } from './store.ts';

/** The properties for the root of a look: spread them on its element. */
export function useLayoutProps(ide: IdeId): ReturnType<typeof useLayoutRoot> {
  const look = useMoss((s) => lookOf(ide, s));
  return useLayoutRoot(ide, look);
}

export interface EdgeProps {
  ide: IdeId;
  pane: PaneId;
  /** The side of the pane where the border is: "end" is the right or the bottom side. */
  at: 'start' | 'end';
  /**
   * 1 when a move to the right (or down) makes the pane larger. Without it,
   * a border at the end of a pane is 1, and a border at its start is -1.
   */
  grow?: 1 | -1;
  /** The element that has the size of the pane. Without it: the parent of the border. */
  measure?: (edge: HTMLElement) => HTMLElement | null;
  /**
   * For a size that is a share (a ratio): the element that has the rest, next to the pane. The share
   * is the length of the pane out of the two together. Without it: the element after the pane.
   */
  partner?: (edge: HTMLElement) => HTMLElement | null;
  /** Called when a drag makes the pane too small, and you let go: close the pane. */
  onFold?: () => void;
  /** The way to open the pane again. The note that tells about the fold has it as "Open". */
  onUnfold?: () => void;
  /** The name of the pane in the note and in the label. */
  name?: string;
  className?: string;
  style?: CSSProperties;
}

interface Drag {
  pointer: number;
  x: number;
  y: number;
  scale: number;
  target: HTMLElement;
  next: HTMLElement | null;
  root: HTMLElement;
  edge: HTMLElement;
  limits: Limits;
  start: number;
  /** The length of one unit of the size, in px: 1 for a size in px, the length of the row for a ratio. */
  unit: number;
  last: Resolved | null;
  moved: boolean;
  frame: number;
}

function lengthOf(el: HTMLElement, axis: 'x' | 'y'): number {
  return axis === 'x' ? el.offsetWidth : el.offsetHeight;
}

/** The share of a pane out of the two parts together (the pane and the part next to it), and their length together. */
function shareOf(
  axis: 'x' | 'y',
  target: HTMLElement,
  partner: HTMLElement | null,
): { share: number; total: number } {
  const next = partner ?? target.nextElementSibling;
  const length = lengthOf(target, axis);
  const total = length + (next instanceof HTMLElement ? lengthOf(next, axis) : 0);
  return { share: total > 0 ? length / total : 0.5, total };
}

/** What is around a pane, for the limits of its size. */
export function roomOf(
  pane: PaneId,
  target: HTMLElement,
  root: HTMLElement,
  partner: HTMLElement | null = null,
): Room {
  const spec = PANES[pane];
  if (spec.unit === 'ratio') {
    const { share, total } = shareOf(spec.axis, target, partner);
    return { start: share, fill: 0, total };
  }
  const fill = root.querySelector<HTMLElement>('[data-moss-fill]');
  return {
    start: lengthOf(target, spec.axis),
    fill: fill ? lengthOf(fill, spec.axis) : Number.POSITIVE_INFINITY,
  };
}

/**
 * The size that the pane has on the screen. A look can stop a pane short of
 * the size that you asked for: it keeps its own limits (a share of the window,
 * a smallest size). What you see is what stays, so the saved size is this one.
 */
function seen(
  pane: PaneId,
  target: HTMLElement,
  partner: HTMLElement | null,
  wanted: number,
): number {
  const spec = PANES[pane];
  if (spec.unit === 'px') {
    const length = lengthOf(target, spec.axis);
    return Math.abs(length - wanted) > 1 ? length : wanted;
  }
  const { share, total } = shareOf(spec.axis, target, partner);
  return Math.abs(share - wanted) > 1 / Math.max(total, 1)
    ? Math.round(share * 1000) / 1000
    : wanted;
}

/** Put a size on the root of the look, or take it away (null: the first size of the look). */
function paint(root: HTMLElement, pane: PaneId, size: number | null | undefined): void {
  if (size === null || size === undefined) root.style.removeProperty(sizeVar(pane));
  else root.style.setProperty(sizeVar(pane), cssValue(pane, size));
}

export function Edge({
  ide,
  pane,
  at,
  grow,
  measure,
  partner,
  onFold,
  onUnfold,
  name,
  className = '',
  style,
}: EdgeProps) {
  const spec = PANES[pane];
  const dir = grow ?? directionOf(at);
  const drag = useRef<Drag | null>(null);
  const self = useRef<HTMLDivElement | null>(null);
  const [live, setLive] = useState<'drag' | 'fold' | null>(null);
  const [now, setNow] = useState(0);
  const label = name ?? spec.name;

  const targetOf = (edge: HTMLElement): HTMLElement | null =>
    measure ? measure(edge) : edge.parentElement;

  const read = (edge: HTMLElement) => {
    const target = targetOf(edge);
    const root = edge.closest<HTMLElement>('[data-moss-layout]');
    if (!target || !root) return null;
    const next = partner ? partner(edge) : null;
    const room = roomOf(pane, target, root, next);
    return { target, next, root, room, limits: limitsOf(pane, room) };
  };

  const commit = (
    root: HTMLElement,
    size: number | null,
    target?: HTMLElement,
    next: HTMLElement | null = null,
  ) => {
    const look = lookOf(ide);
    paint(root, pane, size);
    setSize(ide, look, pane, size === null || !target ? size : seen(pane, target, next, size));
  };

  // The size for a screen reader: it follows the pane, whatever changes the pane (a drag, a key, the window).
  useLayoutEffect(() => {
    const edge = self.current;
    const target = edge ? targetOf(edge) : null;
    if (!target) return;
    const next = partner && edge ? partner(edge) : null;
    const watch = () => {
      const size =
        spec.unit === 'px'
          ? lengthOf(target, spec.axis)
          : shareOf(spec.axis, target, next).share * 100;
      setNow(Math.round(size));
    };
    watch();
    const observer = new ResizeObserver(watch);
    observer.observe(target);
    if (next) observer.observe(next);
    return () => observer.disconnect();
  });

  // A border that goes away in the middle of a drag (its pane closes) leaves the page as it was.
  useEffect(
    () => () => {
      const d = drag.current;
      if (!d) return;
      drag.current = null;
      if (d.frame) cancelAnimationFrame(d.frame);
      delete document.documentElement.dataset.mossResizing;
      d.target.removeAttribute('data-folding');
    },
    [],
  );

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const edge = e.currentTarget;
    const found = read(edge);
    if (!found) return;
    e.preventDefault();
    edge.setPointerCapture(e.pointerId);
    const rect = found.target.getBoundingClientRect();
    const length = lengthOf(found.target, spec.axis);
    const shown = spec.axis === 'x' ? rect.width : rect.height;
    drag.current = {
      pointer: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      // A window that is zoomed or scaled shows fewer pixels than it has.
      scale: length > 0 && shown > 0 ? shown / length : 1,
      target: found.target,
      next: found.next,
      root: found.root,
      edge,
      limits: found.limits,
      start: found.room.start,
      unit: spec.unit === 'px' ? 1 : Math.max(1, found.room.total ?? 1),
      last: null,
      moved: false,
      frame: 0,
    };
    document.documentElement.dataset.mossResizing = spec.axis;
    setLive('drag');
  };

  const apply = (d: Drag) => {
    d.frame = 0;
    if (!d.last) return;
    paint(d.root, pane, d.last.size);
    d.last = { ...d.last, size: seen(pane, d.target, d.next, d.last.size) };
    d.target.toggleAttribute('data-folding', d.last.folds && onFold !== undefined);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.pointer !== e.pointerId) return;
    const delta = (spec.axis === 'x' ? e.clientX - d.x : e.clientY - d.y) / d.scale;
    if (!d.moved && Math.abs(delta) < 2) return;
    d.moved = true;
    const res = resolve(pane, dragged(d.start, delta / d.unit, dir), d.limits);
    d.last = res;
    setLive(res.folds && onFold ? 'fold' : 'drag');
    if (d.frame === 0) d.frame = requestAnimationFrame(() => apply(d));
  };

  const finish = (e: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const d = drag.current;
    if (!d || d.pointer !== e.pointerId) return;
    drag.current = null;
    if (d.frame) {
      cancelAnimationFrame(d.frame);
      apply(d);
    }
    delete document.documentElement.dataset.mossResizing;
    d.target.removeAttribute('data-folding');
    if (d.edge.hasPointerCapture(e.pointerId)) d.edge.releasePointerCapture(e.pointerId);
    setLive(null);
    const look = lookOf(ide);
    const stored = sizesOf(ide, look)[pane];
    const res = d.last;
    if (cancelled || !d.moved || !res) {
      paint(d.root, pane, stored);
      return;
    }
    if (res.folds && onFold) {
      // The pane closes. Its size stays: when it opens again, it has the size of before.
      paint(d.root, pane, stored);
      onFold();
      toast(`${label} closed.`, onUnfold ? { action: { label: 'Open', run: onUnfold } } : {});
      return;
    }
    commit(d.root, res.size, d.target, d.next);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const edge = e.currentTarget;
    if (e.key === 'Enter') {
      if (!onFold) return;
      e.preventDefault();
      onFold();
      toast(`${label} closed.`, onUnfold ? { action: { label: 'Open', run: onUnfold } } : {});
      return;
    }
    const keys = spec.axis === 'x' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
    const found = read(edge);
    if (!found) return;
    if (e.key === 'Home') {
      e.preventDefault();
      commit(found.root, null);
      return;
    }
    const at2 = keys.indexOf(e.key);
    if (at2 < 0) return;
    e.preventDefault();
    const total = found.room.total ?? 0;
    const step = keyStep(pane, e.shiftKey, total) * (at2 === 1 ? 1 : -1);
    const res = resolve(pane, dragged(found.room.start, step, dir), found.limits);
    commit(found.root, res.size, found.target, found.next);
  };

  const onDoubleClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    const root = e.currentTarget.closest<HTMLElement>('[data-moss-layout]');
    if (root) commit(root, null);
  };

  const vertical = spec.axis === 'x';
  const range =
    spec.unit === 'px'
      ? { min: spec.min, max: spec.max }
      : { min: spec.min * 100, max: spec.max * 100 };
  return (
    // A border that you can focus is the window splitter of the WAI-ARIA guide: it takes the keys.
    // biome-ignore lint/a11y/useSemanticElements: an hr cannot take the focus and the arrow keys.
    <div
      ref={self}
      role="separator"
      tabIndex={0}
      aria-orientation={vertical ? 'vertical' : 'horizontal'}
      aria-label={`Resize ${label.toLowerCase()}`}
      aria-valuemin={range.min}
      aria-valuemax={range.max}
      aria-valuenow={now}
      className={`rumi-edge is-${spec.axis} at-${at} ${live ? `is-${live}` : ''} ${className}`}
      style={style}
      data-testid={`edge-${pane}`}
      data-pane={pane}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => finish(e, false)}
      onPointerCancel={(e) => finish(e, true)}
      onLostPointerCapture={(e) => finish(e, true)}
      onKeyDown={onKeyDown}
      onDoubleClick={onDoubleClick}
    />
  );
}

/**
 * A place for a border between two parts of a column or a row, where the
 * pane next to it clips its own children. It has no size. A look gives it
 * the margin that puts the border in the gap (moss-layout.css).
 */
export function EdgeSlot({ axis, children }: { axis: 'x' | 'y'; children: ReactNode }) {
  return <div className={`rumi-edge-slot is-${axis}`}>{children}</div>;
}
