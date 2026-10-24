/**
 * The focus of the menus and the dialogs of Moss, as on a Mac: a menu gives
 * the focus to its first item, and a dialog keeps Tab inside it. When they
 * close, the focus goes back to where it was.
 */
import { type RefObject, useEffect, useLayoutEffect } from 'react';

const FOCUSABLE =
  'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

/**
 * A dialog takes the focus (its first control, or `first`), keeps Tab inside,
 * and gives the focus back when it closes. It runs before the paint, so it
 * keeps the control that opened the dialog before any focus of the dialog.
 */
export function useDialogFocus(
  ref: RefObject<HTMLElement | null>,
  first?: RefObject<HTMLElement | null>,
): void {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const before = document.activeElement as HTMLElement | null;
    (first?.current ?? el.querySelector<HTMLElement>(FOCUSABLE) ?? el).focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return;
      const list = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)];
      if (list.length === 0) return;
      const at = list.indexOf(document.activeElement as HTMLElement);
      const next = e.shiftKey
        ? at <= 0
          ? list.length - 1
          : at - 1
        : at === list.length - 1
          ? 0
          : at + 1;
      e.preventDefault();
      list[next]?.focus();
    };
    el.addEventListener('keydown', onKey);
    return () => {
      el.removeEventListener('keydown', onKey);
      if (before?.isConnected) before.focus();
    };
  }, [ref, first]);
}

/**
 * A sheet that stays mounted and shows when `open`: when it closes, the focus
 * goes back to where it was when it opened (the button that opened it).
 */
export function useFocusBack(open: boolean): void {
  useLayoutEffect(() => {
    if (!open) return;
    const before = document.activeElement as HTMLElement | null;
    return () => {
      if (before?.isConnected) before.focus({ preventScroll: true });
    };
  }, [open]);
}

/**
 * A menu: its first item takes the focus; Up and Down move in it; Escape
 * closes it and gives the focus back to its button; Tab closes it.
 */
export function useMenuFocus(
  open: boolean,
  menu: RefObject<HTMLElement | null>,
  trigger: RefObject<HTMLElement | null>,
  close: () => void,
): void {
  useEffect(() => {
    if (!open) return;
    const el = menu.current;
    if (!el) return;
    const items = () => [...el.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)')];
    items()[0]?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const list = items();
        const at = list.indexOf(document.activeElement as HTMLElement);
        list[(at + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length]?.focus();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close();
        trigger.current?.focus();
      } else if (e.key === 'Tab') close();
    };
    el.addEventListener('keydown', onKey);
    return () => el.removeEventListener('keydown', onKey);
  }, [open, menu, trigger, close]);
}

/** Escape closes a part that is open (a slab that is not pinned, a sheet), unless a menu or a dialog has the focus. */
export function useEscapeCloses(open: boolean, close: () => void): void {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const t = e.target as HTMLElement | null;
      // Escape in a menu or a dialog closes that first.
      if (t?.closest('[role="menu"], [role="dialog"], .rumi-palette')) return;
      close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, close]);
}
