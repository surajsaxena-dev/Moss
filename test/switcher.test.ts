/**
 * The switcher of the IDEs (⌃⌘M): its pure parts and its state. The order
 * of the targets, the keys, the beads of Bead pull, the threads of Shuttle,
 * the breath of the rail, the words of the tag, what a screen reader says,
 * the setting of its style, and a whole switch with the keys.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { IDES, ideDef } from '../src/moss/ides.ts';
import {
  openRoom,
  SWITCHER_STYLE_IDS,
  setSwitcherStyle,
  switcherStyleOf,
  useMoss,
} from '../src/moss/moss.ts';
import { useCode } from '../src/moss/store.ts';
import {
  BEAD_GAP,
  BREATH,
  beadSlots,
  breathFor,
  comesWith,
  countChips,
  fateOf,
  grownX,
  type KeyLike,
  keyMove,
  pickLabel,
  pointerStart,
  pullTo,
  releases,
  SWITCHER_STYLES,
  spokenText,
  stepIndex,
  switcherStyleName,
  threadGap,
  threadX,
  weftOf,
} from '../src/moss/switcher/model.ts';
import {
  cancelSwitch,
  commitSwitch,
  ideIndex,
  moveTo,
  openAt,
  pointAt,
  useSwitcher,
} from '../src/moss/switcher/state.ts';

const key = (k: string, o: Partial<KeyLike> = {}): KeyLike => ({
  key: k,
  code: o.code,
  ctrlKey: o.ctrlKey ?? false,
  metaKey: o.metaKey ?? false,
  altKey: o.altKey ?? false,
  shiftKey: o.shiftKey ?? false,
});
const held = (k: string, code: string, shift = false) =>
  key(k, { code, ctrlKey: true, metaKey: true, shiftKey: shift });

describe('the order of the targets', () => {
  it('steps to the next IDE, back with ⇧M, round the loop', () => {
    expect(stepIndex(0, 1, 4)).toBe(1);
    expect(stepIndex(1, 1, 4)).toBe(2);
    expect(stepIndex(3, 1, 4)).toBe(0);
    expect(stepIndex(2, -1, 4)).toBe(1);
    expect(stepIndex(0, -1, 4)).toBe(3);
  });

  it('starts from Moss Home at the first IDE (⇧M at the last)', () => {
    expect(stepIndex(-1, 1, 4)).toBe(0);
    expect(stepIndex(-1, -1, 4)).toBe(3);
    expect(stepIndex(9, 1, 4)).toBe(0);
    expect(stepIndex(0, 1, 0)).toBe(0);
  });

  it('opens with the pointer on the room in front, or on the first IDE', () => {
    expect(pointerStart(2)).toBe(2);
    expect(pointerStart(-1)).toBe(0);
  });

  it('has the four IDEs, in the order of ⌃⌘1 to 4', () => {
    expect(IDES.map((d) => d.id)).toEqual(['soul', 'atman', 'zeal', 'gusto']);
    expect(ideIndex('zeal')).toBe(2);
    expect(ideIndex('home')).toBe(-1);
    expect(ideIndex('vscode')).toBe(-1);
  });
});

describe('the keys', () => {
  it('opens and moves with ⌃⌘M, back with ⌃⌘⇧M', () => {
    expect(keyMove(held('m', 'KeyM'), false, 4)).toEqual({ do: 'step', step: 1 });
    expect(keyMove(held('m', 'KeyM'), true, 4)).toEqual({ do: 'step', step: 1 });
    expect(keyMove(held('M', 'KeyM', true), true, 4)).toEqual({ do: 'step', step: -1 });
    // Another layout of the keyboard: the key M by its letter.
    expect(keyMove(held('m', ''), false, 4)).toEqual({ do: 'step', step: 1 });
    // ⌥ is another key: nothing.
    expect(
      keyMove(key('µ', { code: 'KeyM', ctrlKey: true, metaKey: true, altKey: true }), false, 4),
    ).toBeNull();
    // ⌘M alone (or ⌃M alone) is not the switcher.
    expect(keyMove(key('m', { code: 'KeyM', metaKey: true }), false, 4)).toBeNull();
    expect(keyMove(key('m', { code: 'KeyM', ctrlKey: true }), false, 4)).toBeNull();
  });

  it('goes to an IDE at once with ⌃⌘1 to 4; ⌃⌘5 is not the switcher', () => {
    expect(keyMove(held('1', 'Digit1'), false, 4)).toEqual({ do: 'jump', index: 0 });
    expect(keyMove(held('4', 'Digit4'), true, 4)).toEqual({ do: 'jump', index: 3 });
    expect(keyMove(held('3', ''), false, 4)).toEqual({ do: 'jump', index: 2 });
    expect(keyMove(held('5', 'Digit5'), false, 4)).toBeNull();
    expect(keyMove(held('0', 'Digit0'), false, 4)).toBeNull();
    expect(keyMove(held('!', 'Digit1', true), false, 4)).toBeNull();
  });

  it('closes with Escape, also while ⌃⌘ are down', () => {
    expect(keyMove(key('Escape'), true, 4)).toEqual({ do: 'cancel' });
    expect(keyMove(key('Escape', { ctrlKey: true, metaKey: true }), true, 4)).toEqual({
      do: 'cancel',
    });
    expect(keyMove(key('Escape'), false, 4)).toBeNull();
  });

  it('moves with the arrows and Tab, and changes with Return, while it is open', () => {
    expect(keyMove(key('ArrowRight'), true, 4)).toEqual({ do: 'move', step: 1 });
    expect(keyMove(key('ArrowDown'), true, 4)).toEqual({ do: 'move', step: 1 });
    expect(keyMove(key('Tab'), true, 4)).toEqual({ do: 'move', step: 1 });
    expect(keyMove(key('ArrowLeft'), true, 4)).toEqual({ do: 'move', step: -1 });
    expect(keyMove(key('ArrowUp'), true, 4)).toEqual({ do: 'move', step: -1 });
    expect(keyMove(key('Tab', { shiftKey: true }), true, 4)).toEqual({ do: 'move', step: -1 });
    expect(keyMove(key('Enter'), true, 4)).toEqual({ do: 'commit' });
    expect(keyMove(key(' '), true, 4)).toEqual({ do: 'commit' });
    // Closed, these keys belong to the room.
    expect(keyMove(key('ArrowRight'), false, 4)).toBeNull();
    expect(keyMove(key('Enter'), false, 4)).toBeNull();
    // With ⌘, an arrow is a key of the editor.
    expect(keyMove(key('ArrowRight', { metaKey: true }), true, 4)).toBeNull();
  });

  it('changes when ⌃ or ⌘ goes up', () => {
    expect(releases({ key: 'Control', ctrlKey: false, metaKey: true })).toBe(true);
    expect(releases({ key: 'Meta', ctrlKey: true, metaKey: false })).toBe(true);
    expect(releases({ key: 'Shift', ctrlKey: true, metaKey: true })).toBe(false);
    expect(releases({ key: 'm', ctrlKey: true, metaKey: true })).toBe(false);
    expect(releases({ key: 'm', ctrlKey: false, metaKey: true })).toBe(true);
  });
});

describe('the beads of Bead pull', () => {
  it('puts the bead before the knot on the left and the next ones on the right', () => {
    // Atman in the knot: Soul on the left, Zeal and Gusto on the right (as in the picture).
    expect(beadSlots(1, 4)).toEqual([-1, 0, 1, 2]);
    // Soul in the knot (over Zeal): Gusto on the left, Atman and Zeal on the right.
    expect(beadSlots(0, 4)).toEqual([0, 1, 2, -1]);
    expect(beadSlots(2, 4)).toEqual([2, -1, 0, 1]);
    expect(beadSlots(3, 4)).toEqual([1, 2, -1, 0]);
  });

  it('pulls one bead into the knot; the bead that leaves comes back on the other side', () => {
    const p = pullTo(beadSlots(0, 4), 1);
    expect(p.slots).toEqual([-1, 0, 1, 2]);
    expect(p.shift).toBe(-1);
    expect(p.ms).toBe(440);
    // Gusto leaves on the left and comes back on the right.
    expect(p.wraps).toEqual([false, false, false, true]);
    const q = pullTo(p.slots, 2);
    expect(q.slots).toEqual([2, -1, 0, 1]);
    expect(q.wraps).toEqual([true, false, false, false]);
  });

  it('pulls back with ⇧M, and pulls longer for two beads', () => {
    const back = pullTo(beadSlots(1, 4), 0);
    expect(back.shift).toBe(1);
    expect(back.wraps).toEqual([false, false, false, true]);
    const two = pullTo(beadSlots(0, 4), 2);
    expect(two.shift).toBe(-2);
    expect(two.ms).toBe(560);
    expect(two.slots).toEqual([2, -1, 0, 1]);
  });

  it('keeps the beads 172 px apart', () => {
    expect(BEAD_GAP).toBe(172);
  });
});

describe('the threads of Shuttle', () => {
  it('spaces the threads 200 px apart, less in a narrow window', () => {
    expect(threadGap(1600)).toBe(200);
    expect(threadGap(1262)).toBe(200);
    expect(threadGap(900)).toBe(153);
    expect(threadGap(600)).toBe(120);
    expect([0, 1, 2, 3].map((i) => threadX(i, 4, 200))).toEqual([-300, -100, 100, 300]);
  });

  it('draws the weft from the thread of the room in front to the target', () => {
    expect(weftOf(0, 1, 4, 200)).toEqual({ left: -300, width: 200 });
    expect(weftOf(2, 0, 4, 200)).toEqual({ left: -300, width: 400 });
    // At the room in front, or over Moss Home: no weft.
    expect(weftOf(1, 1, 4, 200)).toEqual({ left: -100, width: 0 });
    expect(weftOf(-1, 3, 4, 200)).toEqual({ left: 300, width: 0 });
  });
});

describe('the breath of the rail', () => {
  it('grows the rail less in a narrow top bar, so it covers nothing next to it', () => {
    // A wide top bar: the full breath.
    expect(breathFor(400, 800, 300, 1300)).toBe(BREATH);
    // 214 px free on each side of the middle: 428 px for a rail of 388 px.
    expect(breathFor(388, 623, 399, 847)).toBe(1.103);
    // No room at all: the rail does not grow, and never shrinks.
    expect(breathFor(400, 800, 640, 960)).toBe(1);
    expect(breathFor(0, 800, 0, 1600)).toBe(BREATH);
  });

  it('grows the rail from the middle of its top edge', () => {
    expect(BREATH).toBe(1.14);
    expect(grownX(800, 800)).toBe(800);
    expect(grownX(800, 900)).toBeCloseTo(914);
    expect(grownX(800, 700)).toBeCloseTo(686);
  });
});

describe('the words of the tag', () => {
  const soul = ideDef('soul');
  const zeal = ideDef('zeal');
  const atman = ideDef('atman');
  const file = (path: string) => ({ path, binary: false, error: null });

  it('takes a file of code to another IDE of code', () => {
    expect(fateOf({ here: soul, target: atman, front: file('api/session.ts') })).toEqual({
      cap: 'Comes with you',
      file: 'session.ts',
      stays: false,
    });
  });

  it('keeps a notebook in Zeal, and a file of code out of Zeal', () => {
    expect(fateOf({ here: zeal, target: soul, front: file('notebooks/ledger.ipynb') })).toEqual({
      cap: 'Stays in Zeal',
      file: 'ledger.ipynb',
      stays: true,
    });
    expect(fateOf({ here: soul, target: zeal, front: file('api/session.ts') })).toEqual({
      cap: 'Stays in Soul',
      file: 'session.ts',
      stays: true,
    });
  });

  it('says "In front" for the room in front', () => {
    expect(fateOf({ here: soul, target: soul, front: file('api/session.ts') }).cap).toBe(
      'In front',
    );
  });

  it('has no file over Moss Home, and none when nothing is open', () => {
    expect(fateOf({ here: null, target: soul, front: file('api/session.ts') })).toEqual({
      cap: 'Comes with you',
      file: null,
      stays: false,
    });
    expect(fateOf({ here: soul, target: atman, front: null }).file).toBeNull();
  });

  it('keeps a file that did not load where it is', () => {
    const bad = { path: 'logo.png', binary: true, error: null };
    expect(fateOf({ here: soul, target: atman, front: bad }).stays).toBe(true);
    expect(comesWith({ path: 'a.ts', binary: false, error: 'gone' }, 'workbench')).toBe(false);
    expect(comesWith(file('a.ts'), 'science')).toBe(true);
  });

  it('shows real counts only, never a zero', () => {
    expect(countChips({ files: 0, terms: 0, kernels: 0 }, 'Atman')).toEqual([]);
    const chips = countChips({ files: 2, terms: 1, kernels: 3 }, 'Atman');
    expect(chips.map((c) => [c.id, c.n])).toEqual([
      ['files', 2],
      ['term', 1],
      ['kernel', 3],
    ]);
    expect(chips.map((c) => c.title)).toEqual([
      '2 files open in Atman',
      '1 terminal runs: it stays',
      '3 kernels run: they stay',
    ]);
    expect(countChips({ files: 1, terms: 2, kernels: 1 }, 'Zeal').map((c) => c.title)).toEqual([
      '1 file open in Zeal',
      '2 terminals run: they stay',
      '1 kernel runs: it stays',
    ]);
  });

  it('tells a screen reader the target, its way, the file and its key', () => {
    const f = fateOf({ here: soul, target: atman, front: file('api/session.ts') });
    expect(spokenText(atman, 1, f)).toBe(
      'Atman. Run a line, see the result. session.ts: comes with you. Control-Command-2.',
    );
    const stays = fateOf({ here: soul, target: zeal, front: file('api/session.ts') });
    expect(spokenText(zeal, 2, stays)).toBe(
      'Zeal. Code, notes and charts on one page. session.ts: stays in Soul. Control-Command-3.',
    );
    const none = fateOf({ here: null, target: soul, front: null });
    expect(spokenText(soul, 0, none)).toBe(
      'Soul. Code in any language. No file open. Control-Command-1.',
    );
    expect(pickLabel(zeal, 2, { here: true, fits: true })).toBe(
      'Zeal: Code, notes and charts on one page, in front, fits this repo. Control-Command-3.',
    );
  });
});

describe('the style of the switcher, a setting of Moss', () => {
  afterEach(() => setSwitcherStyle('bead-pull'));

  it('is Bead pull for a new person, and keeps the choice; an unknown id changes nothing', () => {
    expect(useMoss.getState().switcher).toBeNull();
    expect(switcherStyleOf()).toBe('bead-pull');
    setSwitcherStyle('shuttle');
    expect(switcherStyleOf()).toBe('shuttle');
    setSwitcherStyle('compass');
    expect(switcherStyleOf()).toBe('shuttle');
    setSwitcherStyle('rail-breath');
    expect(switcherStyleOf()).toBe('rail-breath');
  });

  it('names each style for the palette', () => {
    expect(SWITCHER_STYLES.map((s) => s.id)).toEqual([...SWITCHER_STYLE_IDS]);
    expect(SWITCHER_STYLES.map((s) => s.name)).toEqual(['Bead pull', 'Shuttle', 'Rail breath']);
    expect(switcherStyleName('rail-breath')).toBe('Rail breath');
  });
});

describe('a switch', () => {
  afterEach(() => {
    cancelSwitch();
    openRoom('home');
  });

  it('opens on the next IDE, moves, and changes when the keys go up', () => {
    openRoom('soul');
    openAt(stepIndex(ideIndex('soul'), 1, 4), 1, 'keys');
    let s = useSwitcher.getState();
    expect(s.open).toBe(true);
    expect(s.index).toBe(1);
    expect(s.from).toBe('soul');
    // The pill of Rail breath starts at the room in front.
    expect(s.pill).toBe(0);
    moveTo(2, 1);
    moveTo(1, -1);
    // A target that is not an IDE changes nothing.
    moveTo(7, 1);
    expect(useSwitcher.getState().index).toBe(1);
    commitSwitch();
    s = useSwitcher.getState();
    expect(s.open).toBe(false);
    expect(s.ended).toBe('commit');
    expect(useMoss.getState().room).toBe('atman');
  });

  it('changes the room before the tabs of the IDE come back', () => {
    openRoom('zeal');
    const rooms: string[] = [];
    const stop = useCode.subscribe(() => rooms.push(useMoss.getState().room));
    openRoom('gusto');
    stop();
    // Each change of the tabs sees Gusto, never Zeal: no wrong "Keep it in Zeal".
    expect(rooms.length).toBeGreaterThan(0);
    expect(new Set(rooms)).toEqual(new Set(['gusto']));
  });

  it('changes nothing with Escape', () => {
    openRoom('soul');
    openAt(1, 1, 'keys');
    cancelSwitch();
    expect(useSwitcher.getState().ended).toBe('cancel');
    expect(useMoss.getState().room).toBe('soul');
  });

  it('goes from Moss Home to Soul with M', () => {
    openRoom('home');
    openAt(stepIndex(ideIndex('home'), 1, 4), 1, 'keys');
    expect(useSwitcher.getState().index).toBe(0);
    expect(useSwitcher.getState().pill).toBe(0);
    commitSwitch();
    expect(useMoss.getState().room).toBe('soul');
  });

  it('goes to an IDE at once while it is open (⌃⌘3)', () => {
    openRoom('soul');
    openAt(1, 1, 'keys');
    commitSwitch(2);
    expect(useMoss.getState().room).toBe('zeal');
  });

  it('moves the target only with a pointer that moves, and not while the thread slides', () => {
    openRoom('soul');
    openAt(1, 0, 'pointer');
    pointAt(3, { clientX: 10, clientY: 20 });
    expect(useSwitcher.getState().index).toBe(3);
    moveTo(1, 0);
    // The same place: a bead slid under a still pointer.
    pointAt(2, { clientX: 10, clientY: 20 });
    expect(useSwitcher.getState().index).toBe(1);
    pointAt(2, { clientX: 11, clientY: 20 }, true);
    expect(useSwitcher.getState().index).toBe(1);
    pointAt(2, { clientX: 12, clientY: 20 });
    expect(useSwitcher.getState().index).toBe(2);
  });
});
