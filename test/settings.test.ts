/**
 * Settings ("Specimen", moss/settings/): the model of the sheet.
 *
 * - The rows are one list of data, in the groups of the sheet, and their
 *   options come from the real lists of Moss (the start screens, the layouts
 *   of Home, the switcher, the light and its colors, the finish, the looks
 *   and the color themes of each IDE, Pulse on the rail).
 * - A choice applies at once; Undo takes the last change back (a stack);
 *   "Back to the defaults" is one change that one Undo takes back. The line
 *   of a change says what changed.
 * - The finish of Moss: as the system is (the first choice), Dark or Pastel;
 *   the colors "auto" of each IDE follow it.
 * - The state of a visit: open and close, the dashed ring of the old
 *   choice, a change of room closes Settings; and the keys.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

// A new finish fades the editors into their colors: that reads the window (reduce motion).
vi.hoisted(() => {
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
  };
});

import { IDES, ideDef } from '../src/moss/ides.ts';
import { LIGHT_COLOR_NAMES, LIGHT_STYLE_NAMES } from '../src/moss/light.ts';
import { looksOf } from '../src/moss/looks.ts';
import {
  AT_START_IDS,
  AT_START_NAMES,
  FINISH_IDS,
  finishOf,
  gitGraphOf,
  HOME_LAYOUT_IDS,
  LIGHT_COLOR_IDS,
  LIGHT_STYLE_IDS,
  lookOf,
  openRoom,
  prefsOf,
  pulseOnRailOf,
  START_STYLE_IDS,
  START_STYLE_NAMES,
  SWITCHER_STYLE_IDS,
  setFinish,
  setLook,
  setPulseOnRail,
  setTheme,
  themeChoiceOf,
  themeOf,
  useMoss,
} from '../src/moss/moss.ts';
import { hasFig } from '../src/moss/settings/figs.tsx';
import { settingsKey } from '../src/moss/settings/keys.ts';
import {
  allRows,
  applyChoice,
  applyDefaults,
  countOf,
  defaultsText,
  figOf,
  GROUPS,
  ideRows,
  lineOf,
  nameOf,
  prefRowsOf,
  ROWS,
  rowOf,
  rowsOf,
  sentenceOf,
  themesFor,
  undoChange,
} from '../src/moss/settings/model.ts';
import {
  closeSettings,
  openSettings,
  toggleSheet,
  useSettings,
} from '../src/moss/settings/state.ts';
import { backToDefaults, choose, undo } from '../src/moss/settings/store.ts';
import { SWITCHER_STYLES } from '../src/moss/switcher/model.ts';
import { NAMED_THEME_IDS } from '../src/moss/themes.ts';
import { HOME_LAYOUTS } from '../src/moss/thread/homeLayouts.tsx';
import { useThemeStore } from '../src/theme.ts';

const ids = (rowId: string) =>
  rowOf(rowId)
    ?.choices()
    .map((c) => c.id);
const names = (rowId: string) =>
  rowOf(rowId)
    ?.choices()
    .map((c) => c.name);

/** Every row back to its first value, and Settings closed, after each test. */
afterEach(() => {
  applyDefaults();
  closeSettings();
  useThemeStore.setState({ theme: 'midnight' });
});

describe('the rows of the sheet', () => {
  it('are one list, in three groups, in the order of the sheet', () => {
    expect(GROUPS.map((g) => g.name)).toEqual(['When Moss opens', 'Moving between rooms', 'Looks']);
    expect(ROWS.map((r) => r.id)).toEqual([
      'at-start',
      'start-screen',
      'home-layout',
      'switcher',
      'light',
      'light-colors',
      'pulse-rail',
      'fit',
      'finish',
      'git-graph',
      'pulse-request',
      'pulse-tries',
      'pulse-set',
    ]);
    expect(rowsOf('opens').map((r) => r.name)).toEqual(['At start', 'Start screen', 'Home']);
    expect(rowsOf('rooms').map((r) => r.name)).toEqual([
      'Switcher',
      'Light',
      'Light colors',
      'Show Pulse in the bottom bar',
      'Open each file in the IDE that fits',
    ]);
    expect(rowsOf('looks').map((r) => r.name)).toEqual([
      'Finish',
      'Git graph',
      'Pulse request',
      'Pulse tries',
      'Pulse set',
    ]);
    // The captions count the choices: the Looks are the finish, the Git graph and each IDE.
    expect(countOf('opens')).toBe(3);
    expect(countOf('rooms')).toBe(5);
    // The finish, the Git graph, the three layouts of Pulse, and each IDE.
    expect(countOf('looks')).toBe(5 + IDES.length);
    // Each row of the sheet says what it does.
    for (const r of ROWS) expect(r.note.length).toBeGreaterThan(5);
  });

  it('has the three looks of the Git graph, Braid first', () => {
    expect(ids('git-graph')).toEqual(['braid', 'tideline', 'pleats']);
    expect(names('git-graph')).toEqual(['Braid', 'Tideline', 'Pleats']);
    const row = ROWS.find((r) => r.id === 'git-graph');
    expect(row?.now()).toBe('braid');
    row?.set('pleats');
    expect(row?.now()).toBe('pleats');
    expect(gitGraphOf()).toBe('pleats');
    // An unknown id changes nothing.
    row?.set('nonsense');
    expect(row?.now()).toBe('pleats');
    row?.set('braid');
    for (const id of ids('git-graph') ?? []) expect(hasFig(id), id).toBe(true);
  });

  it('draws each option of each row that shows pictures', () => {
    // A row with the kind "drawn" shows a picture for each option; the sheet must find it (figOf).
    const state = useMoss.getState();
    for (const row of ROWS.filter((r) => r.kind === 'drawn'))
      for (const o of row.choices()) {
        const fig = figOf(row.id, o.id, state, 'soul');
        expect(fig, `${row.id}/${o.id}`).not.toBeNull();
        expect(hasFig(fig?.id ?? ''), `${row.id}/${o.id}`).toBe(true);
      }
  });

  it('takes the options from the real lists of Moss', () => {
    expect(ids('at-start')).toEqual([...AT_START_IDS]);
    expect(names('at-start')).toEqual(AT_START_IDS.map((id) => AT_START_NAMES[id]));
    expect(ids('start-screen')).toEqual([...START_STYLE_IDS]);
    expect(names('start-screen')).toEqual(START_STYLE_IDS.map((id) => START_STYLE_NAMES[id]));
    expect(ids('home-layout')).toEqual([...HOME_LAYOUT_IDS]);
    expect(names('home-layout')).toEqual(HOME_LAYOUTS.map((l) => l.name));
    expect(ids('switcher')).toEqual([...SWITCHER_STYLE_IDS]);
    expect(names('switcher')).toEqual(SWITCHER_STYLES.map((st) => st.name));
    expect(ids('light')).toEqual([...LIGHT_STYLE_IDS]);
    expect(names('light')).toEqual(LIGHT_STYLE_IDS.map((id) => LIGHT_STYLE_NAMES[id]));
    expect(ids('light-colors')).toEqual([...LIGHT_COLOR_IDS]);
    expect(names('light-colors')).toEqual([
      'By room',
      'Pearl',
      'Daybreak',
      'Lagoon',
      'Nightfall',
      'Frost',
    ]);
    expect(names('light-colors')).toEqual(LIGHT_COLOR_IDS.map((id) => LIGHT_COLOR_NAMES[id]));
    // Dark and Pastel first; "Follow the system" (the default) is the two of them.
    expect(ids('finish')).toEqual(['dark', 'pastel', 'system']);
    expect([...(ids('finish') ?? [])].sort()).toEqual([...FINISH_IDS].sort());
    expect(ids('pulse-rail')).toEqual(['on', 'off']);
    expect(ids('fit')).toEqual(['on', 'off']);
    // Each option says in a line what it does (the margin shows it).
    for (const r of ROWS) for (const c of r.choices()) expect(c.idea.length).toBeGreaterThan(5);
  });

  it('shows the defaults for a new person, and names them', () => {
    for (const r of allRows()) expect(r.now(), r.id).toBe(r.first());
    expect(ROWS.map((r) => nameOf(r, r.first()))).toEqual([
      'Show the start screen',
      'Sentence',
      'Stage',
      'Bead pull',
      'Bevel',
      'By room',
      'On',
      'On',
      'Follow the system',
      'Braid',
      'Capsule',
      'Dialogue',
      'Relay',
    ]);
    expect(defaultsText()).toBe(
      'Sentence, Stage, Bead pull, Bevel by room. Each IDE in Threadwork, its colors Auto.',
    );
  });

  it('has a look and colors for each IDE, from looks.ts and themes.ts', () => {
    expect(ideRows().map((r) => r.id)).toEqual(
      IDES.flatMap((d) => [`look.${d.id}`, `colors.${d.id}`]),
    );
    for (const d of IDES) {
      const family = d.engine === 'notebook' ? 'notebook' : 'code';
      expect(ids(`look.${d.id}`)).toEqual(looksOf(family).map((l) => l.id));
      expect(ids(`look.${d.id}`)?.[0]).toBe('threadwork');
      // Auto, its Dark, its Pastel and the eight named themes.
      expect(ids(`colors.${d.id}`)).toEqual(themesFor(d.id));
      expect(themesFor(d.id)).toEqual([
        'auto',
        `${d.id}-dark`,
        `${d.id}-pastel`,
        ...NAMED_THEME_IDS,
      ]);
      expect(names(`colors.${d.id}`)?.slice(0, 4)).toEqual(['Auto', 'Dark', 'Pastel', 'Grove']);
      expect(rowOf(`colors.${d.id}`)?.first()).toBe(ideDef(d.id).theme);
    }
    expect(ids('look.zeal')).toEqual(['threadwork', 'folio', 'loom', 'lens']);
    expect(ids('look.soul')).toEqual(['threadwork', 'tide', 'strata', 'constellation']);
  });

  it('shows the settings of the look of an IDE that work in it', () => {
    const keys = (ide: string) => prefRowsOf(ide).map((r) => r.id.split('.')[2]);
    // Atman in Threadwork: its console, the river, the orbit map, the side view, and the caret.
    expect(keys('atman')).toEqual([
      'consoleView',
      'river',
      'orbit',
      'pinSide',
      'paletteAtCaret',
      'caretTag',
    ]);
    // In Tide the values have their two views, and the controls can stay.
    setLook('atman', 'tide');
    expect(keys('atman')).toContain('varView');
    expect(keys('atman')).toContain('keepControls');
    // A notebook has only what works in it.
    expect(keys('zeal')).toEqual(['paletteAtCaret']);
    // A setting reads and sets the settings of the look of now.
    const river = rowOf('pref.atman.river');
    expect(river?.now()).toBe(prefsOf('atman').river ? 'on' : 'off');
    river?.set(river.now() === 'on' ? 'off' : 'on');
    expect(river?.now()).toBe(prefsOf('atman').river ? 'on' : 'off');
    // Plain words, never the name of a tool of another product.
    expect(prefRowsOf('atman').map((r) => r.name)).toContain('The values');
  });

  it('has the row of Pulse on the rail, with the functions of moss.ts', () => {
    const row = rowOf('pulse-rail');
    expect(row?.group).toBe('rooms');
    expect(row?.kind).toBe('switch');
    expect(row?.hue).toBe('pulse');
    expect(row?.now()).toBe('on');
    expect(pulseOnRailOf()).toBe(true);
    setPulseOnRail(false);
    expect(row?.now()).toBe('off');
    row?.set('on');
    expect(pulseOnRailOf()).toBe(true);
    row?.set('maybe');
    expect(pulseOnRailOf()).toBe(true);
  });
});

describe('a change and its Undo', () => {
  it('applies a choice at once, and nothing for the same or an unknown value', () => {
    const c = applyChoice('start-screen', 'ledger');
    expect(c).toEqual({
      steps: [{ row: 'start-screen', before: 'sentence', after: 'ledger' }],
      reset: false,
    });
    expect(rowOf('start-screen')?.now()).toBe('ledger');
    expect(applyChoice('start-screen', 'ledger')).toBeNull();
    expect(applyChoice('start-screen', 'scroll')).toBeNull();
    expect(applyChoice('no-such-row', 'x')).toBeNull();
    expect(rowOf('start-screen')?.now()).toBe('ledger');
    if (c) undoChange(c);
    expect(rowOf('start-screen')?.now()).toBe('sentence');
  });

  it('says what changed in one quiet line', () => {
    const colors = applyChoice('colors.atman', 'basalt');
    expect(colors && sentenceOf(colors)).toBe('Atman colors: Basalt, were Auto.');
    expect(colors && lineOf(colors)).toEqual({
      what: 'Atman colors',
      now: 'Basalt',
      tail: ', were Auto.',
    });
    const start = applyChoice('start-screen', 'threads');
    expect(start && sentenceOf(start)).toBe('Start screen: Threads, was Sentence.');
    const rail = applyChoice('pulse-rail', 'off');
    expect(rail && sentenceOf(rail)).toBe('Pulse in the bottom bar: Off, was On.');
    const look = applyChoice('look.zeal', 'loom');
    expect(look && sentenceOf(look)).toBe('Zeal look: Loom, was Threadwork.');
  });

  it('keeps a stack: Undo takes back the last change first', () => {
    openSettings();
    choose('light', 'lamp');
    choose('light', 'corners');
    choose('colors.gusto', 'tarn');
    expect(useSettings.getState().done).toHaveLength(3);
    // The old choice of each row keeps its dashed ring: the value before its first change.
    expect(useSettings.getState().was).toEqual({ light: 'bevel', 'colors.gusto': 'auto' });
    expect(undo()).toBe(true);
    expect(themeChoiceOf('gusto')).toBe('auto');
    expect(rowOf('light')?.now()).toBe('corners');
    expect(undo()).toBe(true);
    expect(rowOf('light')?.now()).toBe('lamp');
    expect(undo()).toBe(true);
    expect(rowOf('light')?.now()).toBe('bevel');
    expect(undo()).toBe(false);
    // A choice of the same value is no change.
    choose('switcher', 'bead-pull');
    expect(useSettings.getState().done).toHaveLength(0);
  });

  it('takes every choice back to the defaults as one change, and one Undo takes it back', () => {
    openSettings();
    choose('home-layout', 'weave');
    choose('finish', 'pastel');
    choose('look.atman', 'strata');
    choose('pref.atman.consoleView', 'log');
    setTheme('soul', 'grove');
    setPulseOnRail(false);
    expect(lookOf('atman')).toBe('strata');
    // Strata starts with the console as a stack; "log" is a change of its settings.
    expect(prefsOf('atman').consoleView).toBe('log');
    backToDefaults();
    const done = useSettings.getState().done;
    expect(done).toHaveLength(5);
    const reset = done[done.length - 1];
    expect(reset?.reset).toBe(true);
    for (const r of allRows()) expect(r.now(), r.id).toBe(r.first());
    expect(reset && sentenceOf(reset)).toBe(
      `Back to the defaults: ${reset?.steps.length} choices changed.`,
    );
    // One Undo: every value of before, the settings of the look of Strata too.
    undo();
    expect(rowOf('home-layout')?.now()).toBe('weave');
    expect(finishOf()).toBe('pastel');
    expect(lookOf('atman')).toBe('strata');
    expect(prefsOf('atman').consoleView).toBe('log');
    expect(themeChoiceOf('soul')).toBe('grove');
    expect(pulseOnRailOf()).toBe(false);
    // Nothing to reset: no change.
    applyDefaults();
    expect(applyDefaults()).toBeNull();
  });
});

describe('the finish of Moss', () => {
  it('follows the system at first, and the colors "auto" of each IDE follow the finish', () => {
    expect(finishOf()).toBe('system');
    expect(useMoss.getState().desktop).toBe('dark');
    expect(themeOf('soul')).toBe('soul-dark');
    setFinish('pastel');
    expect(finishOf()).toBe('pastel');
    expect(useMoss.getState().desktop).toBe('pastel');
    expect(themeOf('soul')).toBe('soul-pastel');
    expect(themeOf('zeal')).toBe('zeal-pastel');
    // A theme that you chose for an IDE stays.
    setTheme('gusto', 'tarn');
    expect(themeOf('gusto')).toBe('tarn');
    // A change of the desktop does not change a finish that you chose.
    useThemeStore.setState({ theme: 'midnight' });
    expect(useMoss.getState().desktop).toBe('pastel');
    setFinish('dark');
    expect(themeOf('atman')).toBe('atman-dark');
    // An unknown finish changes nothing.
    setFinish('sepia');
    expect(finishOf()).toBe('dark');
  });

  it('as the system: Dark or Pastel, as macOS is, whatever the desktop is', () => {
    const mac = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'pastel';
    setFinish('system');
    expect(useMoss.getState().desktop).toBe(mac);
    expect(themeOf('atman')).toBe(`atman-${mac}`);
    useThemeStore.setState({ theme: mac === 'pastel' ? 'midnight' : 'pastel' });
    expect(useMoss.getState().desktop).toBe(mac);
    expect(rowOf('finish')?.now()).toBe('system');
  });
});

describe('a visit of Settings', () => {
  it('opens over the room, and a change of the room closes it with its stack', () => {
    openRoom('soul');
    openSettings();
    expect(useSettings.getState().open).toBe(true);
    choose('switcher', 'shuttle');
    toggleSheet('atman');
    expect(useSettings.getState().sheet).toBe('atman');
    toggleSheet('atman');
    expect(useSettings.getState().sheet).toBeNull();
    // The room stays the room before: Settings shows over it.
    expect(useMoss.getState().room).toBe('soul');
    openRoom('home');
    expect(useSettings.getState()).toMatchObject({ open: false, done: [], was: {}, sheet: null });
    // The choice stays; only its Undo ends with the visit.
    expect(rowOf('switcher')?.now()).toBe('shuttle');
  });

  it('opens with ⌘, and, while it shows, goes back with Esc and undoes with ⌘Z', () => {
    const k = (
      key: string,
      more: Partial<{
        metaKey: boolean;
        ctrlKey: boolean;
        altKey: boolean;
        shiftKey: boolean;
      }> = {},
    ) => ({
      key,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      ...more,
    });
    expect(settingsKey(k(',', { metaKey: true }), false)).toBe('open');
    expect(settingsKey(k(',', { metaKey: true }), true)).toBeNull();
    expect(settingsKey(k(',', { metaKey: true, shiftKey: true }), false)).toBeNull();
    expect(settingsKey(k(',', { ctrlKey: true }), false)).toBeNull();
    expect(settingsKey(k('Escape'), true)).toBe('close');
    expect(settingsKey(k('Escape'), false)).toBeNull();
    expect(settingsKey(k('z', { metaKey: true }), true)).toBe('undo');
    expect(settingsKey(k('z', { metaKey: true }), false)).toBeNull();
    expect(settingsKey(k('z', { metaKey: true, shiftKey: true }), true)).toBeNull();
    expect(settingsKey(k('z'), true)).toBeNull();
  });
});
