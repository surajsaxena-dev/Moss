/**
 * Settings ("Specimen"): every choice of Moss on one ruled sheet. This is its
 * model, with no React in it.
 *
 * - The rows are data, in one list (ROWS): each row names its choice, says
 *   in a few words what it does, lists its options (from the real lists of
 *   Moss: moss.ts, looks.ts, themes.ts, light.ts, the switcher and the
 *   layouts of Home), reads its value now and sets a new one. A new choice of
 *   Moss is one more entry here.
 * - Each IDE adds two rows (its look and its colors) and the settings of its
 *   look (prefRowsOf), which show in its sheet in the margin.
 * - A change is a list of steps (a row, its value before and after). Undo
 *   sets the values before again, the last step first. "Back to the
 *   defaults" is one change of many steps, so one Undo takes it back.
 *
 * Values are strings: the id of an option, or "on" and "off" for a switch.
 */
import { familyOf, IDES, type IdeId, ideDef, isIde } from '../ides.ts';
import { LIGHT_COLOR_NAMES, LIGHT_STYLE_NAMES } from '../light.ts';
import {
  type LookId,
  lookDef,
  lookDefaults,
  looksOf,
  type MossPrefs,
  type PrefKey,
} from '../looks.ts';
import {
  AT_START_IDS,
  AT_START_NAMES,
  atStartOf,
  FINISH_IDS,
  finishOf,
  GIT_GRAPH_IDS,
  GIT_GRAPH_NAMES,
  gitGraphOf,
  HOME_LAYOUT_IDS,
  homeLayoutOf,
  LIGHT_COLOR_IDS,
  LIGHT_STYLE_IDS,
  lightColorsOf,
  lightStyleOf,
  lookOf,
  PULSE_LAYOUT_NAMES,
  PULSE_REQUEST_IDS,
  PULSE_SET_IDS,
  PULSE_TRIES_IDS,
  prefsOf,
  pulseLayoutOf,
  pulseOnRailOf,
  START_STYLE_IDS,
  START_STYLE_NAMES,
  setAtStart,
  setFinish,
  setFit,
  setGitGraph,
  setHomeLayout,
  setLightColors,
  setLightStyle,
  setLook,
  setPref,
  setPulseLayout,
  setPulseOnRail,
  setStartStyle,
  setSwitcherStyle,
  setTheme,
  startStyleOf,
  switcherStyleOf,
  themeChoiceOf,
  useMoss,
} from '../moss.ts';
import { SWITCHER_STYLES } from '../switcher/model.ts';
import { IDE_THEMES, NAMED_THEME_IDS, threadTheme } from '../themes.ts';
import { HOME_LAYOUTS } from '../thread/homeLayouts.tsx';
import type { FigOptions } from './figs.tsx';

/** The state of the store of Moss, as the rows read it. */
export type MossState = ReturnType<typeof useMoss.getState>;

/** The groups of the sheet, in their order. "ide" is the group of the rows of each IDE. */
export type GroupId = 'opens' | 'rooms' | 'looks';

export const GROUPS: ReadonlyArray<{ id: GroupId; name: string }> = [
  { id: 'opens', name: 'When Moss opens' },
  { id: 'rooms', name: 'Moving between rooms' },
  { id: 'looks', name: 'Looks' },
];

/**
 * How a row shows its options: drawn (a small drawing of each), words (a
 * choice of two), a switch, light (the swatches of the colors of the light),
 * look and colors (the row of an IDE), and pref (a setting of a look, in the
 * sheet of an IDE).
 */
export type RowKind = 'drawn' | 'words' | 'switch' | 'light' | 'look' | 'colors' | 'pref';

/** An option of a row. */
export interface Choice {
  id: string;
  name: string;
  /** One line about it, for the margin. */
  idea: string;
}

export interface Row {
  id: string;
  /** The group of the sheet; null for the rows that show only in the sheet of an IDE. */
  group: GroupId | null;
  kind: RowKind;
  name: string;
  /** What it does, in a few words, under the name. Keys in it are set as keys. */
  note: string;
  /** A key next to the name: "⌃⌘M". */
  keys?: string;
  /** The hue of the row: an IDE id, or "home" (Moss), or "pulse". */
  hue: string;
  /** The IDE of the row, for the rows of an IDE. */
  ide?: IdeId;
  /** Its name in the line of a change: "Atman colors". */
  says: string;
  /** "were" (a plural name) or "was", in the line of a change. */
  plural?: boolean;
  /** The options, in the order of the sheet. */
  choices(s?: MossState): readonly Choice[];
  /** The value now. */
  now(s?: MossState): string;
  /** Set a value. An unknown value changes nothing. */
  set(value: string): void;
  /** The value for a new person. */
  first(s?: MossState): string;
}

const ON_OFF: readonly Choice[] = [
  { id: 'on', name: 'On', idea: '' },
  { id: 'off', name: 'Off', idea: '' },
];

/** On and Off, with what each one does. */
const onOffWith = (on: string, off: string): readonly Choice[] => [
  { id: 'on', name: 'On', idea: on },
  { id: 'off', name: 'Off', idea: off },
];

const onOff = (on: boolean): string => (on ? 'on' : 'off');

/** A row with one of a few ids, read and set with the functions of moss.ts. */
function pick<T extends string>(
  def: Omit<Row, 'choices' | 'now' | 'set' | 'first'> & {
    ids: readonly T[];
    names: (id: T) => string;
    ideas: (id: T) => string;
    of: (s: MossState) => T;
    put: (id: string) => void;
    /** The order of the sheet, when it is not the order of the ids (the first id is the default). */
    order?: readonly T[];
  },
): Row {
  const { ids, names, ideas, of, put, order, ...rest } = def;
  const list: Choice[] = (order ?? ids).map((id) => ({ id, name: names(id), idea: ideas(id) }));
  return {
    ...rest,
    choices: () => list,
    now: (s = useMoss.getState()) => of(s),
    set: (v) => put(v),
    first: () => ids[0] as T,
  };
}

// ---- The words of the options that have no words in their own module ---------------------------

const AT_START_IDEAS: Record<(typeof AT_START_IDS)[number], string> = {
  start: 'The start screen: your projects, and the three ways to begin one.',
  last: 'The project that you used last, in its Home.',
};

const START_IDEAS: Record<(typeof START_STYLE_IDS)[number], string> = {
  sentence: 'The three ways in, as one sentence. Your recent projects under it.',
  threads: 'Each project is a thread. Its knots are the weeks that it changed.',
  ledger: 'A ruled list of your projects. Write the next one on its last line.',
};

const LIGHT_IDEAS: Record<(typeof LIGHT_STYLE_IDS)[number], string> = {
  bevel: 'Only the edge of the window catches the light, along two sides.',
  lamp: 'A soft fan of colors opens in the corner, then goes away.',
  corners: 'Each IDE owns a corner. Its light comes on there and stays, faint.',
};

const LIGHT_COLOR_IDEAS: Record<(typeof LIGHT_COLOR_IDS)[number], string> = {
  room: 'Each room its own colors, around the hue of its IDE.',
  pearl: 'Rose, lilac, sky and mint, all pale. The calmest set.',
  daybreak: 'Pink, coral, apricot and gold.',
  lagoon: 'Lime, aqua, sea blue and deep blue.',
  nightfall: 'Indigo, violet, rose and a last warm glow.',
  frost: 'Ice blue, lilac and silver.',
};

const GIT_GRAPH_IDEAS: Record<(typeof GIT_GRAPH_IDS)[number], string> = {
  braid: 'Soft strands weave where branches meet. The best view of work in parallel.',
  tideline: 'Commits sit under marks of time. The best view of what happened when.',
  pleats: 'A straight run of plain commits folds into one strip. The shortest view.',
};

const PULSE_LAYOUT_IDEAS: Record<string, string> = {
  'pr-capsule':
    'One capsule holds the address and Send. The parts sit under it as chips, and the answer gets the room.',
  'pr-dialogue':
    'Each send is a turn of a talk with the server. The original stays pinned at the top.',
  'pr-sentence': 'The request reads as a sentence. Each word in a box opens its part.',
  'pt-dialogue':
    'The tries of a request as a talk: your request on the right, the answer on the left.',
  'pt-list': 'The tries of a request as a short list, the newest last.',
  'ps-relay': 'The set on one rail. The values that scripts keep flow from station to station.',
  'ps-list': 'The set as a list of its requests, in the order they run.',
};

const FINISH_NAMES: Record<(typeof FINISH_IDS)[number], string> = {
  system: 'Follow the system',
  dark: 'Dark',
  pastel: 'Pastel',
};

const FINISH_IDEAS: Record<(typeof FINISH_IDS)[number], string> = {
  system: 'Dark or Pastel, as macOS is. It changes when your Mac does.',
  dark: 'Ink, in every room.',
  pastel: 'Paper, washed with the hue of each room.',
};

// ---- The rows of the sheet ------------------------------------------------------------------------

const AT_START: Row = pick({
  id: 'at-start',
  group: 'opens',
  kind: 'words',
  name: 'At start',
  note: 'What Moss shows when it opens.',
  hue: 'home',
  says: 'At start',
  ids: AT_START_IDS,
  names: (id) => AT_START_NAMES[id],
  ideas: (id) => AT_START_IDEAS[id],
  of: (s) => atStartOf(s),
  put: setAtStart,
});

const START_STYLE: Row = pick({
  id: 'start-screen',
  group: 'opens',
  kind: 'drawn',
  name: 'Start screen',
  note: 'With no project. ⌘O ⌘L ⌘N in each.',
  hue: 'home',
  says: 'Start screen',
  ids: START_STYLE_IDS,
  names: (id) => START_STYLE_NAMES[id],
  ideas: (id) => START_IDEAS[id],
  of: (s) => startStyleOf(s),
  put: setStartStyle,
});

const HOME_LAYOUT: Row = pick({
  id: 'home-layout',
  group: 'opens',
  kind: 'drawn',
  name: 'Home',
  note: 'The page of a project.',
  hue: 'home',
  says: 'Home',
  ids: HOME_LAYOUT_IDS,
  names: (id) => HOME_LAYOUTS.find((l) => l.id === id)?.name ?? id,
  ideas: (id) => `${HOME_LAYOUTS.find((l) => l.id === id)?.note ?? ''}.`,
  of: (s) => homeLayoutOf(s),
  put: setHomeLayout,
});

const SWITCHER: Row = pick({
  id: 'switcher',
  group: 'rooms',
  kind: 'drawn',
  name: 'Switcher',
  keys: '⌃⌘M',
  note: 'How you change rooms.',
  hue: 'home',
  says: 'Switcher',
  ids: SWITCHER_STYLES.map((st) => st.id),
  names: (id) => SWITCHER_STYLES.find((st) => st.id === id)?.name ?? id,
  ideas: (id) => SWITCHER_STYLES.find((st) => st.id === id)?.idea ?? '',
  of: (s) => switcherStyleOf(s),
  put: setSwitcherStyle,
});

const LIGHT: Row = pick({
  id: 'light',
  group: 'rooms',
  kind: 'drawn',
  name: 'Light',
  note: 'When a room comes in.',
  hue: 'home',
  says: 'Light',
  ids: LIGHT_STYLE_IDS,
  names: (id) => LIGHT_STYLE_NAMES[id],
  ideas: (id) => LIGHT_IDEAS[id],
  of: (s) => lightStyleOf(s),
  put: setLightStyle,
});

const LIGHT_COLORS: Row = pick({
  id: 'light-colors',
  group: 'rooms',
  kind: 'light',
  name: 'Light colors',
  note: 'Each room its own, or one set for all.',
  hue: 'home',
  says: 'Light colors',
  plural: true,
  ids: LIGHT_COLOR_IDS,
  names: (id) => LIGHT_COLOR_NAMES[id],
  ideas: (id) => LIGHT_COLOR_IDEAS[id],
  of: (s) => lightColorsOf(s),
  put: setLightColors,
});

const PULSE_RAIL: Row = {
  id: 'pulse-rail',
  group: 'rooms',
  kind: 'switch',
  name: 'Show Pulse in the bottom bar',
  note: 'Its icon opens the quick sheet, ⌃⌘R. Its own room, ⌃⌘5, opens either way.',
  hue: 'pulse',
  says: 'Pulse in the bottom bar',
  choices: () =>
    onOffWith(
      'The bottom bar has the icon of Pulse, in Connect.',
      'The bottom bar has no icon of Pulse. ⌃⌘R, ⌃⌘5 and the palette still open it.',
    ),
  now: (s = useMoss.getState()) => onOff(pulseOnRailOf(s)),
  set: (v) => (v === 'on' || v === 'off' ? setPulseOnRail(v === 'on') : undefined),
  first: () => 'on',
};

const FIT: Row = {
  id: 'fit',
  group: 'rooms',
  kind: 'switch',
  name: 'Open each file in the IDE that fits',
  note: 'A notebook opens in Zeal, a Java file in Gusto.',
  hue: 'home',
  says: 'Each file in the IDE that fits',
  choices: () =>
    onOffWith(
      'A notebook opens in Zeal, a Java file in Gusto, the rest where it fits best.',
      'Each file opens in the IDE in front.',
    ),
  now: (s = useMoss.getState()) => onOff(s.fit),
  set: (v) => (v === 'on' || v === 'off' ? setFit(v === 'on') : undefined),
  first: () => 'on',
};

const FINISH: Row = pick({
  id: 'finish',
  group: 'looks',
  kind: 'drawn',
  name: 'Finish',
  note: 'Of every room. “Auto” colors follow it.',
  hue: 'home',
  says: 'Finish',
  ids: FINISH_IDS,
  // Dark and Pastel first: "Follow the system" (the default) is the two of them.
  order: ['dark', 'pastel', 'system'],
  names: (id) => FINISH_NAMES[id],
  ideas: (id) => FINISH_IDEAS[id],
  of: (s) => finishOf(s),
  put: setFinish,
});

const GIT_GRAPH: Row = pick({
  id: 'git-graph',
  group: 'looks',
  kind: 'drawn',
  name: 'Git graph',
  note: 'The history in the Git sheet.',
  hue: 'home',
  says: 'Git graph',
  ids: GIT_GRAPH_IDS,
  names: (id) => GIT_GRAPH_NAMES[id],
  ideas: (id) => GIT_GRAPH_IDEAS[id],
  of: (s) => gitGraphOf(s),
  put: setGitGraph,
});

const PULSE_REQUEST: Row = pick({
  id: 'pulse-request',
  group: 'looks',
  kind: 'drawn',
  name: 'Pulse request',
  note: 'The page of one request in the Pulse room.',
  hue: 'pulse',
  says: 'Pulse request',
  ids: PULSE_REQUEST_IDS,
  names: (id) => PULSE_LAYOUT_NAMES[id],
  ideas: (id) => PULSE_LAYOUT_IDEAS[id] ?? '',
  of: (s) => pulseLayoutOf(s).request,
  put: setPulseLayout,
});

const PULSE_TRIES: Row = pick({
  id: 'pulse-tries',
  group: 'looks',
  kind: 'drawn',
  name: 'Pulse tries',
  note: 'The earlier sends of a request.',
  hue: 'pulse',
  says: 'Pulse tries',
  ids: PULSE_TRIES_IDS,
  names: (id) => PULSE_LAYOUT_NAMES[id],
  ideas: (id) => PULSE_LAYOUT_IDEAS[id] ?? '',
  of: (s) => pulseLayoutOf(s).tries,
  put: setPulseLayout,
});

const PULSE_SET: Row = pick({
  id: 'pulse-set',
  group: 'looks',
  kind: 'drawn',
  name: 'Pulse set',
  note: 'The page of a set of requests.',
  hue: 'pulse',
  says: 'Pulse set',
  ids: PULSE_SET_IDS,
  names: (id) => PULSE_LAYOUT_NAMES[id],
  ideas: (id) => PULSE_LAYOUT_IDEAS[id] ?? '',
  of: (s) => pulseLayoutOf(s).set,
  put: setPulseLayout,
});

// ---- The rows of each IDE -------------------------------------------------------------------------

/** The looks of an IDE: the looks of the family of its engine, Threadwork first. */
export function looksFor(ide: IdeId): readonly LookId[] {
  return looksOf(familyOf(ideDef(ide).engine)).map((l) => l.id);
}

/** The color choices of an IDE: Auto, its Dark and its Pastel, then the eight named themes. */
export function themesFor(ide: IdeId): readonly string[] {
  return ['auto', threadTheme(ide, 'dark'), threadTheme(ide, 'pastel'), ...NAMED_THEME_IDS];
}

/** The name of a color choice: "Auto", "Dark", "Pastel" or the name of a theme. */
export function themeName(id: string): string {
  if (id === 'auto') return 'Auto';
  return (IDE_THEMES as Record<string, { label: string } | undefined>)[id]?.label ?? id;
}

function themeIdea(id: string): string {
  if (id === 'auto') return 'Dark or Pastel, as the finish of Moss.';
  return (IDE_THEMES as Record<string, { idea: string } | undefined>)[id]?.idea ?? '';
}

function lookRow(ide: IdeId): Row {
  const name = ideDef(ide).name;
  return {
    id: `look.${ide}`,
    group: null,
    kind: 'look',
    name: `${name} look`,
    note: '',
    hue: ide,
    ide,
    says: `${name} look`,
    choices: () =>
      looksFor(ide).map((id) => ({ id, name: lookDef(id).name, idea: lookDef(id).idea })),
    now: (s = useMoss.getState()) => lookOf(ide, s),
    set: (v) => {
      if (looksFor(ide).includes(v as LookId)) setLook(ide, v as LookId);
    },
    first: () => ideDef(ide).look,
  };
}

function colorsRow(ide: IdeId): Row {
  const name = ideDef(ide).name;
  return {
    id: `colors.${ide}`,
    group: null,
    kind: 'colors',
    name: `${name} colors`,
    note: '',
    hue: ide,
    ide,
    says: `${name} colors`,
    plural: true,
    choices: () => themesFor(ide).map((id) => ({ id, name: themeName(id), idea: themeIdea(id) })),
    now: (s = useMoss.getState()) => themeChoiceOf(ide, s),
    set: (v) => {
      if (themesFor(ide).includes(v)) setTheme(ide, v);
    },
    first: () => ideDef(ide).theme,
  };
}

/** The rows of the four IDEs (their look and their colors), in the order of the rail. */
export function ideRows(): Row[] {
  return IDES.flatMap((d) => [lookRow(d.id), colorsRow(d.id)]);
}

// ---- The settings of a look (the sheet of an IDE) -------------------------------------------------

interface PrefDef {
  key: PrefKey;
  /** Its name in the sheet, in plain words: what it does. */
  name: string;
  /** Two named values, or a switch. */
  values?: ReadonlyArray<readonly [string, string]>;
  /** True when the setting does something in an IDE of this engine and look. */
  fits: (engine: string, look: LookId) => boolean;
}

const CODE = (engine: string) => engine !== 'notebook';

/** The settings of the looks (looks.ts MossPrefs), with the IDEs and looks where they work. */
export const PREFS: readonly PrefDef[] = [
  {
    key: 'varView',
    name: 'The values',
    values: [
      ['list', 'List'],
      ['cards', 'Cards'],
    ],
    fits: (e, l) => e === 'science' && l !== 'threadwork',
  },
  {
    key: 'consoleView',
    name: 'The console',
    values: [
      ['log', 'Log'],
      ['stack', 'Stack of runs'],
    ],
    fits: (e) => e === 'science',
  },
  { key: 'river', name: 'The river of runs', fits: (e) => e === 'science' },
  { key: 'orbit', name: 'The orbit map of the file', fits: (e) => CODE(e) },
  { key: 'pinSide', name: 'The side view stays open', fits: (e) => CODE(e) },
  { key: 'keepControls', name: 'The controls stay while you type', fits: (_e, l) => l === 'tide' },
  { key: 'pinPanel', name: 'The panel pushes the code up', fits: (_e, l) => l === 'strata' },
  { key: 'paletteAtCaret', name: 'The commands open at the caret', fits: () => true },
  { key: 'caretTag', name: 'A tag at the caret: line and column', fits: (e) => CODE(e) },
];

/** The settings of the look of an IDE now, as rows (they change with its look). */
export function prefRowsOf(ide: IdeId, s: MossState = useMoss.getState()): Row[] {
  const engine = ideDef(ide).engine;
  const look = lookOf(ide, s);
  const name = ideDef(ide).name;
  return PREFS.filter((p) => p.fits(engine, look)).map((p) => {
    const values = p.values;
    const choices: readonly Choice[] = values
      ? values.map(([id, n]) => ({ id, name: n, idea: '' }))
      : ON_OFF;
    const read = (st: MossState): string => {
      const v = prefsOf(ide, st)[p.key];
      return typeof v === 'boolean' ? onOff(v) : String(v);
    };
    return {
      id: `pref.${ide}.${p.key}`,
      group: null,
      kind: 'pref',
      name: p.name,
      note: '',
      hue: ide,
      ide,
      says: `${name}, ${p.name.charAt(0).toLowerCase()}${p.name.slice(1)}`,
      plural: p.key === 'varView',
      choices: () => choices,
      now: (st = useMoss.getState()) => read(st),
      set: (v) => {
        if (!choices.some((c) => c.id === v)) return;
        const value = (values ? v : v === 'on') as MossPrefs[typeof p.key];
        setPref(ide, p.key, value);
      },
      first: (st = useMoss.getState()) => {
        const v = lookDefaults(lookOf(ide, st))[p.key];
        return typeof v === 'boolean' ? onOff(v) : String(v);
      },
    };
  });
}

// ---- The one list -----------------------------------------------------------------------------------

/**
 * The rows of the sheet, in its order. A new choice of Moss is one more entry:
 * the group, the words, the options, and the functions of moss.ts that read and
 * set it.
 */
export const ROWS: readonly Row[] = [
  AT_START,
  START_STYLE,
  HOME_LAYOUT,
  SWITCHER,
  LIGHT,
  LIGHT_COLORS,
  PULSE_RAIL,
  FIT,
  FINISH,
  GIT_GRAPH,
  PULSE_REQUEST,
  PULSE_TRIES,
  PULSE_SET,
];

/** The rows of a group of the sheet. */
export function rowsOf(group: GroupId): Row[] {
  return ROWS.filter((r) => r.group === group);
}

/** Every row now: the sheet, the rows of the IDEs, and the settings of their looks. */
export function allRows(s: MossState = useMoss.getState()): Row[] {
  return [
    ...ROWS,
    ...IDES.flatMap((d) => [lookRow(d.id), colorsRow(d.id), ...prefRowsOf(d.id, s)]),
  ];
}

/** A row by its id (a setting of a look: of the look of its IDE now). */
export function rowOf(id: string): Row | null {
  const fixed = ROWS.find((r) => r.id === id);
  if (fixed) return fixed;
  const [kind, ide] = id.split('.');
  if (!ide || !isIde(ide)) return null;
  if (kind === 'look') return lookRow(ide);
  if (kind === 'colors') return colorsRow(ide);
  if (kind === 'pref') return prefRowsOf(ide).find((r) => r.id === id) ?? null;
  return null;
}

/** The name of a value of a row. */
export function nameOf(row: Row, value: string): string {
  return row.choices().find((c) => c.id === value)?.name ?? value;
}

/** The number of choices of a group, for its caption: the rows, and each IDE in Looks. */
export function countOf(group: GroupId): number {
  return rowsOf(group).length + (group === 'looks' ? IDES.length : 0);
}

// ---- Changes and Undo -------------------------------------------------------------------------------

/** One value of one row that changed. */
export interface Step {
  row: string;
  before: string;
  after: string;
}

/** A change: one choice, or all of them back to the defaults (reset). */
export interface Change {
  steps: readonly Step[];
  reset: boolean;
}

/** Set a value of a row. The change, or null when nothing changed (the same value, or an unknown one). */
export function applyChoice(rowId: string, value: string): Change | null {
  const row = rowOf(rowId);
  if (!row) return null;
  const before = row.now();
  if (before === value) return null;
  row.set(value);
  const after = row.now();
  return after === before ? null : { steps: [{ row: rowId, before, after }], reset: false };
}

/**
 * Every row back to its value for a new person. The look of an IDE changes
 * before the settings of its look, so they are the settings of the first look.
 */
export function applyDefaults(): Change | null {
  const steps: Step[] = [];
  const reset = (row: Row) => {
    const before = row.now();
    const want = row.first();
    if (before === want) return;
    row.set(want);
    const after = row.now();
    if (after !== before) steps.push({ row: row.id, before, after });
  };
  for (const row of ROWS) reset(row);
  for (const d of IDES) {
    reset(lookRow(d.id));
    reset(colorsRow(d.id));
    for (const row of prefRowsOf(d.id)) reset(row);
  }
  return steps.length > 0 ? { steps, reset: true } : null;
}

/** Take a change back: the values before, the last step first. */
export function undoChange(change: Change): void {
  for (const step of [...change.steps].reverse()) rowOf(step.row)?.set(step.before);
}

/**
 * The line of a change, in parts, so the new value can stand out:
 * "Atman colors" + ": " + "Basalt" + ", were Auto."
 */
export interface ChangeLine {
  what: string;
  now: string;
  tail: string;
}

export function lineOf(change: Change): ChangeLine {
  if (change.reset) {
    const n = change.steps.length;
    return {
      what: 'Back to the defaults',
      now: `${n} ${n === 1 ? 'choice' : 'choices'}`,
      tail: ' changed.',
    };
  }
  const step = change.steps[0] as Step;
  const row = rowOf(step.row);
  if (!row) return { what: step.row, now: step.after, tail: `, was ${step.before}.` };
  const before = nameOf(row, step.before);
  return {
    what: row.says,
    now: nameOf(row, step.after),
    tail: `, ${row.plural ? 'were' : 'was'} ${before}.`,
  };
}

/** The line of a change as one sentence: "Atman colors: Basalt, were Auto." */
export function sentenceOf(change: Change): string {
  const l = lineOf(change);
  return `${l.what}: ${l.now}${l.tail}`;
}

/** The defaults in a few words, for "Back to the defaults". */
export function defaultsText(): string {
  const first = (row: Row) => nameOf(row, row.first());
  const look = lookDef(ideDef(IDES[0]?.id ?? 'soul').look).name;
  return `${first(START_STYLE)}, ${first(HOME_LAYOUT)}, ${first(SWITCHER)}, ${first(LIGHT)} ${first(LIGHT_COLORS).toLowerCase()}. Each IDE in ${look}, its colors Auto.`;
}

// ---- The drawings of the options ------------------------------------------------------------------

/** The drawing of a value of a row, and its options (the colors of the light, the room). */
export function figOf(
  row: string,
  id: string,
  s: MossState,
  room: string,
): { id: string; options: FigOptions } | null {
  const lightRoom = isIde(room) ? room : 'soul';
  switch (row) {
    case 'at-start':
      return { id: id === 'last' ? homeLayoutOf(s) : startStyleOf(s), options: {} };
    case 'start-screen':
    case 'home-layout':
    case 'switcher':
    case 'finish':
    case 'git-graph':
    case 'pulse-request':
    case 'pulse-tries':
    case 'pulse-set':
      return { id, options: {} };
    case 'light':
      return { id, options: { lightSet: lightColorsOf(s), lightRoom } };
    case 'light-colors':
      return { id: lightStyleOf(s), options: { lightSet: id, lightRoom } };
    case 'pulse-rail':
      return { id: 'pulse-rail', options: { on: id === 'on' } };
    case 'fit':
      return { id: 'fit', options: { on: id === 'on' } };
    default:
      return null;
  }
}
