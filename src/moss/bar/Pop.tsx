/**
 * A popover of the bars: a small panel that hangs from a button, above it (the bottom bar) or below
 * it (the top bar). It stands in the root of Moss, so a bar that cuts what overflows it cannot hide
 * it. A click outside it, Escape, or a change of the window size closes it, and the focus goes back
 * to its button.
 */
import {
  type CSSProperties,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';

/** The root of Moss that a popover stands in. */
function hostOf(el: HTMLElement | null): HTMLElement {
  return el?.closest<HTMLElement>('.rumi-moss') ?? document.body;
}

export function Pop({
  anchor,
  open,
  onClose,
  above = false,
  align = 'start',
  role = 'dialog',
  label,
  className = '',
  testId,
  menu = false,
  focus: takeFocus = true,
  children,
}: {
  /** The button that the popover hangs from. */
  anchor: RefObject<HTMLElement | null>;
  open: boolean;
  onClose(): void;
  /** The popover stands above the button, not below it. */
  above?: boolean;
  /** The edge of the button that the popover lines up with. */
  align?: 'start' | 'end';
  role?: 'dialog' | 'menu';
  label: string;
  className?: string;
  testId?: string;
  /** Arrow keys move between its menu items, and the first item takes the focus. */
  menu?: boolean;
  /** The first control takes the focus when it opens (true), or its content does it. */
  focus?: boolean;
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement | null>(null);
  const [at, setAt] = useState<CSSProperties | null>(null);

  const place = useCallback(() => {
    const a = anchor.current?.getBoundingClientRect();
    if (!a) return;
    const edge = 8;
    const style: CSSProperties = {};
    if (align === 'start') style.left = Math.max(edge, a.left);
    else style.right = Math.max(edge, window.innerWidth - a.right);
    if (above) style.bottom = window.innerHeight - a.top + 8;
    else style.top = a.bottom + 8;
    style.maxHeight = above ? a.top - 16 : window.innerHeight - a.bottom - 16;
    setAt(style);
  }, [anchor, above, align]);

  useLayoutEffect(() => {
    if (!open) {
      setAt(null);
      return;
    }
    place();
  }, [open, place]);

  useEffect(() => {
    if (!open) return;
    const button = anchor.current;
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (box.current?.contains(t) || button?.contains(t)) return;
      onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        button?.focus();
      }
    };
    const resize = () => onClose();
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('keydown', key, true);
    window.addEventListener('resize', resize);
    // The first control takes the focus, so the keyboard works at once.
    const focus = window.setTimeout(() => {
      if (!takeFocus) return;
      const first = box.current?.querySelector<HTMLElement>(
        menu ? '[role^="menuitem"]:not(:disabled)' : 'button:not(:disabled), [href], input, select',
      );
      (first ?? box.current)?.focus({ preventScroll: true });
    }, 0);
    return () => {
      window.clearTimeout(focus);
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('keydown', key, true);
      window.removeEventListener('resize', resize);
    };
  }, [open, anchor, onClose, menu, takeFocus]);

  const onKey = (e: React.KeyboardEvent) => {
    if (!menu || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
    const items = [
      ...(box.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)') ?? []),
    ];
    if (items.length === 0) return;
    e.preventDefault();
    const now = items.indexOf(document.activeElement as HTMLElement);
    const next = (now + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
  };

  if (!open || !at) return null;
  return createPortal(
    // biome-ignore lint/a11y/noStaticElementInteractions: the arrow keys move between the items of a menu
    // biome-ignore lint/a11y/useAriaPropsSupportedByRole: the role is a dialog or a menu, and both take a label
    <div
      ref={box}
      className={`moss-pop ${above ? 'is-above' : 'is-below'} ${className}`}
      role={role}
      aria-label={label}
      tabIndex={-1}
      style={at}
      onKeyDown={onKey}
      data-testid={testId}
    >
      {children}
    </div>,
    hostOf(anchor.current),
  );
}
