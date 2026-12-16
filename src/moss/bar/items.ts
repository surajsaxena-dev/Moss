/**
 * What each icon of the bottom bar does, and when its pane is open.
 *
 * An icon opens or focuses the existing view of its feature, at its dock place: the side view, the
 * panel, the tools, the assistant. A second click closes it. The panes of Atman and of Zeal never
 * close (their pools always show), so there a click brings the pane to the front.
 *
 * The state of the panes is read one way for a view (`useSnap`, with hooks) and one way for a key
 * or a click (`snapNow`, from the stores), so the icon and its key never disagree.
 */

import { type EngineTask, useEngineTasks } from '@engine';
import type { StoreApi, UseBoundStore } from 'zustand';
import { allowAccess, useAccess } from '../../kernel/access.ts';
import { useWorld } from '../../kernel/world.ts';
import { closeAi, openAi, useAi } from '../ai/store.ts';
import { type BottomPane, type TopPane, useAtmanUi } from '../atman.tsx';
import { openGauge } from '../Gauge.tsx';
import { closeGit, openGit, useGit } from '../git/store.ts';
import { IDES, type IdeDef, type IdeId, ideDef, isIde } from '../ides.ts';
import { closeLanguages, openLanguages, useLanguagesUi } from '../languages/ui.ts';
import { useGustoView } from '../launch/view.ts';
import { fitsAlone, foldedByWindow, opened, setSheet, useWindowFit } from '../layout/fit.ts';
import type { LookId } from '../looks.ts';
import { lookOf, openRoom, prefsOf, setPref, switchTo, useMoss } from '../moss.ts';
import { runAll, useNotebooks } from '../notebook/docs.ts';
import { toggleSheet, usePulseUi } from '../pulse/front.ts';
import { useRunCapsule } from '../RunCapsule.tsx';
import { toggleSide } from '../soul.tsx';
import { type PanelTab, type SoulSide, useCode } from '../store.ts';
import {
  setToolsPanel,
  togglePanelTab,
  toggleToolsPanel,
  useToolsPanel,
} from '../thread/workbench.ts';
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
  panel: boolean;
  panelTab: PanelTab;
  gauge: boolean;
  top: string;
  bottom: string;
  foldedSide: boolean;
  foldedTools: boolean;
  sheet: string | null;
  toolsHidden: boolean;
  orbit: boolean;
  aiOpen: boolean;
  aiView: string;
  aiBusy: boolean;
  gitOpen: boolean;
  pulseSheet: boolean;
  languages: boolean;
  gustoView: 'launch' | 'code';
  gustoCloud: boolean;
  runMenu: boolean;
  tasks: readonly EngineTask[];
}

/** Read a store through a hook (a view) or through `getState` (a key): the same fields either way. */
type Read = <S, T>(store: UseBoundStore<StoreApi<S>>, pick: (s: S) => T) => T;

function readSnap(read: Read, def: IdeDef): Snap {
  return {
    sidebar: read(useCode, (s) => s.sidebar),
    side: read(useCode, (s) => s.side),
    panel: read(useCode, (s) => s.panel),
    panelTab: read(useCode, (s) => s.panelTab),
    gauge: read(useCode, (s) => s.gauge !== null),
    top: read(useAtmanUi, (s) => s.top),
    bottom: read(useAtmanUi, (s) => s.bottom),
    foldedSide: read(useWindowFit, (s) => s.folded.side === true),
    foldedTools: read(useWindowFit, (s) => s.folded.tools === true),
    sheet: read(useWindowFit, (s) => s.sheet),
    toolsHidden: read(useToolsPanel, (s) => s.hidden[def.id] === true),
    orbit: read(useMoss, (s) => prefsOf(def.id, s).orbit),
    aiOpen: read(useAi, (s) => s.open),
    aiView: read(useAi, (s) => s.view),
    aiBusy: read(useAi, (s) => s.busy),
    gitOpen: read(useGit, (s) => s.openFor !== null),
    pulseSheet: read(usePulseUi, (s) => s.sheet),
    languages: read(useLanguagesUi, (s) => s.open),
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

/** Show the side view `id`, or close it when it shows already (`only`: show it, never close). */
function sideView(s: Snap, id: SoulSide, only: boolean): void {
  const on = s.sidebar && s.side === id && !s.foldedSide;
  if (on && only) return;
  toggleSide(id);
  if (only && !useCode.getState().sidebar) toggleSide(id);
}

/** Show the panel at a view, or close it when that view shows (`only`: never close). */
function panelView(s: Snap, tab: PanelTab, only: boolean): void {
  const on = s.panel && s.panelTab === tab;
  if (on && !only) togglePanelTab(tab);
  else if (!on) useCode.setState({ panel: true, panelTab: tab });
}

/** The tools of Atman (its two pools) when the window folds them, as a sheet over the editor. */
function showTools(): void {
  const { width, sheet } = useWindowFit.getState();
  if (!fitsAlone(width, 'tools')) setSheet(sheet === 'tools' ? null : 'tools');
  else if (foldedByWindow('tools')) opened('tools');
}

/** The contents of a notebook (its side), when the window folds them. */
function showContents(): void {
  const { width, sheet } = useWindowFit.getState();
  if (!fitsAlone(width, 'side')) setSheet(sheet === 'side' ? null : 'side');
  else if (foldedByWindow('side')) opened('side');
}

function focusTerminal(): void {
  window.setTimeout(
    () => document.querySelector<HTMLElement>('.xterm-helper-textarea')?.focus(),
    80,
  );
}

/** The pane of a pool of Atman: shown when it is in front. A click brings it to the front. */
function poolOpen(snap: Snap, pool: 'top' | 'bottom', id: string): boolean {
  return snap[pool] === id && !snap.foldedTools;
}

function showPool(pool: 'top' | 'bottom', id: TopPane | BottomPane): void {
  if (pool === 'top') useAtmanUi.setState({ top: id as TopPane });
  else useAtmanUi.setState({ bottom: id as BottomPane });
  showTools();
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

/** A side view of a workbench, or a pane of the top pool of Atman. */
function sideOrTop(side: SoulSide, pane: TopPane | null): Behavior {
  return {
    open: (c, s) =>
      workbench(c)
        ? s.sidebar && s.side === side && !s.foldedSide
        : science(c) && pane !== null && poolOpen(s, 'top', pane),
    run: (c, s, only) => {
      if (workbench(c)) sideView(s, side, only);
      else if (science(c) && pane) showPool('top', pane);
    },
  };
}

/** A view of the panel of a workbench, or a pane of the bottom pool of Atman. */
function panelOrBottom(tab: PanelTab, pane: BottomPane | null, after?: () => void): Behavior {
  return {
    open: (c, s) =>
      workbench(c)
        ? s.panel && s.panelTab === tab
        : science(c) && pane !== null && poolOpen(s, 'bottom', pane),
    run: (c, s, only) => {
      if (workbench(c)) panelView(s, tab, only);
      else if (science(c) && pane) showPool('bottom', pane);
      after?.();
    },
  };
}

const BEHAVIOR: Record<ItemId, Behavior> = {
  files: {
    open: (c, s) =>
      workbench(c)
        ? s.sidebar && s.side === 'files' && !s.foldedSide
        : science(c) && poolOpen(s, 'top', 'files'),
    run: (c, s, only) => {
      if (workbench(c)) sideView(s, 'files', only);
      else if (science(c)) showPool('top', 'files');
      // A notebook has no file tree: Go to File opens a notebook.
      else useCode.setState({ palette: 'files', paletteScope: null });
    },
  },
  search: sideOrTop('search', 'find'),
  blueprint: {
    open: (c, s) => {
      if (science(c)) return poolOpen(s, 'top', 'outline');
      if (!workbench(c)) return false;
      if (c.look === 'threadwork') return (!s.toolsHidden && !s.foldedTools) || s.sheet === 'tools';
      return s.sidebar && s.side === 'blueprint' && !s.foldedSide;
    },
    run: (c, s, only) => {
      if (science(c)) return showPool('top', 'outline');
      if (!workbench(c)) return;
      if (c.look === 'threadwork') {
        const on = (!s.toolsHidden && !s.foldedTools) || s.sheet === 'tools';
        if (on && only) return;
        toggleToolsPanel(c.def.id);
        if (only && s.toolsHidden && !on) setToolsPanel(c.def.id, true);
      } else sideView(s, 'blueprint', only);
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
        : science(c) && poolOpen(s, 'bottom', 'console'),
    run: (c, s, only) => {
      if (workbench(c)) panelView(s, 'debug', only);
      else if (science(c)) showPool('bottom', 'console');
      else if (notebook(c)) {
        // Zeal: Run runs all the cells of the notebook in front.
        const key = c.repoId ? useNotebooks.getState().active[c.repoId] : undefined;
        if (key) runAll(key);
      }
    },
  },
  debug: {
    open: (c, s) =>
      workbench(c)
        ? s.sidebar && s.side === 'debug' && !s.foldedSide
        : science(c) && poolOpen(s, 'top', 'debugger'),
    run: (c, s, only) => {
      if (workbench(c)) sideView(s, 'debug', only);
      else if (science(c)) showPool('top', 'debugger');
    },
  },
  tests: panelOrBottom('tests', 'tests'),
  terminal: panelOrBottom('terminal', 'terminal', focusTerminal),
  problems: {
    open: (c, s) =>
      workbench(c)
        ? s.panel && s.panelTab === 'problems'
        : science(c) && poolOpen(s, 'top', 'problems'),
    run: (c, s, only) => {
      if (workbench(c)) panelView(s, 'problems', only);
      else if (science(c)) showPool('top', 'problems');
    },
  },
  git: {
    open: (c, s) =>
      workbench(c) && c.here ? s.sidebar && s.side === 'scm' && !s.foldedSide : s.gitOpen,
    run: (c, s, only) => {
      // A workbench shows its Source Control view; the other rooms show the Git sheet.
      if (workbench(c) && c.here) return sideView(s, 'scm', only);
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
  // The extras of the IDEs.
  variables: {
    open: (c, s) => science(c) && poolOpen(s, 'top', 'variables'),
    run: () => showPool('top', 'variables'),
  },
  plots: {
    open: (c, s) => science(c) && poolOpen(s, 'top', 'plots'),
    run: () => showPool('top', 'plots'),
  },
  cells: {
    open: (c, s) => notebook(c) && !s.foldedSide,
    run: () => {
      showContents();
      window.setTimeout(
        () =>
          document
            .querySelector<HTMLElement>('[data-pane="side"] button, [data-pane="side"]')
            ?.focus(),
        60,
      );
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
const FREE: ReadonlySet<ItemId> = new Set(['pulse', 'languages', 'git']);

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
