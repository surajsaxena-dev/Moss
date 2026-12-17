/** The pins of the side view: their rules (src/moss/pins/model.ts) and their store (store.ts). */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const kept = new Map<string, string>();
vi.hoisted(() => {
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
    innerWidth: 1440,
    innerHeight: 900,
  };
});
vi.stubGlobal('localStorage', {
  getItem: (k: string) => kept.get(k) ?? null,
  setItem: (k: string, v: string) => void kept.set(k, v),
  removeItem: (k: string) => void kept.delete(k),
});

const { decodePins, FIRST_PINS, moved, ROW_MIN, resized, rowsOf, tracksOf } = await import(
  '../src/moss/pins/model.ts'
);
const {
  dropGuest,
  moveRow,
  rowsNow,
  setHeights,
  setRowOpen,
  showSide,
  togglePin,
  toggleSide,
  usePins,
} = await import('../src/moss/pins/store.ts');
const { useCode } = await import('../src/moss/store.ts');

const all = () => true;
const noOwn = (id: string) => id !== 'own';
const ids = (rows: ReadonlyArray<{ id: string }>) => rows.map((r) => r.id).join(' ');
const openIds = () => ids(rowsNow().filter((r) => r.open));

beforeEach(() => {
  kept.clear();
  usePins.setState({ pins: FIRST_PINS, guest: null, own: false });
  useCode.setState({ sidebar: true, side: 'files', ide: 'soul' });
});

describe('the rows', () => {
  it('shows the pins that fit, then the view that is open without a pin', () => {
    expect(ids(rowsOf(FIRST_PINS, 'files', noOwn))).toBe('files open scm timeline');
    expect(ids(rowsOf(FIRST_PINS, 'files', all))).toBe('files own open scm timeline');
    const rows = rowsOf(FIRST_PINS, 'search', noOwn);
    expect(ids(rows)).toBe('files open scm timeline search');
    expect(rows.at(-1)).toMatchObject({ pinned: false, open: true });
  });

  it('with nothing pinned, shows one view at a time', () => {
    expect(ids(rowsOf([], 'files', noOwn))).toBe('files');
    expect(ids(rowsOf([], 'search', noOwn))).toBe('search');
  });

  it('moves a pin past the pins of another IDE, which keep their places', () => {
    const pins = moved(FIRST_PINS, 'timeline', 0, noOwn);
    expect(ids(pins.filter((p) => noOwn(p.id)))).toBe('timeline files open scm');
    expect(pins.map((p) => p.id).indexOf('own')).toBe(1);
    expect(ids(moved(FIRST_PINS, 'files', 99, noOwn).filter((p) => noOwn(p.id)))).toBe(
      'open scm timeline files',
    );
    expect(ids(moved(FIRST_PINS, 'search', 0, noOwn))).toBe(ids(FIRST_PINS));
  });

  it('gives a short list the height that it needs, until you size a row', () => {
    const open = (...names: string[]) =>
      rowsOf(
        FIRST_PINS.map((p) => ({ ...p, open: names.includes(p.id) })),
        'files',
        noOwn,
      );
    expect(tracksOf(open('files', 'scm'))).toBe('minmax(116px, 440fr) 26px fit-content(60%) 26px');
    // With no files open, the last list takes the rest.
    expect(tracksOf(open('open', 'scm'))).toBe('26px fit-content(35%) minmax(116px, 320fr) 26px');
    const yours = open('files', 'scm').map((r) => (r.id === 'scm' ? { ...r, size: 90 } : r));
    expect(tracksOf(yours)).toBe('minmax(116px, 440fr) 26px minmax(90px, 90fr) 26px');
    expect(tracksOf(open('files', 'scm'), [300, 26, 200, 26])).toBe(
      'minmax(116px, 300fr) 26px minmax(116px, 200fr) 26px',
    );
  });

  it('gives the height to the next open row, and never less than the smallest height', () => {
    const rows = rowsOf(
      FIRST_PINS.map((p) => ({ ...p, open: p.id === 'files' || p.id === 'scm' })),
      'files',
      noOwn,
    );
    const now = [500, 32, 300, 32];
    expect(resized(rows, now, 0, -100)).toEqual([400, 32, 400, 32]);
    expect(resized(rows, now, 0, 900)).toEqual([800 - ROW_MIN, 32, ROW_MIN, 32]);
    expect(resized(rows, now, 0, -900)).toEqual([ROW_MIN, 32, 800 - ROW_MIN, 32]);
    // Nothing open under it: nothing to share.
    expect(resized(rows, now, 2, 50)).toEqual(now);
  });

  it('reads the saved pins, and leaves out what it does not know', () => {
    expect(decodePins(null)).toBeNull();
    expect(decodePins('no json')).toBeNull();
    expect(decodePins('{"a":1}')).toBeNull();
    const pins = decodePins(
      '[{"id":"scm","open":true,"size":90},{"id":"rocket"},null,{"id":"scm"},{"id":"files","size":"x"}]',
    );
    expect(pins).toEqual([
      { id: 'scm', open: true, size: 90 },
      { id: 'files', open: false, size: 440 },
      { id: 'own', open: true, size: 300 },
    ]);
  });
});

describe('the views', () => {
  it('keeps the files when you open another view', () => {
    showSide('search');
    expect(openIds()).toBe('files search');
    showSide('problems');
    expect(openIds()).toBe('files problems');
    showSide('scm');
    expect(openIds()).toBe('files scm problems');
  });

  it('puts a view away on a second click, and the files stay', () => {
    toggleSide('search');
    toggleSide('search');
    expect(openIds()).toBe('files');
    toggleSide('scm');
    toggleSide('scm');
    expect(openIds()).toBe('files');
    expect(useCode.getState().sidebar).toBe(true);
  });

  it('closes the side view with its last open row, and brings it back as it was', () => {
    toggleSide('files');
    expect(useCode.getState().sidebar).toBe(false);
    toggleSide('files');
    expect(useCode.getState().sidebar).toBe(true);
    expect(openIds()).toBe('files');
  });

  it('opens a folded pin that you ask for again', () => {
    showSide('scm');
    setRowOpen('scm', false);
    showSide('scm');
    expect(openIds()).toBe('files scm');
  });

  it('pins the guest where it stands, and an open view stays when you take its pin off', () => {
    showSide('search');
    togglePin('search');
    expect(ids(rowsNow())).toBe('files open scm timeline search');
    expect(rowsNow().at(-1)?.pinned).toBe(true);
    togglePin('files');
    expect(ids(rowsNow())).toBe('open scm timeline search files');
    showSide('problems');
    expect(ids(rowsNow())).toBe('open scm timeline search problems');
  });

  it('takes a folded pin away at once', () => {
    togglePin('timeline');
    expect(ids(rowsNow())).toBe('files open scm');
    togglePin('open');
    togglePin('scm');
    setRowOpen('files', false);
    togglePin('files');
    // The last one: the side view shows one view at a time again.
    expect(ids(rowsNow())).toBe('files');
    dropGuest();
    expect(useCode.getState().sidebar).toBe(false);
  });

  it('keeps the order, the folds and the heights for the next start', () => {
    moveRow('scm', 0);
    setRowOpen('scm', true);
    const rows = rowsNow();
    setHeights(
      rows,
      rows.map((r) => (r.id === 'scm' ? 222 : 333)),
    );
    const saved = decodePins(kept.get('rumi.moss.pins') ?? null) ?? [];
    expect(ids(saved.filter((p) => p.id !== 'own'))).toBe('scm files open timeline');
    expect(saved[0]).toEqual({ id: 'scm', open: true, size: 222 });
    // A folded row keeps its own height.
    expect(saved.find((p) => p.id === 'open')?.size).toBe(150);
  });
});
