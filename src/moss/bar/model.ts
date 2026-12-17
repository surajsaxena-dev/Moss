/**
 * The model of the bottom bar: its features, its groups, the keys of each
 * feature in each IDE, and the way a narrow window folds the groups.
 *
 * Every feature of Moss is one icon in one of four groups, in the same place
 * in every IDE and every look. An IDE adds at most two icons of its own at the
 * end of Make. The model is pure: the views read it (Bar.tsx), and a test
 * checks the keys against the keys that Moss uses already.
 */
import type { BarGlyphName } from '../../design/index.ts';
import type { IdeEngine, Keymap } from '../ides.ts';

export type GroupId = 'explore' | 'make' | 'check' | 'connect';

export type ItemId =
  | 'files'
  | 'search'
  | 'blueprint'
  | 'orbit'
  | 'run'
  | 'debug'
  | 'tests'
  | 'terminal'
  | 'problems'
  | 'git'
  | 'gauge'
  | 'security'
  | 'pulse'
  | 'cloud'
  | 'languages'
  | 'extensions'
  // The extras of the IDEs.
  | 'variables'
  | 'plots'
  | 'cells'
  | 'loom'
  | 'launch'
  | 'runsettings';

export const GROUPS: ReadonlyArray<{ id: GroupId; name: string; why: string }> = [
  { id: 'explore', name: 'Explore', why: 'find your way' },
  { id: 'make', name: 'Make', why: 'run your code' },
  { id: 'check', name: 'Check', why: 'before you share' },
  { id: 'connect', name: 'Connect', why: 'the world around it' },
];

export interface ItemDef {
  id: ItemId;
  group: GroupId;
  /** The test id of the icon: the id of the button that the icon replaces, where there was one. */
  testId?: string;
  /** The name: the tooltip, the label for VoiceOver and the menu of More. */
  label: string;
  /** A longer name for VoiceOver, when the label alone is short. */
  spoken?: string;
  glyph: BarGlyphName;
  /** What it does, in a few words. */
  does: string;
}

/** The test ids of the buttons that the icons replace (the rail and the status bar of before). */
const TEST_IDS: Partial<Record<ItemId, string>> = {
  files: 'code-side-files',
  search: 'code-side-search',
  blueprint: 'code-side-blueprint',
  orbit: 'moss-orbit-toggle',
  debug: 'code-side-debug',
  tests: 'code-rail-tests',
  problems: 'code-rail-problems',
  git: 'code-side-scm',
  gauge: 'moss-gauge-open',
};

const item = (
  id: ItemId,
  group: GroupId,
  label: string,
  glyph: BarGlyphName,
  does: string,
  spoken?: string,
): ItemDef => ({
  id,
  group,
  label,
  glyph,
  does,
  ...(spoken ? { spoken } : {}),
  ...(TEST_IDS[id] ? { testId: TEST_IDS[id] } : {}),
});

/** The sixteen features of each IDE, in their places. */
export const ITEMS: readonly ItemDef[] = [
  item('files', 'explore', 'Files', 'files', 'The folders of the repo'),
  item('search', 'explore', 'Search in files', 'search', 'Text and symbols'),
  item('blueprint', 'explore', 'Blueprint', 'blueprint', 'The parts of a file'),
  item('orbit', 'explore', 'Orbit', 'orbit', 'What a file links to'),
  item('run', 'make', 'Run', 'run', 'Start the app or a task'),
  item('debug', 'make', 'Debug', 'debug', 'Stop at a line, look inside'),
  item('tests', 'make', 'Tests', 'tests', 'Each test over the last runs'),
  item('terminal', 'make', 'Terminal', 'terminal', 'A shell in the repo'),
  item('problems', 'check', 'Problems', 'problems', 'Errors and hints, with a count'),
  item('git', 'check', 'Git', 'git', 'Changes, commit, branches'),
  item('gauge', 'check', 'Gauge', 'gauge', 'How fast each part runs'),
  item('security', 'check', 'Security check', 'security', 'Secrets and weak packages'),
  item('pulse', 'connect', 'Pulse', 'pulse', 'Send web requests', 'Pulse, web requests'),
  item('cloud', 'connect', 'Local cloud', 'cloud', 'AWS, Azure, GCP, OCI on this Mac'),
  item('languages', 'connect', 'Languages', 'languages', 'Language servers'),
  item('extensions', 'connect', 'Extensions', 'extensions', 'Themes, icons, snippets and more'),
];

/** What an IDE adds at the end of Make, in its hue. Its id is the key. */
export const EXTRAS: Readonly<Record<string, readonly ItemDef[]>> = {
  atman: [
    item('variables', 'make', 'Variables', 'variables', 'The values of the console'),
    item('plots', 'make', 'Plots', 'plots', 'The charts that the console drew'),
  ],
  zeal: [
    item('cells', 'make', 'Cells', 'cells', 'The outline of the notebook'),
    item('loom', 'make', 'Loom', 'variables', 'The values of the notebook'),
  ],
  gusto: [
    item('launch', 'make', 'Launch path', 'launch', 'From a fresh clone to a running app'),
    item('runsettings', 'make', 'Run settings', 'runsettings', 'The run configurations'),
  ],
};

/** The icons of an IDE in a group: the sixteen, and its own at the end of Make. */
export function itemsOf(ide: string | null, group: GroupId): ItemDef[] {
  const base = ITEMS.filter((i) => i.group === group);
  return group === 'make' && ide ? [...base, ...(EXTRAS[ide] ?? [])] : base;
}

/** True when the icon is an extra of an IDE. */
export function isExtra(id: ItemId): boolean {
  return Object.values(EXTRAS).some((list) => list.some((i) => i.id === id));
}

// ---- The keys --------------------------------------------------------------------------------------------

interface KeySpec {
  /** The key of board 39: used where the IDE has no key of its own for the feature. */
  base: string | null;
  /** A key that an IDE has already for this feature (it stays), or null where the base key is taken. */
  by?: Partial<Record<Keymap, string | null>>;
}

/**
 * The key of each feature in each keymap. A key that exists already for the feature stays (the
 * debugger of each IDE, ⌘1 and ⌘9 of Gusto, ⌃` of Soul). Where the key of the board belongs to
 * another command, the feature has no key: Orbit in Gusto, where ⇧⌘O is Find Anything for files.
 * The extras of the IDEs have no keys.
 */
const KEYS: Partial<Record<ItemId, KeySpec>> = {
  files: { base: '⇧⌘E', by: { intellij: '⌘1' } },
  search: { base: '⇧⌘F' },
  blueprint: { base: '⌘7', by: { jupyter: null } },
  orbit: { base: '⇧⌘O', by: { intellij: null, spyder: null, jupyter: null } },
  run: { base: '⌃R', by: { spyder: 'F5', jupyter: '⌃⇧↩' } },
  debug: { base: '⌃D', by: { vscode: '⇧⌘D', intellij: '⌃D', spyder: '⌘F5', jupyter: null } },
  tests: { base: '⌃⇧T', by: { intellij: '⌘4', jupyter: null } },
  terminal: { base: '⌃`', by: { intellij: '⌥F12', jupyter: null } },
  problems: { base: '⇧⌘M', by: { intellij: '⌘6', jupyter: null } },
  git: { base: '⌃⌘G', by: { vscode: '⌃⇧G', intellij: '⌘9' } },
  gauge: { base: '⌃⌘P', by: { jupyter: null } },
  security: { base: '⌃⌘S' },
  pulse: { base: '⌃⌘R' },
  cloud: { base: '⌃⌘L' },
  languages: { base: '⌃⌘J' },
  extensions: { base: '⇧⌘X' },
};

/** The key of a feature in an IDE (its keymap), or null when it has none. */
export function keyOf(id: ItemId, keymap: Keymap | null): string | null {
  const spec = KEYS[id];
  if (!spec) return null;
  if (keymap && spec.by && keymap in spec.by) return spec.by[keymap] ?? null;
  return spec.base;
}

/** The keys that the bar has for other windows: the assistant, the palette and Settings. */
export const KEY_ASSISTANT = '⌃⌘A';
export const KEY_SETTINGS = '⌘,';

/** The key of Search at the top: Go to File; Find Anything is double Shift in Gusto. */
export function searchKey(keymap: Keymap | null): string {
  return keymap === 'intellij' ? '⇧⇧' : '⌘P';
}

/** The words of a tooltip: "Name · key". */
export function tipOf(label: string, key: string | null): string {
  return key ? `${label} · ${key}` : label;
}

/**
 * The keys that the bar binds itself: the others have their key already, in the keys of the IDE
 * (Moss.tsx, debugkeys.ts, testcommands.ts, git/keys.ts, pulse/keys.ts). Each entry: the feature,
 * the keymaps where the bar binds the key, and the key as it comes from the keyboard. A test
 * checks them against the keys that Moss uses.
 */
export interface BoundKey {
  id: ItemId;
  keymaps: readonly Keymap[];
  /** The code of the key ("KeyE", "Digit7", "Backquote"), and its modifiers. */
  code: string;
  meta?: boolean;
  ctrl?: boolean;
  shift?: boolean;
  alt?: boolean;
}

export const BOUND: readonly BoundKey[] = [
  { id: 'files', keymaps: ['spyder', 'jupyter'], code: 'KeyE', meta: true, shift: true },
  { id: 'search', keymaps: ['jupyter'], code: 'KeyF', meta: true, shift: true },
  { id: 'blueprint', keymaps: ['vscode', 'spyder'], code: 'Digit7', meta: true },
  { id: 'orbit', keymaps: ['vscode'], code: 'KeyO', meta: true, shift: true },
  { id: 'run', keymaps: ['vscode'], code: 'KeyR', ctrl: true },
  { id: 'tests', keymaps: ['vscode', 'spyder'], code: 'KeyT', ctrl: true, shift: true },
  { id: 'terminal', keymaps: ['spyder'], code: 'Backquote', ctrl: true },
  { id: 'problems', keymaps: ['vscode', 'spyder'], code: 'KeyM', meta: true, shift: true },
  { id: 'gauge', keymaps: ['vscode', 'intellij', 'spyder'], code: 'KeyP', meta: true, ctrl: true },
  {
    id: 'security',
    keymaps: ['vscode', 'intellij', 'spyder', 'jupyter'],
    code: 'KeyS',
    meta: true,
    ctrl: true,
  },
  {
    id: 'cloud',
    keymaps: ['vscode', 'intellij', 'spyder', 'jupyter'],
    code: 'KeyL',
    meta: true,
    ctrl: true,
  },
  {
    id: 'languages',
    keymaps: ['vscode', 'intellij', 'spyder', 'jupyter'],
    code: 'KeyJ',
    meta: true,
    ctrl: true,
  },
  {
    id: 'extensions',
    keymaps: ['vscode', 'intellij', 'spyder', 'jupyter'],
    code: 'KeyX',
    meta: true,
    shift: true,
  },
];

// ---- What an engine has --------------------------------------------------------------------------------

/**
 * The features that an engine does not have a view for. Their icons keep their places, quiet, and
 * the tooltip says why. Zeal is a notebook: it has no terminal, debugger or panel.
 */
const MISSING: Record<IdeEngine, ReadonlySet<ItemId>> = {
  workbench: new Set(),
  science: new Set(['orbit']),
  notebook: new Set(['blueprint', 'orbit', 'debug', 'tests', 'terminal', 'problems', 'gauge']),
};

/** The reason that a feature has no view in an IDE, or null when it has one. */
export function missingIn(
  id: ItemId,
  ide: { engine: IdeEngine; name: string; flavor?: 'java' },
  look: string | null,
): string | null {
  if (MISSING[ide.engine].has(id)) return `not in ${ide.name}`;
  // Lens shows its cells as beads beside the page: it has no list of them.
  if (id === 'cells' && look === 'lens') return 'not in this look';
  // The loom stands beside the page in Threadwork only: the other looks show the values their way.
  if (id === 'loom' && look !== 'threadwork') return 'not in this look';
  // The orbit map: Strata has none, and the Java workbench of Threadwork has none.
  if (id === 'orbit' && ide.engine === 'workbench') {
    if (look === 'strata') return 'not in this look';
    if (look === 'threadwork' && ide.flavor === 'java') return `not in ${ide.name}`;
  }
  return null;
}

// ---- A narrow window ------------------------------------------------------------------------------------------

/** The widths of board 39: all groups from FULL, Connect folds below it, Check folds below MID. */
export const FULL = 1200;
export const MID = 900;
/** Below this width the status chip shows only the caret. */
export const COMPACT = 1000;
/** Below this width the Assistant shows only its icon, and the icons are a little narrower. */
export const SMALL = 760;

export interface Folded {
  /** The groups that fold into More, Connect first. */
  groups: readonly GroupId[];
  /** "full": language and caret; "caret": the caret only. */
  chip: 'full' | 'caret';
  /** The Assistant shows its name, or only its icon. */
  pillName: boolean;
}

/**
 * What a width of the window shows. Explore, Make, the status and the Assistant always stay; nothing
 * wraps. Below FULL the groups fold from the right into More: Connect first, then Check. Layouts and
 * Settings are two small icons: they stay.
 */
export function foldFor(width: number): Folded {
  const groups: GroupId[] = [];
  if (width < FULL) groups.push('connect');
  if (width < MID) groups.push('check');
  return { groups, chip: width < COMPACT ? 'caret' : 'full', pillName: width >= SMALL };
}

/** The key of a tooltip as the `aria-keyshortcuts` of a button ("⇧⌘E" is "Meta+Shift+E"), or null. */
export function ariaKeys(key: string | null): string | null {
  if (!key) return null;
  const mods: string[] = [];
  let rest = key;
  for (const [mark, name] of [
    ['⌃', 'Control'],
    ['⌥', 'Alt'],
    ['⇧', 'Shift'],
    ['⌘', 'Meta'],
  ] as const) {
    if (rest.includes(mark)) {
      mods.push(name);
      rest = rest.replace(mark, '');
    }
  }
  if (!rest || rest === '⇧' || (mods.length === 0 && !/^F\d+$/.test(rest))) return null;
  const named: Record<string, string> = { '↩': 'Enter', '`': 'Backquote', ',': 'Comma' };
  return [...mods, named[rest] ?? rest.toUpperCase()].join('+');
}
