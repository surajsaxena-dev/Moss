/**
 * The state of Moss itself: the room that it shows (Moss Home, an IDE, or
 * the VS Code of this computer), and the theme, the look and the settings of
 * each IDE. The choices stay in the storage of this browser.
 */
import { create } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import { useThemeStore } from '../theme.ts';
// The colors of your extensions come before the first read of a theme.
import './extensions/cache.ts';
import { FIRST_IDE, familyOf, IDES, type IdeId, ideDef, isIde } from './ides.ts';
import {
  cleanPrefs,
  isLook,
  type LookId,
  lookDefaults,
  lookFits,
  type MossPrefs,
  type PrefKey,
} from './looks.ts';
import { isNotebook } from './notebook/kinds.ts';
import { setIde, showTab, useCode } from './store.ts';
import {
  isThemeId,
  OLD_THEMES,
  type ThemeChoice,
  type ThemeId,
  type ThreadMode,
  threadTheme,
} from './themes.ts';

/**
 * The page of Moss: Moss Home, an IDE (its id), the VS Code of this computer,
 * or the room of Pulse ("pulse", the runner of web requests).
 */
export type Room = 'home' | 'vscode' | 'pulse' | IdeId;

const ROOM_KEY = 'rumi.moss.room';
const LAST_KEY = 'rumi.moss.last';
const themeKey = (ide: IdeId) => `rumi.moss.theme.${ide}`;
const lookKey = (ide: IdeId) => `rumi.moss.look.${ide}`;
const prefsKey = (ide: IdeId, look: LookId) => `rumi.moss.prefs.${ide}.${look}`;
const FIT_KEY = 'rumi.moss.fit';
const HOME_LAYOUT_KEY = 'rumi.moss.home.layout';
/** Pulse: its room shows on the rail (on at first). */
const PULSE_RAIL_KEY = 'rumi.moss.pulse.rail';
const PULSE_LAYOUT_KEY = 'rumi.moss.pulse.layout';

/**
 * The layouts of Pulse (pulse/room), each one a choice of Settings. The first
 * id of each list is the layout for a new person.
 *
 * - The page of a request: one capsule (Capsule), a talk of sends and answers
 *   (Dialogue), or the request as a sentence (Sentence).
 * - The tries of a request: a talk (Dialogue) or a plain list.
 * - The page of a set: one rail with the values that flow (Relay), or the list.
 */
export const PULSE_REQUEST_IDS = ['pr-capsule', 'pr-dialogue', 'pr-sentence'] as const;
export const PULSE_TRIES_IDS = ['pt-dialogue', 'pt-list'] as const;
export const PULSE_SET_IDS = ['ps-relay', 'ps-list'] as const;
export type PulseRequestId = (typeof PULSE_REQUEST_IDS)[number];
export type PulseTriesId = (typeof PULSE_TRIES_IDS)[number];
export type PulseSetId = (typeof PULSE_SET_IDS)[number];
export interface PulseLayout {
  request: PulseRequestId;
  tries: PulseTriesId;
  set: PulseSetId;
}

/** The names of the layouts of Pulse, for the controls and the palette. */
export const PULSE_LAYOUT_NAMES: Record<PulseRequestId | PulseTriesId | PulseSetId, string> = {
  'pr-capsule': 'Capsule',
  'pr-dialogue': 'Dialogue',
  'pr-sentence': 'Sentence',
  'pt-dialogue': 'Dialogue',
  'pt-list': 'List',
  'ps-relay': 'Relay',
  'ps-list': 'List',
};

function readPulseLayout(): PulseLayout {
  const out: PulseLayout = { request: 'pr-capsule', tries: 'pt-dialogue', set: 'ps-relay' };
  try {
    const v = JSON.parse(read(PULSE_LAYOUT_KEY) ?? '{}') as Record<string, unknown>;
    if ((PULSE_REQUEST_IDS as readonly unknown[]).includes(v.request))
      out.request = v.request as PulseRequestId;
    if ((PULSE_TRIES_IDS as readonly unknown[]).includes(v.tries))
      out.tries = v.tries as PulseTriesId;
    if ((PULSE_SET_IDS as readonly unknown[]).includes(v.set)) out.set = v.set as PulseSetId;
  } catch {
    // A broken value gives the defaults.
  }
  return out;
}

/**
 * The layouts of Moss Home, in the order of their menu (thread/homeLayouts.tsx
 * has their names and their views). The first one is the layout for a new
 * person. A new layout is one more id here and one more entry there.
 */
export const HOME_LAYOUT_IDS = ['stage', 'stage-woven', 'weave', 'margin'] as const;
export type HomeLayoutId = (typeof HOME_LAYOUT_IDS)[number];

export function isHomeLayout(value: unknown): value is HomeLayoutId {
  return (HOME_LAYOUT_IDS as readonly unknown[]).includes(value);
}

function readHomeLayout(): HomeLayoutId | null {
  const v = read(HOME_LAYOUT_KEY);
  return isHomeLayout(v) ? v : null;
}

const START_STYLE_KEY = 'rumi.moss.start.style';
const GIT_GRAPH_KEY = 'rumi.moss.git.graph';

/**
 * The looks of the graph of the Git sheet (git/Graph.tsx), in the order of their control. The first one is
 * the look for a new person.
 */
export const GIT_GRAPH_IDS = ['braid', 'tideline', 'pleats'] as const;
export type GitGraphId = (typeof GIT_GRAPH_IDS)[number];

/** The names of the looks of the graph, for the control and the palette. */
export const GIT_GRAPH_NAMES: Record<GitGraphId, string> = {
  braid: 'Braid',
  tideline: 'Tideline',
  pleats: 'Pleats',
};

export function isGitGraph(value: unknown): value is GitGraphId {
  return (GIT_GRAPH_IDS as readonly unknown[]).includes(value);
}
const AT_START_KEY = 'rumi.moss.start.at';

/**
 * The styles of the start screen (start/Start.tsx), in the order of their
 * control. The first one is the style for a new person.
 */
export const START_STYLE_IDS = ['sentence', 'threads', 'ledger'] as const;
export type StartStyleId = (typeof START_STYLE_IDS)[number];

/** The names of the styles of the start screen, for the control and the palette. */
export const START_STYLE_NAMES: Record<StartStyleId, string> = {
  sentence: 'Sentence',
  threads: 'Threads',
  ledger: 'Ledger',
};

export function isStartStyle(value: unknown): value is StartStyleId {
  return (START_STYLE_IDS as readonly unknown[]).includes(value);
}

/**
 * What Moss shows when it opens with no project in its launch context: the
 * start screen ("start", the first choice), or the last project, in its
 * Home ("last").
 */
export const AT_START_IDS = ['start', 'last'] as const;
export type AtStartId = (typeof AT_START_IDS)[number];

/** The names of the choices of "At start", for the palette and a Settings page. */
export const AT_START_NAMES: Record<AtStartId, string> = {
  start: 'Show the start screen',
  last: 'Open the last project',
};

export function isAtStart(value: unknown): value is AtStartId {
  return (AT_START_IDS as readonly unknown[]).includes(value);
}

/**
 * The light of a change of room (light.ts, Light.tsx): its style and its
 * colors. The first id of each is the choice for a new person: Bevel, and
 * the colors of each room. light.ts has their names.
 */
export const LIGHT_STYLE_IDS = ['bevel', 'lamp', 'corners'] as const;
export type LightStyleId = (typeof LIGHT_STYLE_IDS)[number];
export const LIGHT_COLOR_IDS = [
  'room',
  'pearl',
  'daybreak',
  'lagoon',
  'nightfall',
  'frost',
] as const;
export type LightColorsId = (typeof LIGHT_COLOR_IDS)[number];
const LIGHT_STYLE_KEY = 'rumi.moss.light.style';
const LIGHT_COLORS_KEY = 'rumi.moss.light.colors';

export function isLightStyle(value: unknown): value is LightStyleId {
  return (LIGHT_STYLE_IDS as readonly unknown[]).includes(value);
}

export function isLightColors(value: unknown): value is LightColorsId {
  return (LIGHT_COLOR_IDS as readonly unknown[]).includes(value);
}

function readLight(): { lightStyle: LightStyleId | null; lightColors: LightColorsId | null } {
  const style = read(LIGHT_STYLE_KEY);
  const colors = read(LIGHT_COLORS_KEY);
  return {
    lightStyle: isLightStyle(style) ? style : null,
    lightColors: isLightColors(colors) ? colors : null,
  };
}

/**
 * The styles of the switcher (⌃⌘M), in the order of their commands
 * (switcher/model.ts has their names). The first one is the style for a new
 * person. A new style is one more id here and one more entry there.
 */
export const SWITCHER_STYLE_IDS = ['bead-pull', 'shuttle', 'rail-breath'] as const;
export type SwitcherStyleId = (typeof SWITCHER_STYLE_IDS)[number];
const SWITCHER_KEY = 'rumi.moss.switcher';

export function isSwitcherStyle(value: unknown): value is SwitcherStyleId {
  return (SWITCHER_STYLE_IDS as readonly unknown[]).includes(value);
}

function readSwitcherStyle(): SwitcherStyleId | null {
  const v = read(SWITCHER_KEY);
  return isSwitcherStyle(v) ? v : null;
}

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // The choice stays for this page only.
  }
}

function readRoom(): Room {
  const v = read(ROOM_KEY);
  if (v === 'vscode' || v === 'pulse' || (v !== null && isIde(v))) return v;
  // Moss continues the IDE that you used last.
  return readLast() ?? 'home';
}

/**
 * The saved theme choice of an IDE, or its first choice ("auto"). A theme id
 * of the time before the themes of Moss changes to the theme that took its place.
 */
export function savedTheme(ide: IdeId): ThemeChoice {
  const v = read(themeKey(ide));
  if (v === 'auto' || (v !== null && isThemeId(v))) return v;
  if (v !== null && OLD_THEMES[v]) return OLD_THEMES[v] as ThemeId;
  return ideDef(ide).theme;
}

/** The appearance of macOS, as the page sees it (null outside a browser). */
const macDark =
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : null;

/**
 * The finish of the system: Dark or Pastel, as macOS is. Outside a browser,
 * the finish of the Rumi desktop (Midnight is Dark, Pastel is Pastel).
 */
function desktopMode(): ThreadMode {
  if (macDark) return macDark.matches ? 'dark' : 'pastel';
  return useThemeStore.getState().theme === 'pastel' ? 'pastel' : 'dark';
}

// ---- Settings: the finish of Moss -----------------------------------------------------------------

/**
 * The finish of every room of Moss: "system" (the first choice: Dark or
 * Pastel, as the Rumi desktop is), "dark" or "pastel". The store keeps the
 * finish in effect as `desktop`: the theme "auto" of each IDE, Moss Home, the
 * start screen and Pulse follow it.
 */
export const FINISH_IDS = ['system', 'dark', 'pastel'] as const;
export type FinishId = (typeof FINISH_IDS)[number];
const FINISH_KEY = 'rumi.moss.finish';

export function isFinish(value: unknown): value is FinishId {
  return (FINISH_IDS as readonly unknown[]).includes(value);
}

function readFinish(): FinishId | null {
  const v = read(FINISH_KEY);
  return isFinish(v) ? v : null;
}

/** The finish in effect for a choice: Dark or Pastel, or the finish of the desktop. */
function finishMode(finish: FinishId | null): ThreadMode {
  return finish === 'dark' || finish === 'pastel' ? finish : desktopMode();
}

/** The design tokens of Rumi on the page take the finish of Moss too (the menus, the toasts). */
function paintFinish(mode: ThreadMode): void {
  if (typeof document === 'undefined') return;
  document.documentElement.dataset.theme = mode === 'pastel' ? 'pastel' : 'midnight';
}

/** The finish of Moss now: the one that you chose, or the first one (as the system is). */
export function finishOf(s: MossStore = useMoss.getState()): FinishId {
  return s.finish ?? FINISH_IDS[0];
}

/** Choose the finish of Moss. The choice stays; an unknown id changes nothing. */
export function setFinish(id: string): void {
  if (!isFinish(id)) return;
  write(FINISH_KEY, id);
  const mode = finishMode(id);
  useMoss.setState({ finish: id, desktop: mode });
  paintFinish(mode);
}

/** True when a look belongs to the family of the engine of an IDE. */
function fits(ide: IdeId, look: LookId): boolean {
  return lookFits(look, familyOf(ideDef(ide).engine));
}

/** The saved look of an IDE, or its first look. */
export function savedLook(ide: IdeId): LookId {
  const v = read(lookKey(ide));
  return v !== null && isLook(v) && fits(ide, v) ? v : ideDef(ide).look;
}

function savedPrefs(ide: IdeId, look: LookId): Partial<MossPrefs> {
  const v = read(prefsKey(ide, look));
  if (!v) return {};
  try {
    return cleanPrefs(JSON.parse(v));
  } catch {
    return {};
  }
}

interface MossStore {
  room: Room;
  /** The IDE that you opened last, or null before you open one. */
  last: IdeId | null;
  /** The theme choice of each IDE that has one now (also a theme that the theme list only shows). */
  themes: Record<IdeId, ThemeChoice>;
  /** The finish in effect (the choice of Moss, or the finish of the Rumi desktop), for the choice "auto". */
  desktop: ThreadMode;
  /** Settings: the finish that you chose, or null: then as the system is (finishOf). */
  finish: FinishId | null;
  /** The look of each IDE that has one now. */
  looks: Record<IdeId, LookId>;
  /** The changed settings of each look of each IDE, by "ide.look". */
  prefs: Record<string, Partial<MossPrefs>>;
  /** Moss opens a file in the IDE that fits it: a notebook in Zeal, a Java file in Gusto. */
  fit: boolean;
  /**
   * The layout of Moss Home that you chose, or null before you choose one:
   * then Home shows the first layout, Stage (homeLayoutOf).
   */
  homeLayout: HomeLayoutId | null;
  /**
   * The style of the start screen that you chose, or null before you choose
   * one: then the start screen shows the first style, Sentence (startStyleOf).
   */
  startStyle: StartStyleId | null;
  /** The look of the graph of the Git sheet that you chose, or null: then Braid (gitGraphOf). */
  gitGraph: GitGraphId | null;
  /** What Moss shows when it opens that you chose, or null: the start screen (atStartOf). */
  atStart: AtStartId | null;
  /** The light of a change of room that you chose, or null: then Bevel (lightStyleOf). */
  lightStyle: LightStyleId | null;
  /** The colors of the light that you chose, or null: then each room its own (lightColorsOf). */
  lightColors: LightColorsId | null;
  /** The style of the switcher (⌃⌘M) that you chose, or null: then Bead pull (switcherStyleOf). */
  switcher: SwitcherStyleId | null;
  /** Pulse: its room shows on the rail. ⌃⌘5 and the palette open it in each case. */
  pulseOnRail: boolean;
  /** Pulse: the layouts of its request page, of the tries and of a set (Settings). */
  pulseLayout: PulseLayout;
}

function readLast(): IdeId | null {
  const v = read(LAST_KEY);
  return v !== null && isIde(v) ? v : null;
}

function readStartStyle(): StartStyleId | null {
  const v = read(START_STYLE_KEY);
  return isStartStyle(v) ? v : null;
}

function readGitGraph(): GitGraphId | null {
  const v = read(GIT_GRAPH_KEY);
  return isGitGraph(v) ? v : null;
}

function readAtStart(): AtStartId | null {
  const v = read(AT_START_KEY);
  return isAtStart(v) ? v : null;
}

export const useMoss = create<MossStore>(() => ({
  room: readRoom(),
  last: readLast(),
  themes: {},
  // Settings: the finish of Moss, or the finish of the desktop.
  desktop: finishMode(readFinish()),
  finish: readFinish(),
  looks: {},
  prefs: {},
  fit: read(FIT_KEY) !== 'off',
  homeLayout: readHomeLayout(),
  startStyle: readStartStyle(),
  gitGraph: readGitGraph(),
  atStart: readAtStart(),
  ...readLight(),
  switcher: readSwitcherStyle(),
  pulseOnRail: read(PULSE_RAIL_KEY) !== 'off',
  pulseLayout: readPulseLayout(),
}));

// "auto" follows the desktop: a change of the desktop theme changes the finish.
// Settings: unless you chose Dark or Pastel for Moss.
useThemeStore.subscribe((s, before) => {
  if (s.theme === before.theme) return;
  const mode = finishMode(useMoss.getState().finish);
  useMoss.setState({ desktop: mode });
  paintFinish(mode);
});
// The finish paints the page at once: a choice of Settings, or the appearance of macOS.
paintFinish(useMoss.getState().desktop);

// "Follow the system": a change of the appearance of macOS changes the finish at once.
macDark?.addEventListener('change', () => {
  if (finishOf() !== 'system') return;
  const mode = finishMode(null);
  useMoss.setState({ desktop: mode });
  paintFinish(mode);
});

// The open files follow the IDE that Moss shows first.
const first = useMoss.getState().room;
setIde(isIde(first) ? first : FIRST_IDE);

/** Show a room of Moss. An IDE gets its own open files back. */
export function openRoom(room: Room): void {
  write(ROOM_KEY, room);
  if (isIde(room)) {
    write(LAST_KEY, room);
    // The room changes first. Then the tabs of the IDE come back, and what
    // listens to the tab in front already sees the new room (the fit of a file).
    useMoss.setState({ room, last: room });
    setIde(room);
  } else useMoss.setState({ room });
}

/**
 * The theme choice of an IDE now: a theme, or "auto". A theme of an extension that is off is not a
 * theme now; the choice stays, and works again when the extension is on.
 */
export function themeChoiceOf(ide: IdeId, s: MossStore = useMoss.getState()): ThemeChoice {
  const now = s.themes[ide];
  return now !== undefined && (now === 'auto' || isThemeId(now)) ? now : savedTheme(ide);
}

/** Forget the theme choices that are gone for good (the themes of a removed extension). */
export function forgetThemes(gone: (id: string) => boolean): void {
  for (const { id } of IDES) {
    const choice = useMoss.getState().themes[id] ?? read(themeKey(id));
    if (choice && gone(choice)) setTheme(id, 'auto');
  }
}

/** The theme of an IDE now. "auto" gives its Dark or its Pastel, as the desktop is. */
export function themeOf(ide: IdeId, s: MossStore = useMoss.getState()): ThemeId {
  const choice = themeChoiceOf(ide, s);
  return choice === 'auto' ? threadTheme(ide, s.desktop) : choice;
}

/**
 * Set the theme of an IDE: a theme or "auto". "keep: false" only shows it,
 * as the theme list does while you move in it; "keep: true" saves it.
 */
export function setTheme(ide: IdeId, id: string, keep = true): void {
  if (id !== 'auto' && !isThemeId(id)) return;
  if (keep) write(themeKey(ide), id);
  useMoss.setState((s) => ({ themes: { ...s.themes, [ide]: id } }));
}

/** Go back to the saved theme of an IDE, after the theme list only showed others. */
export function restoreTheme(ide: IdeId): void {
  useMoss.setState((s) => ({ themes: { ...s.themes, [ide]: savedTheme(ide) } }));
}

/** The look of an IDE now. */
export function lookOf(ide: IdeId, s: MossStore = useMoss.getState()): LookId {
  return s.looks[ide] ?? savedLook(ide);
}

/** Show an IDE in another look. Its open files, its theme and its kernel stay. */
export function setLook(ide: IdeId, look: LookId): void {
  if (!fits(ide, look)) return;
  write(lookKey(ide), look);
  useMoss.setState((s) => ({ looks: { ...s.looks, [ide]: look } }));
}

/** The settings of the look of an IDE now. */
export function prefsOf(ide: IdeId, s: MossStore = useMoss.getState()): MossPrefs {
  const look = lookOf(ide, s);
  const key = `${ide}.${look}`;
  return { ...lookDefaults(look), ...(s.prefs[key] ?? savedPrefs(ide, look)) };
}

/** Change one setting of the look of an IDE now. The look keeps it. */
export function setPref<K extends PrefKey>(ide: IdeId, key: K, value: MossPrefs[K]): void {
  const look = lookOf(ide);
  const id = `${ide}.${look}`;
  const changed = { ...(useMoss.getState().prefs[id] ?? savedPrefs(ide, look)), [key]: value };
  write(prefsKey(ide, look), JSON.stringify(changed));
  useMoss.setState((s) => ({ prefs: { ...s.prefs, [id]: changed } }));
}

/** Turn a setting of the look of an IDE on or off. */
export function togglePref(ide: IdeId, key: PrefKey): void {
  const now = prefsOf(ide)[key];
  if (typeof now === 'boolean') setPref(ide, key, !now as never);
}

/** The settings of the look of an IDE, for a component. */
export function usePrefs(ide: IdeId): MossPrefs {
  return useMoss(useShallow((s) => prefsOf(ide, s)));
}

/** Moss opens each file in the IDE that fits it, or not. */
export function setFit(on: boolean): void {
  write(FIT_KEY, on ? 'on' : 'off');
  useMoss.setState({ fit: on });
}

/** The layout of Moss Home now: the one that you chose, or the first one (Stage). */
export function homeLayoutOf(s: MossStore = useMoss.getState()): HomeLayoutId {
  return s.homeLayout ?? HOME_LAYOUT_IDS[0];
}

/** Show Moss Home in another layout. The choice stays; an unknown id changes nothing. */
export function setHomeLayout(id: string): void {
  if (!isHomeLayout(id)) return;
  write(HOME_LAYOUT_KEY, id);
  useMoss.setState({ homeLayout: id });
}

/** The style of the start screen now: the one that you chose, or the first one (Sentence). */
export function startStyleOf(s: MossStore = useMoss.getState()): StartStyleId {
  return s.startStyle ?? START_STYLE_IDS[0];
}

/** Show the start screen in another style. The choice stays; an unknown id changes nothing. */
export function setStartStyle(id: string): void {
  if (!isStartStyle(id)) return;
  write(START_STYLE_KEY, id);
  useMoss.setState({ startStyle: id });
}

/** The look of the graph of the Git sheet now: the one that you chose, or the first one (Braid). */
export function gitGraphOf(s: MossStore = useMoss.getState()): GitGraphId {
  return s.gitGraph ?? GIT_GRAPH_IDS[0];
}

/** Show the graph of the Git sheet in another look. The choice stays; an unknown id changes nothing. */
export function setGitGraph(id: string): void {
  if (!isGitGraph(id)) return;
  write(GIT_GRAPH_KEY, id);
  useMoss.setState({ gitGraph: id });
}

/** What Moss shows when it opens now: the one that you chose, or the first one (the start screen). */
export function atStartOf(s: MossStore = useMoss.getState()): AtStartId {
  return s.atStart ?? AT_START_IDS[0];
}

/** Choose what Moss shows when it opens. The choice stays; an unknown id changes nothing. */
export function setAtStart(id: string): void {
  if (!isAtStart(id)) return;
  write(AT_START_KEY, id);
  useMoss.setState({ atStart: id });
}

/** The light of a change of room now: the one that you chose, or the first one (Bevel). */
export function lightStyleOf(s: MossStore = useMoss.getState()): LightStyleId {
  return s.lightStyle ?? LIGHT_STYLE_IDS[0];
}

/** Choose the light of a change of room. The choice stays; an unknown id changes nothing. */
export function setLightStyle(id: string): void {
  if (!isLightStyle(id)) return;
  write(LIGHT_STYLE_KEY, id);
  useMoss.setState({ lightStyle: id });
}

/** The colors of the light now: the ones that you chose, or the colors of each room. */
export function lightColorsOf(s: MossStore = useMoss.getState()): LightColorsId {
  return s.lightColors ?? LIGHT_COLOR_IDS[0];
}

/** Choose the colors of the light: "room" (each room its own) or a named set. An unknown id changes nothing. */
export function setLightColors(id: string): void {
  if (!isLightColors(id)) return;
  write(LIGHT_COLORS_KEY, id);
  useMoss.setState({ lightColors: id });
}

/** The style of the switcher (⌃⌘M) now: the one that you chose, or the first one (Bead pull). */
export function switcherStyleOf(s: MossStore = useMoss.getState()): SwitcherStyleId {
  return s.switcher ?? SWITCHER_STYLE_IDS[0];
}

/** Change the style of the switcher (⌃⌘M). The choice stays; an unknown id changes nothing. */
export function setSwitcherStyle(id: string): void {
  if (!isSwitcherStyle(id)) return;
  write(SWITCHER_KEY, id);
  useMoss.setState({ switcher: id });
}

// ---- Pulse: its room on the rail ----------------------------------------------------------------

/** The room of Pulse shows on the rail (true at first). */
export function pulseOnRailOf(s: MossStore = useMoss.getState()): boolean {
  return s.pulseOnRail;
}

/** Show the room of Pulse on the rail, or not. The choice stays; ⌃⌘5 and the palette still open it. */
export function setPulseOnRail(on: boolean): void {
  write(PULSE_RAIL_KEY, on ? 'on' : 'off');
  useMoss.setState({ pulseOnRail: on });
}

/** The layouts of Pulse now. */
export function pulseLayoutOf(s: MossStore = useMoss.getState()): PulseLayout {
  return s.pulseLayout;
}

/** Choose one layout of Pulse. An unknown id changes nothing; the choice stays. */
export function setPulseLayout(id: string): void {
  const now = useMoss.getState().pulseLayout;
  let next: PulseLayout | null = null;
  if ((PULSE_REQUEST_IDS as readonly string[]).includes(id))
    next = { ...now, request: id as PulseRequestId };
  else if ((PULSE_TRIES_IDS as readonly string[]).includes(id))
    next = { ...now, tries: id as PulseTriesId };
  else if ((PULSE_SET_IDS as readonly string[]).includes(id))
    next = { ...now, set: id as PulseSetId };
  if (!next) return;
  write(PULSE_LAYOUT_KEY, JSON.stringify(next));
  useMoss.setState({ pulseLayout: next });
}

/**
 * Go to another IDE, with the file in front: it opens there too, unless the
 * other IDE cannot show it (a notebook shows only in a notebook IDE). The
 * terminals, the kernels and the consents of the repo stay as they are.
 */
export function switchTo(ide: IdeId): void {
  if (!isIde(ide)) return;
  const s = useCode.getState();
  const front = s.active ? s.tabs.find((t) => t.id === s.active) : undefined;
  openRoom(ide);
  if (!front || front.binary || front.error) return;
  const notebook = isNotebook(front.path);
  // A request of Pulse (.http) shows in each IDE, as its request page.
  const request = front.path.toLowerCase().endsWith('.http');
  if (request || notebook === (ideDef(ide).engine === 'notebook')) showTab(front.id);
}
