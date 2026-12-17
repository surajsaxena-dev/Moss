/**
 * The keys of the debugger in each IDE: the keys of VS Code in Soul, of
 * IntelliJ IDEA in Gusto, of Spyder in Atman. The same keys work in the
 * editor and in the rest of the IDE (Moss.tsx). In the editor, devmarks.ts
 * runs them first, so the editor does not use them for itself.
 *
 * - `keyAction` is pure: a key and a keymap give an action, or null.
 * - `debugKey` does the action. It returns true only when it did something.
 * - A key in a text field outside the editor is not a key of the debugger.
 */
import { useAccess } from '../kernel/access.ts';
import { useWorld } from '../kernel/world.ts';
import { toast } from '../ui/toast.ts';
import { showBottom, showTop, toggleView } from './atmanui.ts';
import {
  control,
  type DebugTarget,
  debugLanguageOf,
  frontRun,
  loadTargets,
  type RunMode,
  restartRun,
  startRun,
  stopRun,
  toggleBreakpoint,
  useDebug,
  useDebugUi,
} from './debug.ts';
import { save, stateOf } from './docs.ts';
import type { IdeDef, Keymap } from './ides.ts';
import { configFor, hasDebugger, launchTarget, loadLaunch, useLaunch } from './launchjson.ts';
import { showSide, toggleSide } from './pins/store.ts';
import { getTab, useCode } from './store.ts';

export type DebugAction =
  /** Start the file in front with the debugger, or continue at a pause (F5 of VS Code). */
  | 'start'
  /** Start the file in front with the debugger (Gusto, Atman). */
  | 'debug'
  /** Run the file in front with the watch (Gusto: Run). */
  | 'run-watch'
  | 'continue'
  | 'pause'
  | 'stop'
  | 'restart'
  | 'step-over'
  | 'step-into'
  | 'step-out'
  | 'toggle-breakpoint'
  | 'show-side';

/** A key: the code of the key ("F5", "KeyD", "Digit5") and its modifiers. */
interface Combo {
  code: string;
  meta?: boolean;
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
}

/** The keys of each keymap: [the key, the action, the label of the key]. */
const KEYS: Record<Keymap, ReadonlyArray<readonly [Combo, DebugAction, string]>> = {
  vscode: [
    [{ code: 'F5' }, 'start', 'F5'],
    [{ code: 'F6' }, 'pause', 'F6'],
    [{ code: 'F5', shift: true }, 'stop', '⇧F5'],
    [{ code: 'F5', shift: true, meta: true }, 'restart', '⇧⌘F5'],
    [{ code: 'F10' }, 'step-over', 'F10'],
    [{ code: 'F11' }, 'step-into', 'F11'],
    [{ code: 'F11', shift: true }, 'step-out', '⇧F11'],
    [{ code: 'F9' }, 'toggle-breakpoint', 'F9'],
    [{ code: 'KeyD', shift: true, meta: true }, 'show-side', '⇧⌘D'],
  ],
  intellij: [
    [{ code: 'KeyD', ctrl: true }, 'debug', '⌃D'],
    [{ code: 'KeyR', ctrl: true }, 'run-watch', '⌃R'],
    [{ code: 'F8' }, 'step-over', 'F8'],
    [{ code: 'F7' }, 'step-into', 'F7'],
    [{ code: 'F8', shift: true }, 'step-out', '⇧F8'],
    [{ code: 'KeyR', alt: true, meta: true }, 'continue', '⌥⌘R'],
    [{ code: 'F2', meta: true }, 'stop', '⌘F2'],
    [{ code: 'F8', meta: true }, 'toggle-breakpoint', '⌘F8'],
    [{ code: 'Digit5', meta: true }, 'show-side', '⌘5'],
  ],
  spyder: [
    [{ code: 'F5', meta: true }, 'debug', '⌘F5'],
    [{ code: 'F12', meta: true }, 'continue', '⌘F12'],
    [{ code: 'F10', meta: true }, 'step-over', '⌘F10'],
    [{ code: 'F11', meta: true }, 'step-into', '⌘F11'],
    [{ code: 'F11', shift: true, meta: true }, 'step-out', '⇧⌘F11'],
    [{ code: 'F12', shift: true, meta: true }, 'stop', '⇧⌘F12'],
    [{ code: 'F12' }, 'toggle-breakpoint', 'F12'],
  ],
  jupyter: [],
};

/** The parts of a key event that the keys need. */
export interface KeyLike {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/** The code of a key: the physical key, or a code made from the key for an event with no code. */
function codeOf(e: KeyLike): string {
  if (e.code) return e.code;
  if (/^F\d{1,2}$/.test(e.key)) return e.key;
  if (/^[a-z]$/i.test(e.key)) return `Key${e.key.toUpperCase()}`;
  if (/^\d$/.test(e.key)) return `Digit${e.key}`;
  return e.key;
}

/** The action of a key in a keymap, or null. The modifiers must be the same. */
export function keyAction(e: KeyLike, keymap: Keymap): DebugAction | null {
  const code = codeOf(e);
  for (const [k, action] of KEYS[keymap]) {
    if (
      k.code === code &&
      !!k.meta === e.metaKey &&
      !!k.ctrl === e.ctrlKey &&
      !!k.alt === e.altKey &&
      !!k.shift === e.shiftKey
    )
      return action;
  }
  return null;
}

/** The label of the key of an action in a keymap ("F10", "⌘F8"), or null. */
export function keyLabel(keymap: Keymap, action: DebugAction): string | null {
  for (const [, a, label] of KEYS[keymap]) if (a === action) return label;
  // Continue has the key of the start in VS Code.
  if (action === 'continue' && keymap === 'vscode') return 'F5';
  return null;
}

/** True when the key goes to a text field (an input, a text area, or text that you edit). */
function inTextField(e: KeyboardEvent): boolean {
  const t = (e.composedPath?.()[0] ?? e.target) as Element | null;
  if (!t || typeof (t as HTMLElement).tagName !== 'string') return false;
  const el = t as HTMLElement;
  return (
    el.tagName === 'INPUT' ||
    el.tagName === 'TEXTAREA' ||
    el.tagName === 'SELECT' ||
    el.isContentEditable === true
  );
}

/**
 * True when the key goes to a text field that is not the text of the code
 * editor: a search field, the commit message, a terminal. A key that runs
 * code does nothing there.
 */
export function inOtherTextField(e: KeyboardEvent): boolean {
  if (!inTextField(e)) return false;
  const t = (e.composedPath?.()[0] ?? e.target) as HTMLElement;
  return !t.closest?.('.cm-content');
}

/** The repo of the IDE in front: the repo of the store, of the tab in front, or the first island. */
function repoNow(repoId: string | null): string | null {
  if (repoId) return repoId;
  const s = useCode.getState();
  const tab = s.active ? getTab(s.active) : undefined;
  return tab?.repoId ?? useWorld.getState().islands[0]?.repoId ?? null;
}

/** The tab in front, when it is a file of the repo. */
function frontTab(repoId: string) {
  const s = useCode.getState();
  const tab = s.active ? getTab(s.active) : undefined;
  return tab && tab.repoId === repoId && !tab.loading && !tab.binary ? tab : null;
}

/** Show the side view "Run and Debug" (in Atman: the pane "Debugger"). */
export function showDebugSide(def: IdeDef): void {
  if (def.engine === 'science') showTop('debugger');
  else showSide('debug');
}

/** Show the side view "Run and Debug", or hide it when it shows (the keys of the view toggle it). */
export function toggleDebugSide(def: IdeDef): void {
  if (def.engine === 'science') toggleView('debugger');
  else toggleSide('debug');
}

/** Show the Debug panel (in Atman: the pane "Debug"). */
export function showDebugPanel(def: IdeDef, view: 'output' | 'flame' = 'output'): void {
  useDebugUi.setState({ panelView: view });
  if (def.engine === 'science') showBottom('debug');
  else useCode.setState({ panel: true, panelTab: 'debug' });
}

/** Show the flame view: the Profile panel (in Atman: the Debug pane with its flame view). */
export function showFlame(def: IdeDef): void {
  if (def.engine === 'science') showDebugPanel(def, 'flame');
  else useCode.setState({ panel: true, panelTab: 'profile' });
}

/** The program of a target as a key: "node:tools/demo.js". */
export function targetKey(t: { language: string; program: string; project?: string }): string {
  return `${t.language}:${t.project ? `${t.project}|` : ''}${t.program}`;
}

/** The choice "the file in front" of the start area. */
export const FRONT_FILE = 'front';

/**
 * The program of a file: the file (Node, Python), its package folder (Go),
 * or its main class from the programs of the repo (Java).
 */
export function fileTarget(path: string, targets: readonly DebugTarget[]): DebugTarget | null {
  const language = debugLanguageOf(path);
  if (!language) return null;
  if (language === 'go') {
    const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '.';
    return { language, program: dir, label: 'a main package' };
  }
  if (language === 'java')
    return targets.find((t) => t.language === 'java' && t.label === path) ?? null;
  return { language, program: path, label: path };
}

/** The program of a file. For a Java file, the programs of the repo load first. */
async function targetOfFile(repoId: string, path: string): Promise<DebugTarget | null> {
  if (debugLanguageOf(path) === 'java' && !useDebug.getState().targets[repoId])
    await loadTargets(repoId);
  return fileTarget(path, useDebug.getState().targets[repoId]?.targets ?? []);
}

/**
 * The program to start with a key or a command. It is the program that you
 * chose in the start area of Run and Debug, else the file in front (for a
 * file that Moss does not run itself: its configuration in launch.json). Null
 * when there is none: a key never starts a program that you did not choose.
 */
export async function programToStart(repoId: string): Promise<DebugTarget | null> {
  const chosen = useDebugUi.getState().program[repoId];
  const launch = async () => useLaunch.getState().repos[repoId] ?? (await loadLaunch(repoId));
  if (chosen?.startsWith('extension:')) {
    const found = (await launch())?.configs.find((c) => targetKey(launchTarget(c)) === chosen);
    if (found && !found.why) return launchTarget(found);
  } else if (chosen && chosen !== FRONT_FILE) {
    if (!useDebug.getState().targets[repoId]) await loadTargets(repoId);
    const list = useDebug.getState().targets[repoId]?.targets ?? [];
    const t = list.find((x) => targetKey(x) === chosen);
    if (t) return t;
  }
  const tab = frontTab(repoId);
  if (!tab) return null;
  const config = hasDebugger(tab.path) ? configFor(tab.path, (await launch()) ?? undefined) : null;
  if (config) return launchTarget(config);
  const t = await targetOfFile(repoId, tab.path);
  if (!t && debugLanguageOf(tab.path) === 'java')
    toast(`Moss found no main method in ${tab.path.split('/').pop()}.`, { tone: 'error' });
  return t;
}

/**
 * Start a program with the debugger, with the watch or with a profile. With
 * no target, the file in front starts. A file in front with changes saves
 * first, so the run has your text.
 */
export async function startProgram(
  repoId: string,
  mode: RunMode,
  def: IdeDef,
  target?: DebugTarget,
): Promise<boolean> {
  if (useAccess.getState().repos[repoId]?.shell !== true) {
    showDebugSide(def);
    toast('A run starts your code as you. Allow terminals for this repo first.', {
      tone: 'error',
    });
    return false;
  }
  const program = target ?? (await programToStart(repoId));
  if (!program) {
    showDebugSide(def);
    toast('Open a file to run it. Or choose a program in Run and Debug, then start it there.');
    return false;
  }
  const tab = frontTab(repoId);
  const ext = program.language === 'extension';
  if (tab?.dirty && (ext || program.program === tab.path)) await save(tab.id);
  const how = ext ? 'debug' : mode;
  const info = await startRun(repoId, program, how);
  if (!info) return false;
  if (how === 'profile') showFlame(def);
  else showDebugSide(def);
  return true;
}

/** The place of the caret in the editor: the file (null for a file with no debugger) and the line. */
export interface EditorPlace {
  path: string | null;
  line: number;
}

/** The line of the caret in the file in front, from its state. */
function caretLine(tabId: string): number | null {
  const state = stateOf(tabId);
  if (!state) return null;
  return state.doc.lineAt(state.selection.main.head).number;
}

/** The place for a breakpoint: the caret in the editor, or the caret of the file in front. */
function placeOf(repoId: string, at: EditorPlace | null): { path: string; line: number } | null {
  if (at) return at.path && hasDebugger(at.path) ? { path: at.path, line: at.line } : null;
  const tab = frontTab(repoId);
  if (!tab || !hasDebugger(tab.path)) return null;
  const line = caretLine(tab.id);
  return line === null ? null : { path: tab.path, line };
}

/** Do an action for a repo. True when it did something. */
export function runAction(
  action: DebugAction,
  def: IdeDef,
  repoId: string,
  at: EditorPlace | null = null,
): boolean {
  const run = frontRun(repoId);
  const live = run && run.state !== 'ended' ? run : null;
  const paused = live?.state === 'paused';
  switch (action) {
    case 'start':
      if (paused && live) {
        void control(live.id, 'continue');
        return true;
      }
      if (live) return false;
      void startProgram(repoId, 'debug', def);
      return true;
    case 'debug':
    case 'run-watch': {
      const mode: RunMode = action === 'debug' ? 'debug' : 'watch';
      const tab = frontTab(repoId);
      if (live && tab && live.mode === mode && live.program === tab.path) {
        void restartRun(live.id);
        return true;
      }
      void startProgram(repoId, mode, def);
      return true;
    }
    case 'continue':
      if (!paused || !live) return false;
      void control(live.id, 'continue');
      return true;
    case 'pause':
      if (live?.state !== 'running' || live.mode === 'profile') return false;
      void control(live.id, 'pause');
      return true;
    case 'stop':
      if (!live) return false;
      void stopRun(live.id);
      return true;
    case 'restart':
      if (!run) return false;
      void restartRun(run.id);
      return true;
    case 'step-over':
    case 'step-into':
    case 'step-out':
      if (!paused || !live) return false;
      void control(
        live.id,
        action === 'step-over' ? 'next' : action === 'step-into' ? 'stepIn' : 'stepOut',
      );
      return true;
    case 'toggle-breakpoint': {
      const place = placeOf(repoId, at);
      if (!place) return false;
      toggleBreakpoint(repoId, place.path, place.line);
      return true;
    }
    case 'show-side':
      toggleDebugSide(def);
      return true;
  }
}

/**
 * A key of the debugger in an IDE. `at` is the caret of the editor when the
 * key comes from the editor. Returns true only for a key that did something.
 */
export function debugKey(
  e: KeyboardEvent,
  def: IdeDef,
  repoId: string | null,
  at: EditorPlace | null = null,
): boolean {
  if (e.defaultPrevented || e.isComposing || def.engine === 'notebook') return false;
  const action = keyAction(e, def.keymap);
  if (!action) return false;
  if (!at && inTextField(e)) return false;
  const repo = repoNow(repoId);
  if (!repo) return false;
  return runAction(action, def, repo, at);
}
