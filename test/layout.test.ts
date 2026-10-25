/**
 * The size of the panes (moss/layout/): you drag the border of a pane.
 *
 * - The limits: the editor keeps its room, a size stays between the smallest
 *   and the largest, and a drag that is too small closes the pane.
 * - The direction: a border at the end of a pane pulls with the pointer, a
 *   border at its start pulls against it.
 * - The saved sizes: only known panes in their range, in a text with a
 *   version. A text that is wrong gives no sizes.
 * - The store: a size is saved for each IDE and each look, and a size that
 *   goes back to its first value is not saved at all.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The store reads the storage of the page: this is a page that has one.
vi.hoisted(() => {
  const g = globalThis as Record<string, unknown>;
  const data = new Map<string, string>();
  g.__layoutMemory = data;
  g.localStorage = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
});

import { dropToFit, fitOf, fitsAlone, sheetForm } from '../src/moss/layout/fit.ts';
import {
  BUILT_IN,
  cleanDock,
  cleanPresets,
  cleanSizes,
  cssValue,
  decodeLayout,
  decodePresets,
  directionOf,
  docked,
  dragged,
  encodeLayout,
  encodePresets,
  isPreset,
  keyStep,
  type Layout,
  layoutKey,
  limitsOf,
  MAX_PRESETS,
  PANE_IDS,
  PANES,
  PRESET_NAME_MAX,
  type Preset,
  panesAt,
  placeOf,
  presetName,
  resolve,
  type Sizes,
  savePreset,
  sizeVar,
  storageKey,
  varsOf,
} from '../src/moss/layout/model.ts';
import {
  deleteLayout,
  layoutOf,
  movePane,
  presetsKey,
  presetsOf,
  resetLayout,
  saveLayoutAs,
  setSize,
  sizesOf,
  useLayout,
} from '../src/moss/layout/store.ts';

const sizesOnly = (sizes: Sizes): Layout => ({ sizes, dock: {} });

const storage = (globalThis as unknown as { __layoutMemory: Map<string, string> }).__layoutMemory;

beforeEach(() => {
  storage.clear();
  useLayout.setState({ layouts: {}, presets: {} });
});

afterEach(() => {
  storage.clear();
});

describe('the sides that fit in the window', () => {
  const both = { left: true, right: true };
  it('shows the sides that have an open pane in a wide window', () => {
    expect(fitOf(1300, both, 'left')).toEqual(both);
    expect(fitOf(866, both, 'left')).toEqual(both);
    expect(fitOf(1300, { left: false, right: true }, 'left')).toEqual({ left: false, right: true });
  });

  it('folds the right first in a narrow window, or the side where you did not open a pane last', () => {
    expect(fitOf(700, both, 'left')).toEqual({ left: true, right: false });
    expect(fitOf(700, both, 'right')).toEqual({ left: false, right: true });
  });

  it('folds a side that has no room even alone, and never shows a side with no open pane', () => {
    expect(fitOf(606, both, 'left')).toEqual({ left: true, right: false });
    expect(fitOf(606, { left: false, right: true }, 'right')).toEqual({
      left: false,
      right: false,
    });
    expect(fitOf(500, both, 'left')).toEqual({ left: false, right: false });
    expect(fitOf(1300, { left: false, right: false }, 'right')).toEqual({
      left: false,
      right: false,
    });
  });

  it('counts the smallest width of the pane in front: the assistant needs more room', () => {
    // 900: the frame (95) and the editor (320) leave 485, not enough for the side view and the assistant.
    expect(fitOf(900, both, 'right', { left: 170, right: 220 })).toEqual(both);
    expect(fitOf(900, both, 'right', { left: 170, right: 320 })).toEqual({
      left: false,
      right: true,
    });
  });

  it('knows the windows where a pane does not fit even alone: its button shows it as a sheet', () => {
    // The frame (95), the room of the editor (320) and the tools (220 and a gap of 12).
    expect(fitsAlone(647, 'tools')).toBe(true);
    expect(fitsAlone(646, 'tools')).toBe(false);
    expect(fitsAlone(606, 'tools')).toBe(false);
    expect(fitsAlone(606, 'side')).toBe(true);
    expect(fitsAlone(746, 'ai')).toBe(false);
    expect(fitsAlone(747, 'ai')).toBe(true);
  });

  it('gives the assistant the whole width below 640 px; other sheets stay at the edge', () => {
    expect(sheetForm('ai', 639)).toBe('full');
    expect(sheetForm('ai', 640)).toBe('sheet');
    expect(sheetForm('tools', 400)).toBe('sheet');
  });
});

describe('docking', () => {
  it('puts each pane at its first place until you move it', () => {
    expect(placeOf({}, 'side')).toBe('left');
    expect(placeOf({}, 'ai')).toBe('right');
    expect(placeOf({ side: 'bottom' }, 'side')).toBe('bottom');
  });

  it('keeps only the panes that are not at their first place', () => {
    const d = docked({}, 'panel', 'right');
    expect(d).toEqual({ panel: 'right' });
    expect(docked(d, 'panel', 'bottom')).toEqual({});
  });

  it('lists the panes at a place in a fixed order, of the panes that show', () => {
    const dock = docked({}, 'tools', 'bottom');
    expect(panesAt(dock, 'bottom', ['panel', 'tools', 'side'])).toEqual(['tools', 'panel']);
    expect(panesAt(dock, 'right', ['ai', 'tools'])).toEqual(['ai']);
  });

  it('drops a pane or a place that it does not know', () => {
    expect(
      cleanDock({ side: 'right', tools: 'top', other: 'left', ai: 'right', panel: 7 }),
    ).toEqual({
      side: 'right',
    });
    expect(cleanDock('left')).toEqual({});
  });
});

describe('layouts', () => {
  const now: Layout = { sizes: { left: 300 }, dock: { ai: 'left' } };

  it('saves the layout of now under a name, and a same name replaces it', () => {
    const one = savePreset([], '  Review  ', now, { ai: true }, 'mine-1');
    expect(one).toEqual([{ id: 'mine-1', name: 'Review', ...now, open: { ai: true } }]);
    const two = savePreset(one, 'review', { sizes: {}, dock: {} }, {}, 'mine-2');
    expect(two).toHaveLength(1);
    expect(two[0]).toMatchObject({ id: 'mine-1', name: 'review', sizes: {}, dock: {} });
  });

  it('saves nothing without a name, and keeps the newest when the list is full', () => {
    expect(savePreset([], '   ', now, {}, 'x')).toEqual([]);
    let list: Preset[] = [];
    for (let i = 0; i < MAX_PRESETS + 2; i++)
      list = savePreset(list, `L${i}`, now, {}, `mine-${i}`);
    expect(list).toHaveLength(MAX_PRESETS);
    expect(list[0]?.name).toBe('L2');
  });

  it('cuts a long name, and keeps it on one line', () => {
    expect(presetName('a\nb'.repeat(20))).toHaveLength(PRESET_NAME_MAX);
    expect(presetName('one\ttwo')).toBe('one two');
  });

  it('knows the layout that is on now; a pane that the look does not have does not count', () => {
    const balanced = BUILT_IN.find((p) => p.id === 'balanced') as Preset;
    const first = { sizes: {}, dock: {} };
    expect(isPreset(balanced, first, { side: true, tools: true, panel: true, ai: false })).toBe(
      true,
    );
    // Tide has no tools.
    expect(isPreset(balanced, first, { side: true, panel: true, ai: false })).toBe(true);
    expect(isPreset(balanced, first, { side: false, panel: true })).toBe(false);
    expect(isPreset(balanced, now, { side: true, tools: true, panel: true, ai: false })).toBe(
      false,
    );
  });

  it('reads back what it wrote, and drops what is wrong', () => {
    const list = savePreset([], 'Review', now, { ai: true }, 'mine-1');
    expect(decodePresets(encodePresets(list))).toEqual(list);
    expect(decodePresets('{')).toEqual([]);
    expect(
      cleanPresets([
        { id: 'BAD ID', name: 'x' },
        { id: 'focus', name: 'Mine' },
        { id: 'ok', name: '' },
        {
          id: 'ok',
          name: 'Fine',
          sizes: { left: 1 },
          dock: { ai: 'nowhere' },
          open: { ai: 'yes' },
        },
      ]),
    ).toEqual([{ id: 'ok', name: 'Fine', sizes: {}, dock: {}, open: {} }]);
  });
});

describe('the items of a status bar that drop out whole (dropToFit)', () => {
  /** A row of items with widths: the row is too wide while its shown items are wider than it. */
  function row(width: number, items: Array<[string, number, number | null]>) {
    const els = items.map(([text, w, drop]) => ({
      text,
      w,
      hidden: false,
      dataset: drop === null ? {} : { drop: String(drop) },
    }));
    const el = {
      clientWidth: width,
      get scrollWidth() {
        return els.filter((e) => !e.hidden).reduce((n, e) => n + e.w, 0);
      },
      querySelectorAll: () => els.filter((e) => 'drop' in e.dataset),
    };
    return {
      el: el as unknown as HTMLElement,
      shown: () => els.filter((e) => !e.hidden).map((e) => e.text),
    };
  }

  it('drops the items with the highest rank first, and only while the row is too narrow', () => {
    const r = row(260, [
      ['main', 60, null],
      ['Spaces 2', 60, 9],
      ['UTF-8', 50, 8],
      ['Blame', 60, 2],
      ['Save', 50, null],
    ]);
    dropToFit(r.el);
    expect(r.shown()).toEqual(['main', 'UTF-8', 'Blame', 'Save']);
    // A wide row shows all its items again.
    (r.el as unknown as { clientWidth: number }).clientWidth = 400;
    dropToFit(r.el);
    expect(r.shown()).toEqual(['main', 'Spaces 2', 'UTF-8', 'Blame', 'Save']);
  });

  it('never drops an item with no rank', () => {
    const r = row(100, [
      ['main', 60, null],
      ['Blame', 60, 2],
      ['Save', 50, null],
    ]);
    dropToFit(r.el);
    expect(r.shown()).toEqual(['main', 'Save']);
  });
});

describe('the limits of a pane', () => {
  it('lets a pane grow until the editor keeps only its room', () => {
    const l = limitsOf('left', { start: 260, fill: 700 });
    // 260 now, and the editor may go from 700 to 320: 380 more.
    expect(l.max).toBe(Math.min(PANES.left.max, 260 + (700 - PANES.left.keep)));
    expect(l.min).toBe(PANES.left.min);
  });

  it('never makes the largest size smaller than the pane is now', () => {
    // The editor is already below its room (a small window): the pane keeps its size and does not grow.
    const l = limitsOf('right', { start: 300, fill: 200 });
    expect(l.max).toBe(300);
    expect(l.min).toBeLessThanOrEqual(l.max);
  });

  it('keeps the largest size inside the range of the pane', () => {
    const l = limitsOf('bottom', { start: 200, fill: 5000 });
    expect(l.max).toBe(PANES.bottom.max);
  });

  it('works when the room is not measured (no editor in the look)', () => {
    const l = limitsOf('left', { start: 250, fill: Number.POSITIVE_INFINITY });
    expect(l.max).toBe(PANES.left.max);
  });

  it('keeps each group of a split as wide as its floor', () => {
    const floor = PANES.split.floor;
    const l = limitsOf('split', { start: 0.5, fill: 0, total: 800 });
    expect(l.min).toBeCloseTo(floor / 800);
    expect(l.max).toBeCloseTo(1 - floor / 800);
  });

  it('keeps each of the two stacked panes as high as its floor', () => {
    const floor = PANES.stack.floor;
    // 400 px for the two: 110 px is more than a quarter of it.
    const l = limitsOf('stack', { start: 0.5, fill: 0, total: 400 });
    expect(l.min).toBeCloseTo(floor / 400);
    expect(l.max).toBeCloseTo(1 - floor / 400);
    // 1500 px for the two: the range of the pane is the limit.
    const tall = limitsOf('stack', { start: 0.5, fill: 0, total: 1500 });
    expect(tall.min).toBe(PANES.stack.min);
    expect(tall.max).toBe(PANES.stack.max);
  });

  it('keeps a split between 20 and 80 percent in a wide row', () => {
    const l = limitsOf('split', { start: 0.5, fill: 0, total: 3000 });
    expect(l.min).toBe(PANES.split.min);
    expect(l.max).toBe(PANES.split.max);
  });

  it('gives a narrow row a split that is still possible', () => {
    // 300 px: two groups of 200 px do not fit. The split stays at the middle, and min is not above max.
    const l = limitsOf('split', { start: 0.5, fill: 0, total: 300 });
    expect(l.min).toBeLessThanOrEqual(0.5);
    expect(l.max).toBeGreaterThanOrEqual(l.min);
  });
});

describe('resolve: the size that a drag gives', () => {
  const limits = { min: 170, max: 500 };

  it('clamps to the limits', () => {
    expect(resolve('left', 300, limits)).toEqual({ size: 300, folds: false });
    expect(resolve('left', 900, limits)).toEqual({ size: 500, folds: false });
    expect(resolve('left', 140, limits)).toEqual({ size: 170, folds: false });
  });

  it('closes a pane that is dragged below its fold size, and holds the smallest size meanwhile', () => {
    expect(resolve('left', 100, limits)).toEqual({ size: 170, folds: true });
    expect(resolve('left', PANES.left.fold as number, limits).folds).toBe(false);
  });

  it('never closes the groups of a split', () => {
    const r = resolve('split', -5, { min: 0.2, max: 0.8 });
    expect(r.folds).toBe(false);
    expect(r.size).toBe(0.2);
  });

  it('rounds a size in px and keeps a ratio fine', () => {
    expect(resolve('left', 301.4, limits).size).toBe(301);
    expect(resolve('split', 0.43217, { min: 0.2, max: 0.8 }).size).toBeCloseTo(0.432, 3);
  });
});

describe('the direction of a border', () => {
  it('pulls with the pointer at the end of a pane and against it at the start', () => {
    expect(directionOf('end')).toBe(1);
    expect(directionOf('start')).toBe(-1);
  });

  it('makes a pane on the right larger when the pointer goes left', () => {
    // The right: the border is at their start. A move of -40 px gives 40 px more.
    expect(dragged(300, -40, directionOf('start'))).toBe(340);
    // The side view: the border is at its end. A move of +40 px gives 40 px more.
    expect(dragged(260, 40, directionOf('end'))).toBe(300);
  });

  it('makes a panel at the foot higher when the pointer goes up', () => {
    expect(dragged(200, -30, directionOf('start'))).toBe(230);
  });
});

describe('the step of a key', () => {
  it('is 8 px, and 32 px with Shift', () => {
    expect(keyStep('left', false, 0)).toBe(8);
    expect(keyStep('left', true, 0)).toBe(32);
  });

  it('is the same distance for a ratio, as a share of the two parts', () => {
    expect(keyStep('split', false, 800)).toBeCloseTo(8 / 800);
    expect(keyStep('split', true, 800)).toBeCloseTo(32 / 800);
    expect(keyStep('stack', false, 500)).toBeCloseTo(8 / 500);
  });

  it('does not divide by zero when the row has no size', () => {
    expect(keyStep('split', false, 0)).toBeGreaterThan(0);
  });
});

describe('the saved sizes', () => {
  it('keeps the known panes that are in their range', () => {
    expect(cleanSizes({ left: 300, right: 400, bottom: 200, split: 0.4, stack: 0.55 })).toEqual({
      left: 300,
      right: 400,
      bottom: 200,
      split: 0.4,
      stack: 0.55,
    });
  });

  it('drops what is out of range, not a number, or not a pane', () => {
    expect(
      cleanSizes({ left: 20, right: 99999, bottom: Number.NaN, split: '0.4', other: 100 }),
    ).toEqual({});
  });

  it('drops a value that is not an object', () => {
    expect(cleanSizes(null)).toEqual({});
    expect(cleanSizes('side')).toEqual({});
    expect(cleanSizes(12)).toEqual({});
  });

  it('writes and reads a text with a version', () => {
    const text = encodeLayout({ sizes: { left: 280, split: 0.35 }, dock: { ai: 'bottom' } });
    expect(JSON.parse(text).v).toBe(2);
    expect(decodeLayout(text)).toEqual({
      sizes: { left: 280, split: 0.35 },
      dock: { ai: 'bottom' },
    });
  });

  it('reads the sizes of version 1, which were kept by pane at its first place', () => {
    const v1 = JSON.stringify({ v: 1, sizes: { side: 280, tools: 400, panel: 200, stack: 0.4 } });
    expect(decodeLayout(v1)).toEqual({
      sizes: { left: 280, right: 400, bottom: 200, stack: 0.4 },
      dock: {},
    });
  });

  it('gives no sizes for a text that is empty, wrong, or from another version', () => {
    expect(decodeLayout(null).sizes).toEqual({});
    expect(decodeLayout('').sizes).toEqual({});
    expect(decodeLayout('{').sizes).toEqual({});
    expect(decodeLayout('{"v":3,"sizes":{"left":280}}').sizes).toEqual({});
    expect(decodeLayout('[1,2]').sizes).toEqual({});
  });

  it('has a name for the property of each pane, and a value with the right unit', () => {
    expect(sizeVar('left')).toBe('--moss-size-left');
    expect(cssValue('left', 280)).toBe('280px');
    expect(cssValue('split', 0.4)).toBe('0.4');
    expect(cssValue('stack', 0.55)).toBe('0.55');
    expect(varsOf({ right: 360, split: 0.6, stack: 0.3 })).toEqual({
      '--moss-size-right': '360px',
      '--moss-size-split': '0.6',
      '--moss-size-stack': '0.3',
    });
    expect(varsOf({})).toEqual({});
  });

  it('describes each pane with a range that makes sense', () => {
    for (const id of PANE_IDS) {
      const p = PANES[id];
      expect(p.min).toBeLessThan(p.max);
      if (p.fold !== null) expect(p.fold).toBeLessThan(p.min);
    }
  });
});

describe('the store', () => {
  it('saves a size for an IDE in a look, and reads it again', () => {
    setSize('soul', 'threadwork', 'left', 300);
    expect(sizesOf('soul', 'threadwork')).toEqual({ left: 300 });
    expect(storage.get(storageKey('soul', 'threadwork'))).toBe(
      encodeLayout(sizesOnly({ left: 300 })),
    );
  });

  it('keeps each IDE and each look apart', () => {
    setSize('soul', 'threadwork', 'left', 300);
    setSize('soul', 'tide', 'left', 240);
    setSize('gusto', 'threadwork', 'right', 420);
    expect(sizesOf('soul', 'threadwork')).toEqual({ left: 300 });
    expect(sizesOf('soul', 'tide')).toEqual({ left: 240 });
    expect(sizesOf('gusto', 'threadwork')).toEqual({ right: 420 });
    expect(sizesOf('atman', 'threadwork')).toEqual({});
    expect(layoutKey('soul', 'tide')).toBe('soul:tide');
  });

  it('adds a pane and keeps the others', () => {
    setSize('soul', 'strata', 'left', 320);
    setSize('soul', 'strata', 'bottom', 260);
    expect(sizesOf('soul', 'strata')).toEqual({ left: 320, bottom: 260 });
  });

  it('reads the sizes that the storage kept in an earlier visit', () => {
    storage.set(storageKey('zeal', 'folio'), encodeLayout(sizesOnly({ left: 300 })));
    expect(sizesOf('zeal', 'folio')).toEqual({ left: 300 });
  });

  it('forgets a size that goes back to its first value, and the whole key when it is empty', () => {
    setSize('soul', 'threadwork', 'left', 300);
    setSize('soul', 'threadwork', 'bottom', 240);
    setSize('soul', 'threadwork', 'left', null);
    expect(sizesOf('soul', 'threadwork')).toEqual({ bottom: 240 });
    setSize('soul', 'threadwork', 'bottom', null);
    expect(sizesOf('soul', 'threadwork')).toEqual({});
    expect(storage.has(storageKey('soul', 'threadwork'))).toBe(false);
  });

  it('brings all the panes of a look back to their first sizes', () => {
    setSize('gusto', 'tide', 'left', 300);
    setSize('gusto', 'tide', 'right', 400);
    resetLayout('gusto', 'tide');
    expect(sizesOf('gusto', 'tide')).toEqual({});
    expect(storage.has(storageKey('gusto', 'tide'))).toBe(false);
  });

  it('gives the same object for the same sizes, so a screen does not draw again', () => {
    setSize('soul', 'threadwork', 'left', 300);
    expect(sizesOf('soul', 'threadwork')).toBe(sizesOf('soul', 'threadwork'));
    expect(sizesOf('atman', 'strata')).toBe(sizesOf('atman', 'strata'));
  });

  it('keeps working when the storage fails', () => {
    const g = globalThis as { localStorage: { setItem: (k: string, v: string) => void } };
    const set = g.localStorage.setItem;
    g.localStorage.setItem = () => {
      throw new Error('full');
    };
    try {
      setSize('soul', 'constellation', 'bottom', 220);
      expect(sizesOf('soul', 'constellation')).toEqual({ bottom: 220 });
    } finally {
      g.localStorage.setItem = set;
    }
  });
});

describe('the store of docking and layouts', () => {
  it('keeps a pane that you moved, with the sizes, in one text', () => {
    setSize('soul', 'tide', 'left', 300);
    movePane('soul', 'tide', 'ai', 'bottom');
    expect(layoutOf('soul', 'tide')).toEqual({ sizes: { left: 300 }, dock: { ai: 'bottom' } });
    expect(decodeLayout(storage.get(storageKey('soul', 'tide')) ?? null)).toEqual({
      sizes: { left: 300 },
      dock: { ai: 'bottom' },
    });
  });

  it('brings every pane back to its first place and size on Reset', () => {
    movePane('soul', 'strata', 'side', 'right');
    resetLayout('soul', 'strata');
    expect(layoutOf('soul', 'strata')).toEqual({ sizes: {}, dock: {} });
    expect(storage.has(storageKey('soul', 'strata'))).toBe(false);
  });

  it('saves your layouts for each IDE in each look, and forgets one', () => {
    movePane('atman', 'threadwork', 'panel', 'right');
    const id = saveLayoutAs('atman', 'threadwork', 'Wide panel', { panel: true });
    expect(id).toMatch(/^mine-/);
    expect(presetsOf('atman', 'threadwork')).toHaveLength(1);
    expect(presetsOf('soul', 'threadwork')).toHaveLength(0);
    expect(storage.get(presetsKey('atman', 'threadwork'))).toContain('Wide panel');
    deleteLayout('atman', 'threadwork', id as string);
    expect(presetsOf('atman', 'threadwork')).toEqual([]);
    expect(storage.has(presetsKey('atman', 'threadwork'))).toBe(false);
  });

  it('saves nothing under an empty name', () => {
    expect(saveLayoutAs('atman', 'tide', '   ', {})).toBeNull();
  });
});
