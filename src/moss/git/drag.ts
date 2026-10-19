/**
 * Drag a branch onto another one. A press on a ref chip that moves more than
 * a few pixels starts a drag. A ghost follows the pointer. The branch under the
 * pointer (an element with `data-git-drop="<name>"`) glows. A drop on it asks
 * the sheet for the merge card. Esc, a cancel of the pointer or a drop
 * elsewhere ends the drag with no change.
 *
 * The keyboard has its own way: the menu of a chip ("Merge into …").
 */
import type { PointerEvent as ReactPointerEvent } from 'react';
import { create } from 'zustand';

export interface DragFrom {
  name: string;
  kind: 'branch' | 'remote' | 'tag';
}

interface DragStore {
  from: DragFrom | null;
  x: number;
  y: number;
  /** The name of the branch under the pointer, or null. */
  over: string | null;
}

export const useRefDrag = create<DragStore>(() => ({ from: null, x: 0, y: 0, over: null }));

/** The pointer must move this far before a press becomes a drag. */
export const DRAG_START = 5;

export function dragStarts(dx: number, dy: number): boolean {
  return Math.hypot(dx, dy) >= DRAG_START;
}

/** The name of the drop target at a place of the page, or null. */
export function dropTargetAt(x: number, y: number): string | null {
  const el = document.elementFromPoint(x, y);
  const target = el instanceof Element ? el.closest('[data-git-drop]') : null;
  return target instanceof HTMLElement ? (target.dataset.gitDrop ?? null) : null;
}

let stop: (() => void) | null = null;

/** End a drag that runs, with no drop. */
export function cancelRefDrag(): void {
  stop?.();
}

/**
 * Start to watch a press on a ref chip. `onDrop` gets the name of the chip and the name of the branch
 * that it fell on. A press with no move is a click: nothing starts, and the click goes on.
 */
export function beginRefDrag(
  e: ReactPointerEvent,
  from: DragFrom,
  onDrop: (from: DragFrom, onto: string) => void,
): void {
  if (e.button !== 0) return;
  cancelRefDrag();
  const startX = e.clientX;
  const startY = e.clientY;
  let live = false;

  const end = () => {
    window.removeEventListener('pointermove', move, true);
    window.removeEventListener('pointerup', up, true);
    window.removeEventListener('pointercancel', cancel, true);
    window.removeEventListener('keydown', key, true);
    if (live) {
      document.documentElement.removeAttribute('data-git-dragging');
      useRefDrag.setState({ from: null, over: null });
    }
    stop = null;
  };
  const move = (ev: PointerEvent) => {
    if (!live) {
      if (!dragStarts(ev.clientX - startX, ev.clientY - startY)) return;
      live = true;
      document.documentElement.setAttribute('data-git-dragging', '');
    }
    ev.preventDefault();
    useRefDrag.setState({
      from,
      x: ev.clientX,
      y: ev.clientY,
      over: dropTargetAt(ev.clientX, ev.clientY),
    });
  };
  const up = (ev: PointerEvent) => {
    const onto = live ? dropTargetAt(ev.clientX, ev.clientY) : null;
    const was = live;
    end();
    if (was) {
      // The click that follows a drag must not open or select anything.
      const swallow = (c: MouseEvent) => {
        c.stopPropagation();
        c.preventDefault();
      };
      window.addEventListener('click', swallow, { capture: true, once: true });
      window.setTimeout(() => window.removeEventListener('click', swallow, true), 0);
      if (onto && onto !== from.name) onDrop(from, onto);
    }
  };
  const cancel = () => end();
  const key = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape' && live) {
      ev.preventDefault();
      ev.stopPropagation();
      end();
    }
  };
  window.addEventListener('pointermove', move, true);
  window.addEventListener('pointerup', up, true);
  window.addEventListener('pointercancel', cancel, true);
  window.addEventListener('keydown', key, true);
  stop = end;
}
