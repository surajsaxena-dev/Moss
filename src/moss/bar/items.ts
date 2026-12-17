/**
 * What each icon of the bottom bar does, and when its pane is open.
 *
 * An icon opens or focuses the existing view of its feature, at its dock place: the side view, the
 * panel, the tools, the assistant. A second click closes it. A pane of Atman holds more than one
 * view: the icon of another view brings that view to the front, and the icon of the view in front
 * hides the pane.
 *
 * The state of the panes is read one way for a view (`useSnap`, with hooks) and one way for a key
 * or a click (`snapNow`, from the stores), so the icon and its key never disagree.
 */

import { type EngineTask, useEngineTasks } from '@engine';
import type { StoreApi, UseBoundStore } from 'zustand';
import { allowAccess, useAccess } from '../../kernel/access.ts';
import { useWorld } from '../../kernel/world.ts';
import { closeAi, openAi, useAi } from '../ai/store.ts';
import { type BottomPane, type Parts, toggleView, useAtmanUi, viewShows } from '../atmanui.ts';
import { closeStore, openStore, useStore } from '../extensions/store.ts';
import { openGauge } from '../Gauge.tsx';
import { closeGit, openGit, useGit } from '../git/store.ts';
import { IDES, type IdeDef, type IdeId, ideDef, isIde } from '../ides.ts';
import { closeLanguages, openLanguages, useLanguagesUi } from '../languages/ui.ts';
import { useGustoView } from '../launch/view.ts';
import { useWindowFit } from '../layout/fit.ts';
import { paneShows, showPane, togglePane, useHidden } from '../layout/hide.ts';
import type { LookId } from '../looks.ts';
import { lookOf, openRoom, prefsOf, setPref, switchTo, useMoss } from '../moss.ts';
import { runAll, useNotebooks } from '../notebook/docs.ts';
import type { Pin, PinId } from '../pins/model.ts';
import { showSide, sideShows, toggleSide, usePins } from '../pins/store.ts';
import { toggleSheet, usePulseUi } from '../pulse/front.ts';
import { useRunCapsule } from '../RunCapsule.tsx';
import { type PanelTab, type SoulSide, useCode } from '../store.ts';
import { togglePanelTab } from '../thread/workbench.ts';
import type { ItemId } from './model.ts';

/** The IDE that an action is for, and the room in front. */
export interface Ctx {
  repoId: string | null;
  room: string;
  /** The IDE of the action: the room in front, or the IDE that you used last (from Home or Pulse). */
  def: IdeDef;
  look: LookId;
  /** True when the room in front is that IDE. */
  here: boolean;
}

/** The state that decides whether a pane is open. */
export interface Snap {
  sidebar: boolean;
  side: SoulSide;
  pins: readonly Pin[];
  /** True when the IDE in front has a view of its own in the side view (the contents of a notebook). */
  ownView: boolean;
  panel: boolean;
  panelTab: PanelTab;
  gauge: boolean;
  top: string;
  bottom: string;
  parts: Parts;
  foldedSide: boolean;
  sheet: string | null;
  /** The tools of the IDE show: in their place, or as a sheet. */
  tools: boolean;
  /** The console pane of Atman in Threadwork shows. */
  low: boolean;
  orbit: boolean;
  aiOpen: boolean;
  aiView: string;
  aiBusy: boolean;
  gitOpen: boolean;
  pulseSheet: boolean;
  languages: boolean;
  extensions: boolean;
  gustoView: 'launch' | 'code';
  gustoCloud: boolean;
  runMenu: boolean;
  tasks: readonly EngineTask[];
}

/** Read a store through a hook (a view) or through `getState` (a key): the same fields either way. */
type Read = <S, T>(store: UseBoundStore<StoreApi<S>>, pick: (s: S) => T) => T;

function readSnap(read: Read, def: IdeDef): Snap {
  const hidden = read(useHidden, (s) => s.hidden);
  const fit = read(useWindowFit, (s) => s);
  return {
    sidebar: read(useCode, (s) => s.sidebar),
    side: read(useCode, (s) => s.side),
    pins: read(usePins, (s) => s.pins),
    ownView: read(usePins, (s) => s.own),
    panel: read(useCode, (s) => s.panel),
    panelTab: read(useCode, (s) => s.panelTab),
    gauge: read(useCode, (s) => s.gauge !== null),
    top: read(useAtmanUi, (s) => s.top),
    bottom: read(useAtmanUi, (s) => s.bottom),
    parts: read(useAtmanUi, (s) => s.parts),
    foldedSide: fit.folded.side === true,
    sheet: fit.sheet,
    tools: paneShows(hidden, fit, def.id, 'tools'),
    low: paneShows(hidden, fit, def.id, 'panel'),
    orbit: read(useMoss, (s) => prefsOf(def.id, s).orbit),
    aiOpen: read(useAi, (s) => s.open),
    aiView: read(useAi, (s) => s.view),
    aiBusy: read(useAi, (s) => s.busy),
    gitOpen: read(useGit, (s) => s.openFor !== null),
    pulseSheet: read(usePulseUi, (s) => s.sheet),
    languages: read(useLanguagesUi, (s) => s.open),
    extensions: read(useStore, (s) => s.open),
    gustoView: read(useGustoView, (s) => s.view),
    gustoCloud: read(useGustoView, (s) => s.cloud),
    runMenu: read(useRunCapsule, (s) => s.menu),
    tasks: read(useEngineTasks, (s) => s.tasks),
  };
}

/** The state of the panes, for a view. */
export function useSnap(def: IdeDef): Snap {
  return readSnap((store, pick) => store(pick), def);
}

/** The state of the panes now, for a key or a click. */
export function snapNow(def: IdeDef): Snap {
  return readSnap((store, pick) => pick(store.getState()), def);
}

/** The context of an action now. */
export function ctxNow(): Ctx {
  const m = useMoss.getState();
  const here = isIde(m.room);
  const id: IdeId = here ? m.room : useCode.getState().ide;
  const def = ideDef(id);
  const repoId = useCode.getState().repoId ?? useWorld.getState().islands[0]?.repoId ?? null;
  return { repoId, room: m.room, def, look: lookOf(def.id, m), here };
}

// ---- The panes -----------------------------------------------------------------------------------------

/** True when the side view shows `id`: its pin is open, or it is the guest. */
const sideOpen = (s: Snap, id: PinId): boolean =>
  sideShows(id, s) && (!s.foldedSide || s.sheet === 'side');

/** Show the side view `id`, or put it away when it shows already (`only`: show it, never close). */
function sideView(id: PinId, only: boolean): void {
  if (only) showSide(id);
  else toggleSide(id);
}

/** Show the panel at a view, or close it when that view shows (`only`: never close). */
function panelView(s: Snap, tab: PanelTab, only: boolean): void {
  const on = s.panel && s.panelTab === tab;
  if (on && !only) togglePanelTab(tab);
  else if (!on) useCode.setState({ panel: true, panelTab: tab });
}

function focusTerminal(): void {
  window.setTimeout(
    () => document.querySelector<HTMLElement>('.xterm-helper-textarea')?.focus(),
    80,
  );
}

/** Show the tools of an IDE, or hide them when they show (`only`: never hide). */
function toolsPane(c: Ctx, s: Snap, only: boolean): void {
  if (!only) togglePane(c.def.id);
  else if (!s.tools) showPane(c.def.id);
}

// ---- The behavior of each icon ------------------------------------------------------------------------

interface Behavior {
  open(c: Ctx, s: Snap): boolean;
  /** `only`: the icon opens its pane and never closes it (from another room, or by a key that shows). */
  run(c: Ctx, s: Snap, only: boolean): void;
}

const workbench = (c: Ctx) => c.def.engine === 'workbench';
const science = (c: Ctx) => c.def.engine === 'science';
const notebook = (c: Ctx) => c.def.engine === 'notebook';

/** A view of the panel of a workbench, or a pane of the bottom pool of Atman. */
function panelOrBottom(tab: PanelTab, pane: BottomPane | null, after?: () => void): Behavior {
  return {
    open: (c, s) =>
      workbench(c)
        ? s.panel && s.panelTab === tab
        : science(c) && pane !== null && viewShows(pane, s, c.look),
    run: (c, s, only) => {
      if (workbench(c)) panelView(s, tab, only);
      else if (science(c) && pane) toggleView(pane, only);
      after?.();
    },
  };
}

const BEHAVIOR: Record<ItemId, Behavior> = {
  files: {
    // The files stand in the side view of every IDE.
    open: (c, s) => c.here && sideOpen(s, 'files'),
    run: (_c, _s, only) => sideView('files', only),
  },
  search: {
    // Atman has its own Find, in its top pool.
    open: (c, s) => (science(c) ? viewShows('find', s, c.look) : sideOpen(s, 'search')),
    run: (c, _s, only) => {
      if (science(c)) toggleView('find', only);
      else sideView('search', only);
    },
  },
  blueprint: {
    open: (c, s) => {
      if (science(c)) return viewShows('outline', s, c.look);
      if (!workbench(c)) return false;
      if (c.look === 'threadwork') return s.tools;
      return sideOpen(s, 'blueprint');
    },
    run: (c, s, only) => {
      if (science(c)) return toggleView('outline', only);
      if (!workbench(c)) return;
      if (c.look === 'threadwork') toolsPane(c, s, only);
      else sideView('blueprint', only);
    },
  },
  orbit: {
    open: (c, s) => workbench(c) && s.orbit,
    run: (c, s, only) => {
      if (!workbench(c)) return;
      if (only && s.orbit) return;
      setPref(c.def.id, 'orbit', !s.orbit);
    },
  },
  run: {
    open: (c, s) =>
      workbench(c)
        ? s.panel && s.panelTab === 'debug'
        : science(c) && viewShows('console', s, c.look),
    run: (c, s, only) => {
      if (workbench(c)) panelView(s, 'debug', only);
      else if (science(c)) toggleView('console', only);
      else if (notebook(c)) {
        // Zeal: Run runs all the cells of the notebook in front.
        const key = c.repoId ? useNotebooks.getState().active[c.repoId] : undefined;
        if (key) runAll(key);
      }
    },
  },
  debug: {
    open: (c, s) =>
      workbench(c) ? sideOpen(s, 'debug') : science(c) && viewShows('debugger', s, c.look),
    run: (c, _s, only) => {
      if (workbench(c)) sideView('debug', only);
      else if (science(c)) toggleView('debugger', only);
    },
  },
  tests: panelOrBottom('tests', 'tests'),
  terminal: panelOrBottom('terminal', 'terminal', focusTerminal),
  problems: {
    open: (c, s) =>
      workbench(c)
        ? s.panel && s.panelTab === 'problems'
        : science(c) && viewShows('problems', s, c.look),
    run: (c, s, only) => {
      if (workbench(c)) panelView(s, 'problems', only);
      else if (science(c)) toggleView('problems', only);
    },
  },
  git: {
    open: (c, s) => (workbench(c) && c.here ? sideOpen(s, 'scm') : s.gitOpen),
    run: (c, s, only) => {
      // A workbench shows the changes in its side view; the other rooms show the Git sheet.
      if (workbench(c) && c.here) return sideView('scm', only);
      if (!c.repoId) return;
      if (s.gitOpen && !only) closeGit();
      else openGit(c.repoId);
    },
  },
  gauge: {
    open: (_c, s) => s.gauge,
    run: (_c, s, only) => {
      if (s.gauge && !only) useCode.setState({ gauge: null });
      else openGauge('load');
    },
  },
  security: {
    open: (_c, s) => s.aiOpen && s.aiView === 'security',
    run: (_c, s, only) => {
      if (s.aiOpen && s.aiView === 'security' && !only) closeAi();
      else openAi('security');
    },
  },
  pulse: {
    open: (c, s) => c.room === 'pulse' || s.pulseSheet,
    run: (c, s, only) => {
      // In the room of Pulse, its icon goes back to the IDE that you used before.
      if (c.room === 'pulse') return openRoom(c.def.id);
      if (s.pulseSheet && !only) return toggleSheet();
      if (!s.pulseSheet) toggleSheet();
    },
  },
  cloud: {
    open: (c, s) => c.here && c.def.id === 'gusto' && s.gustoCloud,
    run: (c, s, only) => {
      const gusto = IDES.find((d) => d.id === 'gusto');
      if (!gusto) return;
      if (c.here && c.def.id === 'gusto' && s.gustoCloud) {
        if (!only) useGustoView.getState().setView('launch');
        return;
      }
      if (c.room !== 'gusto') switchTo('gusto');
      useGustoView.getState().openCloud();
    },
  },
  languages: {
    open: (_c, s) => s.languages,
    run: (_c, s, only) => {
      if (s.languages && !only) closeLanguages();
      else openLanguages(null);
    },
  },
  extensions: {
    open: (_c, s) => s.extensions,
    run: (_c, s, only) => {
      if (s.extensions && !only) closeStore();
      else openStore();
    },
  },
  // The extras of the IDEs.
  variables: {
    open: (c, s) => science(c) && viewShows('variables', s, c.look),
    run: (_c, _s, only) => toggleView('variables', only),
  },
  plots: {
    open: (c, s) => science(c) && viewShows('plots', s, c.look),
    run: (_c, _s, only) => toggleView('plots', only),
  },
  cells: {
    // The contents of the notebook: the view of Zeal in the side view.
    open: (c, s) => notebook(c) && s.ownView && sideOpen(s, 'own'),
    run: (_c, s, only) => {
      if (s.ownView) sideView('own', only);
    },
  },
  loom: {
    open: (c, s) => notebook(c) && s.tools,
    run: (c, s, only) => {
      if (notebook(c) && c.look === 'threadwork') toolsPane(c, s, only);
    },
  },
  launch: {
    open: (c, s) => c.here && c.def.id === 'gusto' && s.gustoView === 'launch' && !s.gustoCloud,
    run: (c, s, only) => {
      const on = c.here && s.gustoView === 'launch' && !s.gustoCloud;
      useGustoView.getState().setView(on && !only ? 'code' : 'launch');
    },
  },
  runsettings: {
    open: (_c, s) => s.runMenu,
    run: (_c, s, only) => {
      // The run configurations belong to the code view of Gusto.
      useGustoView.getState().setView('code');
      useRunCapsule.setState({ menu: only ? true : !s.runMenu });
    },
  },
};

/** The icons that work in any room: their sheets stand over Moss Home and the room of Pulse too. */
const FREE: ReadonlySet<ItemId> = new Set(['pulse', 'languages', 'extensions', 'git']);

/** Is the pane of the icon open? */
export function isOpen(id: ItemId, c: Ctx, s: Snap): boolean {
  return c.here || FREE.has(id) ? BEHAVIOR[id].open(c, s) : false;
}

/**
 * Click an icon (or press its key). From another room (Moss Home, Pulse, Your VS Code) the IDE that
 * you used last comes back first, and the pane opens there: a click never closes what it did not
 * open.
 */
export function runItem(id: ItemId, only = false): void {
  const c = ctxNow();
  if (c.here || FREE.has(id)) {
    BEHAVIOR[id].run(c, snapNow(c.def), only);
    askForShell(id, c);
    return;
  }
  openRoom(c.def.id);
  // The IDE mounts first; then its pane opens (a toggle would close a pane that was open).
  window.setTimeout(() => {
    const now = ctxNow();
    BEHAVIOR[id].run(now, snapNow(now.def), true);
    askForShell(id, now);
  }, 80);
}

/** What each icon starts, for the question of the sheet when the repo does not allow terminals yet. */
const NEEDS_SHELL: Partial<Record<ItemId, string>> = {
  terminal: 'A terminal starts a shell.',
  run: 'A run starts your program.',
  debug: 'A debug run starts your program.',
  tests: 'A test run starts your test runner.',
};

/**
 * An icon that starts commands asks for the consent "terminals" at the moment you open it: the pane
 * opens, and the sheet asks. The pane shows its quiet note if you say "Not now".
 */
function askForShell(id: ItemId, c: Ctx): void {
  const why = NEEDS_SHELL[id];
  if (!why || !c.repoId || !(c.def.engine === 'workbench' || c.def.engine === 'science')) return;
  const access = useAccess.getState().repos[c.repoId];
  if (!access || access.shell) return;
  // Only when the pane opened (a click that closes it asks nothing).
  if (!isOpen(id, c, snapNow(c.def))) return;
  void allowAccess(c.repoId, 'shell', why);
}

/** The Assistant pill: open or close the assistant. From another room, the IDE comes back first. */
export function runAssistant(): void {
  const c = ctxNow();
  if (c.here) {
    if (useAi.getState().open) closeAi();
    else openAi();
    return;
  }
  openRoom(c.def.id);
  window.setTimeout(() => openAi(), 80);
}

// ---- What is going on -------------------------------------------------------------------------------------

/** True when a task of the engine is running that an icon shows as working: a run, tests, a command. */
export function workingOf(id: ItemId, tasks: readonly EngineTask[], c: Ctx): boolean {
  const live = tasks.filter((t) => t.state === 'running' || t.state === 'waiting');
  switch (id) {
    case 'run':
      return live.some((t) => t.id.startsWith('debug:') || (!workbench(c) && t.kind === 'kernel'));
    case 'tests':
      return live.some((t) => t.id.startsWith('tests:'));
    case 'terminal':
      return live.some((t) => t.kind === 'command');
    case 'git':
      return live.some((t) => t.kind === 'git');
    case 'cloud':
      return live.some((t) => t.kind === 'job');
    default:
      return false;
  }
}
