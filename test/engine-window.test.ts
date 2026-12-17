/**
 * The drag of the window (src/engine/window.ts): in Moss.app, a press on a
 * drag area that is not a control starts the drag, and a second press close
 * to the first zooms the window. In a browser nothing happens.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const startDragging = vi.fn(async () => {});
const toggleMaximize = vi.fn(async () => {});
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ startDragging, toggleMaximize }),
}));

const { enableWindowDrag, isDragHandle } = await import('../src/engine/window.ts');

/** An element that is in a drag area, unless `control` names a control around it. */
const element = (opts: { drag?: boolean; control?: boolean }) => ({
  closest: (selector: string) =>
    selector === '[data-window-drag]' ? (opts.drag ? {} : null) : opts.control ? {} : null,
});

function press(root: EventTarget, at: { x?: number; y?: number; t: number; button?: number }) {
  const event = new Event('pointerdown');
  Object.defineProperty(event, 'timeStamp', { value: at.t });
  Object.assign(event, { button: at.button ?? 0, clientX: at.x ?? 10, clientY: at.y ?? 10 });
  root.dispatchEvent(event);
}

/** The root of the page: an event target that also answers `closest` for its own presses. */
function page(opts: { drag?: boolean; control?: boolean }) {
  return Object.assign(new EventTarget(), element(opts)) as unknown as HTMLElement;
}

const flush = () => new Promise((r) => setTimeout(r, 20));

describe('the drag areas of the window', () => {
  it('takes a press on a drag area, and leaves the controls inside it', () => {
    expect(isDragHandle(element({ drag: true }))).toBe(true);
    expect(isDragHandle(element({ drag: true, control: true }))).toBe(false);
    expect(isDragHandle(element({ drag: false }))).toBe(false);
    expect(isDragHandle(null)).toBe(false);
  });
});

describe('the drag of the window', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('in a browser', () => {
    it('does nothing', async () => {
      vi.stubGlobal('window', {});
      const root = page({ drag: true });
      const add = vi.spyOn(root, 'addEventListener');
      const stop = enableWindowDrag(root);
      press(root, { t: 1 });
      await flush();
      expect(add).not.toHaveBeenCalled();
      expect(startDragging).not.toHaveBeenCalled();
      stop();
    });
  });

  describe('in Moss.app', () => {
    beforeEach(() => {
      startDragging.mockClear();
      toggleMaximize.mockClear();
      vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
    });

    it('starts the drag of the window on a press on a drag area', async () => {
      const root = page({ drag: true });
      enableWindowDrag(root);
      press(root, { t: 1000 });
      await flush();
      expect(startDragging).toHaveBeenCalledTimes(1);
      expect(toggleMaximize).not.toHaveBeenCalled();
    });

    it('does not drag from a control, from outside a drag area, or with another button', async () => {
      const control = page({ drag: true, control: true });
      enableWindowDrag(control);
      press(control, { t: 1 });
      const outside = page({ drag: false });
      enableWindowDrag(outside);
      press(outside, { t: 1 });
      const right = page({ drag: true });
      enableWindowDrag(right);
      press(right, { t: 1, button: 2 });
      await flush();
      expect(startDragging).not.toHaveBeenCalled();
    });

    it('zooms the window on a second press close to the first, once', async () => {
      const root = page({ drag: true });
      enableWindowDrag(root);
      press(root, { t: 1000, x: 10, y: 10 });
      press(root, { t: 1200, x: 12, y: 11 });
      await flush();
      expect(startDragging).toHaveBeenCalledTimes(1);
      expect(toggleMaximize).toHaveBeenCalledTimes(1);
      // A third press is the first of a new pair.
      press(root, { t: 1300, x: 12, y: 11 });
      await flush();
      expect(toggleMaximize).toHaveBeenCalledTimes(1);
      expect(startDragging).toHaveBeenCalledTimes(2);
    });

    it('drags again when the second press is late or far', async () => {
      const root = page({ drag: true });
      enableWindowDrag(root);
      press(root, { t: 1000 });
      press(root, { t: 1600 });
      press(root, { t: 1700, x: 200, y: 200 });
      await flush();
      expect(toggleMaximize).not.toHaveBeenCalled();
      expect(startDragging).toHaveBeenCalledTimes(3);
    });

    it('stops listening when it is turned off', async () => {
      const root = page({ drag: true });
      const stop = enableWindowDrag(root);
      stop();
      press(root, { t: 1 });
      await flush();
      expect(startDragging).not.toHaveBeenCalled();
    });
  });
});
