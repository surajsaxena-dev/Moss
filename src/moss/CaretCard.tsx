/**
 * A card that stands at the caret of an editor: under it, or over it when
 * there is no room under it. It takes the focus when it opens. A click
 * outside, a scroll of the editor, or another file in front closes it.
 *
 * Rename, the list of implementations and the callers and callees use it. It
 * has the look of the quick fixes (.gusto-fix).
 */
import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { viewOf } from './docs.ts';
import { useCode } from './store.ts';

export interface CaretPlace {
  left: number;
  top: number;
  bottom: number;
}

/** The place of the caret of an editor on the screen, or null. */
export function caretPlace(id: string): CaretPlace | null {
  const view = viewOf(id);
  if (!view) return null;
  const at = view.coordsAtPos(view.state.selection.main.head);
  return at ? { left: at.left, top: at.top, bottom: at.bottom } : null;
}

export function CaretCard({
  place,
  tabId,
  label,
  testId,
  width = 470,
  onClose,
  onKeyDown,
  rerun,
  children,
}: {
  place: CaretPlace | null;
  tabId: string | null;
  label: string;
  testId: string;
  width?: number;
  /** Called when the card must go: `focusEditor` is false when the user clicked elsewhere. */
  onClose: (focusEditor: boolean) => void;
  onKeyDown?: (e: KeyboardEvent) => void;
  /** A value that changes when the content changes its size, so that the card measures again. */
  rerun?: unknown;
  children: ReactNode;
}) {
  const layer = useRef<HTMLDivElement | null>(null);
  const card = useRef<HTMLDivElement | null>(null);
  const [box, setBox] = useState<CSSProperties | null>(null);
  const close = useRef(onClose);
  close.current = onClose;

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new content of the card changes its height, so the card measures again
  useLayoutEffect(() => {
    if (!layer.current || !card.current) return;
    const r = layer.current.getBoundingClientRect();
    const c = card.current.getBoundingClientRect();
    const at = place ?? {
      left: r.left + r.width / 2 - width / 2,
      top: r.top + 120,
      bottom: r.top + 120,
    };
    const left = Math.max(8, Math.min(at.left - r.left - 14, r.width - c.width - 8));
    const below = at.bottom - r.top + 6;
    const top =
      below + c.height > r.height - 8 ? Math.max(8, at.top - r.top - c.height - 6) : below;
    setBox({ left, top });
  }, [place, rerun, width]);

  // The card takes the focus when it has its place (a hidden card cannot take it). It takes it back
  // when its content changes and the focus is no longer in it (a field that went away).
  const placed = box !== null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new content of the card may have lost the focus
  useEffect(() => {
    const here = card.current;
    if (placed && here && !here.contains(document.activeElement))
      here.focus({ preventScroll: true });
  }, [placed, rerun]);

  useEffect(() => {
    const down = (e: PointerEvent) => {
      if (!card.current?.contains(e.target as Node)) close.current(false);
    };
    const view = tabId ? viewOf(tabId) : null;
    const scroll = () => close.current(false);
    document.addEventListener('pointerdown', down, true);
    view?.scrollDOM.addEventListener('scroll', scroll, { passive: true });
    const off = useCode.subscribe((c, b) => {
      if (c.ide !== b.ide || c.active !== b.active) close.current(false);
    });
    return () => {
      document.removeEventListener('pointerdown', down, true);
      view?.scrollDOM.removeEventListener('scroll', scroll);
      off();
    };
  }, [tabId]);

  return (
    <div ref={layer} className="gusto-fix-layer">
      <div
        ref={card}
        className="gusto-fix rumi-lsp-card"
        style={{ ...(box ?? { visibility: 'hidden' }), width }}
        role="dialog"
        aria-label={label}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        data-testid={testId}
      >
        {children}
      </div>
    </div>
  );
}
