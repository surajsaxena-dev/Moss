/**
 * The state of Moss itself: the room that it shows (Moss Home, an IDE, or
 * the VS Code of this computer), and the theme, the look and the settings of
 * each IDE. The choices stay in the storage of this browser.
 */
import { create } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import { useThemeStore } from '../theme.ts';
import { FIRST_IDE, familyOf, type IdeId, ideDef, isIde } from './ides.ts';
import {
  cleanPrefs,
  isLook,
  type LookId,
  lookDefaults,
  lookFits,
  type MossPrefs,
  type PrefKey,
} from './looks.ts';
import { setIde, showTab, useCode } from './store.ts';
import {
  isThemeId,
  OLD_THEMES,
  type ThemeChoice,
  type ThemeId,
  type ThreadMode,
  threadTheme,
} from './themes.ts';

/** The page of Moss: Moss Home, an IDE (its id), or the VS Code of this computer. */
export type Room = 'home' | 'vscode' | IdeId;

const ROOM_KEY = 'rumi.moss.room';
const LAST_KEY = 'rumi.moss.last';
const themeKey = (ide: IdeId) => `rumi.moss.theme.${ide}`;
const lookKey = (ide: IdeId) => `rumi.moss.look.${ide}`;
const prefsKey = (ide: IdeId, look: LookId) => `rumi.moss.prefs.${ide}.${look}`;
const FIT_KEY = 'rumi.moss.fit';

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
  if (v === 'vscode' || (v !== null && isIde(v))) return v;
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

/** The finish of the desktop: Midnight is Dark, Pastel is Pastel. */
function desktopMode(): ThreadMode {
  return useThemeStore.getState().theme === 'pastel' ? 'pastel' : 'dark';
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
  /** The finish of the Rumi desktop, for the choice "auto". */
  desktop: ThreadMode;
  /** The look of each IDE that has one now. */
  looks: Record<IdeId, LookId>;
  /** The changed settings of each look of each IDE, by "ide.look". */
  prefs: Record<string, Partial<MossPrefs>>;
  /** Moss opens a file in the IDE that fits it: a notebook in Zeal, a Java file in Gusto. */
  fit: boolean;
}

function readLast(): IdeId | null {
  const v = read(LAST_KEY);
  return v !== null && isIde(v) ? v : null;
}

export const useMoss = create<MossStore>(() => ({
  room: readRoom(),
  last: readLast(),
  themes: {},
  desktop: desktopMode(),
  looks: {},
  prefs: {},
  fit: read(FIT_KEY) !== 'off',
}));

// "auto" follows the desktop: a change of the desktop theme changes the finish.
useThemeStore.subscribe((s, before) => {
  if (s.theme !== before.theme) useMoss.setState({ desktop: desktopMode() });
});

// The open files follow the IDE that Moss shows first.
const first = useMoss.getState().room;
setIde(isIde(first) ? first : FIRST_IDE);

/** Show a room of Moss. An IDE gets its own open files back. */
export function openRoom(room: Room): void {
  write(ROOM_KEY, room);
  if (isIde(room)) {
    write(LAST_KEY, room);
    setIde(room);
    useMoss.setState({ room, last: room });
  } else useMoss.setState({ room });
}

/** The theme choice of an IDE now: a theme, or "auto". */
export function themeChoiceOf(ide: IdeId, s: MossStore = useMoss.getState()): ThemeChoice {
  return s.themes[ide] ?? savedTheme(ide);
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
  const notebook = front.path.toLowerCase().endsWith('.ipynb');
  if (notebook === (ideDef(ide).engine === 'notebook')) showTab(front.id);
}
