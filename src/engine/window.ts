/**
 * The top bar of Moss moves the window, as the title bar of a Mac app does.
 *
 * In Moss.app, a press on an element with `data-window-drag` (not on a
 * control inside it) starts the drag of the window, and a double click
 * zooms it (the window of the Mac "maximizes"). In a browser (the dev server) the window is the browser's own:
 * nothing happens.
 */
import { isTauri } from './detect.ts';

/** The controls that keep their clicks inside a drag area. */
export const NO_DRAG =
  'button, a, input, select, textarea, label, [role="menu"], [role="menuitem"], [role="tab"], [data-no-drag], .cm-editor';

/** True when a press on `target` belongs to the drag of the window. */
export function isDragHandle(target: { closest(selector: string): unknown } | null): boolean {
  return !!target?.closest('[data-window-drag]') && !target.closest(NO_DRAG);
}

type AppWindow = ReturnType<typeof import('@tauri-apps/api/window').getCurrentWindow>;
let appWindowOnce: Promise<AppWindow> | null = null;

/** The window of Moss.app. The Tauri window API loads at the first press, once. */
function appWindow(): Promise<AppWindow> {
  appWindowOnce ??= import('@tauri-apps/api/window').then((m) => m.getCurrentWindow());
  return appWindowOnce;
}

/** Two presses this close in time and place are a double click. */
const DOUBLE_MS = 400;
const DOUBLE_PX = 6;

export function enableWindowDrag(root: HTMLElement = document.body): () => void {
  if (!isTauri()) return () => {};
  let last: { t: number; x: number; y: number } | null = null;
  // A drag takes the pointer away from the page: the second press of a double click may never
  // give a "dblclick" event. So the press itself finds the double click.
  const down = (e: PointerEvent) => {
    if (e.button !== 0 || !isDragHandle(e.target as Element | null)) return;
    const twice =
      last !== null &&
      e.timeStamp - last.t < DOUBLE_MS &&
      Math.hypot(e.clientX - last.x, e.clientY - last.y) < DOUBLE_PX;
    last = twice ? null : { t: e.timeStamp, x: e.clientX, y: e.clientY };
    void appWindow()
      .then((w) => (twice ? w.toggleMaximize() : w.startDragging()))
      .catch(() => {});
  };
  root.addEventListener('pointerdown', down);
  return () => root.removeEventListener('pointerdown', down);
}
