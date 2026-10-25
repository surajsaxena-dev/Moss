/**
 * Constellation: native to the spatial desktop. Rumi sees a repo as a sky
 * of linked files, and Moss shows where you are in it:
 *
 * - the trail: the files in the order that you visited them;
 * - the orbit map: the file in the center, the files that it uses on the
 *   right, the files that use it on the left (from the file graph of Rumi);
 * - the marks of the tree: "→ uses" and "← used by";
 * - in Atman, the run river: each run of a cell is a drop on a line of time,
 *   with the values after it ("Made from" tells where a value came from);
 * - the horizon: the status at the foot of the window.
 *
 * Motion: the orbit moves only when the file in front changes (one spring of
 * 300 ms); a new drop of the river flows in once. Nothing loops.
 */
import { useEffect, useMemo, useRef } from 'react';
import { useWorld } from '../kernel/world.ts';
import { Glyph } from '../ui/icons.tsx';
import { ConsoleView, VariablesPane } from './AtmanViews.tsx';
import {
  AtmanStatus,
  BOTTOM_PANES,
  BottomPaneBody,
  KernelChip,
  MenuBar,
  PaneTabs,
  RunTools,
  TOP_PANES,
  TopPaneBody,
  useAtman,
  useAtmanUi,
} from './atman.tsx';
import { CaretTag } from './caret.tsx';
import {
  ConsentChip,
  EditorArea,
  LayoutControls,
  type LayoutProps,
  PanelView,
  SideView,
  TopBar,
  Trail,
  Tray,
  useLook,
  ViewButtons,
} from './chrome.tsx';
import { DebugCapsule } from './DebugCapsule.tsx';
import {
  Berth,
  Docking,
  LayoutsButton,
  type Panes,
  panelFold,
  StackEdge,
  sideFold,
  useDropToFit,
  useLayoutProps,
} from './layout/index.ts';
import { MossMenu } from './MossMenu.tsx';
import { togglePref } from './moss.ts';
import { Orbit, useLinkMarks } from './Orbit.tsx';
import { setRunCellTestId } from './polish.ts';
import { RunRiver } from './River.tsx';
import { RunCapsule } from './RunCapsule.tsx';
import { StatusItems, useFrontTab, useIdeTerminal } from './soul.tsx';
import { useCode } from './store.ts';
import { AtmanDialogs, Places } from './Tide.tsx';

/** "server.ts uses 3 files and 2 files use it": the links of the file in front. */
function LinkSummary({ path, marks }: { path: string; marks: ReadonlyMap<string, 'use' | 'by'> }) {
  let uses = 0;
  let by = 0;
  for (const m of marks.values()) {
    if (m === 'use') uses++;
    else by++;
  }
  const name = path.split('/').pop() ?? path;
  return (
    <p className="rumi-links-note" data-testid="moss-link-summary">
      <b>{name}</b> uses {uses} {uses === 1 ? 'file' : 'files'}, and {by}{' '}
      {by === 1 ? 'file uses' : 'files use'} it. The links show in the tree.
    </p>
  );
}

/** The horizon of the workbench: the status at the foot of the window. */
function Horizon({
  ide,
  repoId,
  writable,
}: {
  ide: LayoutProps['def']['id'];
  repoId: string;
  writable: boolean;
}) {
  const tab = useFrontTab(repoId);
  const panel = useCode((s) => s.panel);
  const panelTab = useCode((s) => s.panelTab);
  const row = useRef<HTMLDivElement | null>(null);
  useDropToFit(row);
  const show = (id: 'terminal' | 'output') =>
    useCode.setState((s) =>
      s.panel && s.panelTab === id ? { panel: false } : { panel: true, panelTab: id },
    );
  return (
    <footer className="rumi-horizon" data-testid="code-status">
      {/* In a narrow window the low items drop out whole; Terminal and Save stay. */}
      <div ref={row} className="rumi-horizon-row">
        <StatusItems repoId={repoId} tab={tab} writable={writable} part="main" />
        <button
          type="button"
          className="rumi-status-item"
          aria-pressed={panel && panelTab === 'terminal'}
          onClick={() => show('terminal')}
          title="Terminal (⌃`)"
        >
          <Glyph name="terminal" size={12} /> Terminal <kbd className="rumi-moss-kbd">⌃`</kbd>
        </button>
        <button
          type="button"
          className="rumi-status-item"
          aria-pressed={panel && panelTab === 'output'}
          onClick={() => show('output')}
          data-drop="5.5"
        >
          Output
        </button>
        <span className="flex-1" />
        <StatusItems repoId={repoId} tab={tab} writable={writable} part="more" />
      </div>
      <LayoutsButton ide={ide} />
    </footer>
  );
}

/** Constellation for the workbench engine (Soul, Gusto). */
export function ConstellationWorkbench({ def, repoId, access, islands }: LayoutProps) {
  const root = useRef<HTMLDivElement | null>(null);
  const { prefs } = useLook(def.id);
  const sidebar = useCode((s) => s.sidebar);
  const panel = useCode((s) => s.panel);
  const tab = useFrontTab(repoId);
  const colors = useIdeTerminal(def.id);
  const marks = useLinkMarks(repoId, tab?.path ?? null);
  const layout = useLayoutProps(def.id);
  const panes: Panes = {
    side: {
      name: 'Side view',
      open: sidebar,
      close: sideFold.onFold,
      reopen: sideFold.onUnfold,
      node: (
        <aside className="rumi-const-side" aria-label="Side view">
          <SideView repoId={repoId} islands={islands} access={access} marks={marks} />
          {tab && marks && marks.size > 0 ? <LinkSummary path={tab.path} marks={marks} /> : null}
        </aside>
      ),
    },
    panel: {
      name: 'Panel',
      open: panel,
      close: panelFold.onFold,
      reopen: panelFold.onUnfold,
      node: (
        <section className="rumi-const-panel" aria-label="Panel" data-testid="code-panel">
          <PanelView
            repoId={repoId}
            access={access}
            colors={colors}
            onClose={() => useCode.setState({ panel: false })}
          />
        </section>
      ),
    },
  };
  return (
    <Docking ide={def.id} panes={panes}>
      <div
        ref={root}
        className="rumi-look rumi-const"
        data-testid={`moss-${def.id}`}
        data-look="constellation"
        {...layout}
      >
        <TopBar className="rumi-const-top">
          <MossMenu />
          <span className="flex-1" />
          <Trail repoId={repoId} />
          {def.flavor === 'java' ? <RunCapsule repoId={repoId} def={def} /> : null}
          <DebugCapsule repoId={repoId} def={def} />
          <span className="flex-1" />
          <button
            type="button"
            className="rumi-const-find"
            onClick={() => useCode.setState({ palette: 'files' })}
            aria-label="Go to File (Command-P)"
            title="Go to File (⌘P)"
            data-testid="moss-command-center"
          >
            <kbd className="rumi-moss-kbd">⌘P</kbd>
          </button>
          <ConsentChip repoId={repoId} access={access} />
          <LayoutControls ide={def.id} orbit />
        </TopBar>
        {/* The places touch: a hairline on the side of each one that faces the code. */}
        <Places look="const" className="rumi-const-main">
          <ViewButtons repoId={repoId} ide={def.id} variant="activity" />
          <Berth place="left" className="rumi-const-berth" edgeClassName="is-straddle" />
          <div className="rumi-const-center">
            <main className="rumi-const-code" data-moss-fill>
              <EditorArea def={def} repoId={repoId} tabs="none" jump />
              {prefs.orbit && tab ? (
                <div className="rumi-const-orbit">
                  <Orbit
                    repoId={repoId}
                    path={tab.path}
                    onClose={() => togglePref(def.id, 'orbit')}
                  />
                </div>
              ) : null}
            </main>
            <Berth place="bottom" className="rumi-const-berth" edgeClassName="is-straddle" />
          </div>
          <Berth place="right" className="rumi-const-berth" edgeClassName="is-straddle" />
        </Places>
        <Horizon ide={def.id} repoId={repoId} writable={access?.write === true} />
        {prefs.caretTag ? <CaretTag root={root} /> : null}
      </div>
    </Docking>
  );
}

/** Constellation for the science engine (Atman): the run river and "Made from". */
export function ConstellationScience({ def, repoId, access }: LayoutProps) {
  const root = useRef<HTMLDivElement | null>(null);
  const { prefs } = useLook(def.id);
  const model = useAtman(def, repoId, access);
  const top = useAtmanUi((s) => s.top);
  const bottom = useAtmanUi((s) => s.bottom);
  const repoName = useWorld((s) => s.islands.find((i) => i.repoId === repoId)?.name ?? 'repo');
  const layout = useLayoutProps(def.id);
  const status = useRef<HTMLDivElement | null>(null);
  useDropToFit(status);
  const topTabs = useMemo(
    () =>
      (['variables', 'plots', 'help', 'files', 'outline', 'find', 'debugger'] as const).map(
        (id) => TOP_PANES.find((p) => p.id === id) as (typeof TOP_PANES)[number],
      ),
    [],
  );

  useEffect(() => {
    setRunCellTestId(null);
  }, []);

  // The two panes stand on each other at the place of the panes. They never close.
  const panes: Panes = {
    tools: {
      name: 'The panes',
      open: true,
      node: (
        <div className="rumi-const-panes">
          <section className="rumi-const-pane" aria-label="Variables, plots and help">
            <PaneTabs
              tabs={topTabs}
              value={top}
              onChange={(v) => useAtmanUi.setState({ top: v })}
              label="Top pane"
              counts={{ plots: model.plots }}
              variant="text"
            />
            <TopPaneBody
              pane={top}
              model={model}
              repoId={repoId}
              variables={
                model.session ? (
                  <VariablesPane session={model.session} view={prefs.varView} madeFrom="side" />
                ) : null
              }
            />
          </section>
          <StackEdge ide={def.id} flush />
          <section className="rumi-const-pane" aria-label="Console, history and terminal">
            <PaneTabs
              tabs={BOTTOM_PANES}
              value={bottom}
              onChange={(v) => useAtmanUi.setState({ bottom: v })}
              label="Bottom pane"
              variant="text"
            />
            <BottomPaneBody
              pane={bottom}
              model={model}
              repoId={repoId}
              access={access}
              console={
                model.session ? (
                  <ConsoleView
                    session={model.session}
                    theme={model.theme}
                    view={prefs.consoleView}
                  />
                ) : null
              }
            />
          </section>
        </div>
      ),
    },
  };

  return (
    <Docking ide={def.id} panes={panes}>
      <div
        ref={root}
        className="rumi-look rumi-const is-science"
        data-testid={`moss-${def.id}`}
        data-look="constellation"
        {...layout}
      >
        <TopBar className="rumi-const-top">
          <MossMenu />
          <MenuBar menus={model.menus} />
          <span className="flex-1" />
          <DebugCapsule repoId={repoId} def={def} />
          <div className="rumi-const-tools">
            <RunTools model={model} />
          </div>
          <KernelChip session={model.session} />
        </TopBar>
        <Places look="const" className="rumi-const-science">
          <Berth place="left" className="rumi-const-berth" edgeClassName="is-straddle" />
          <div className="rumi-const-center">
            <main className="rumi-const-code" aria-label={`The code of ${repoName}`} data-moss-fill>
              <EditorArea def={def} repoId={repoId} tabs="none" />
            </main>
            <Berth place="bottom" className="rumi-const-berth" edgeClassName="is-straddle" />
          </div>
          <Berth place="right" className="rumi-const-berth" edgeClassName="is-straddle" />
        </Places>
        {prefs.river && model.session ? (
          <div className="rumi-const-river">
            <RunRiver session={model.session} theme={model.theme} />
          </div>
        ) : null}
        <footer className="rumi-horizon" data-testid="code-status">
          {/*
           * The kernel and its state show in the top bar. In a narrow window the facts of the
           * caret drop out first, then the open files, then the river.
           */}
          <div ref={status} className="rumi-horizon-row">
            <AtmanStatus repoId={repoId} model={model} part="main" />
            <span className="rumi-drop" data-drop="3">
              <AtmanStatus repoId={repoId} model={model} part="more" />
            </span>
            <span className="flex-1" />
            <button
              type="button"
              className="rumi-status-item"
              aria-pressed={prefs.river}
              onClick={() => togglePref(def.id, 'river')}
              title="The run river"
              data-drop="1"
            >
              <Glyph name="river" size={13} /> River
            </button>
            <span className="rumi-drop" data-drop="2">
              <Tray repoId={repoId} max={4} />
            </span>
          </div>
          <LayoutsButton ide={def.id} />
        </footer>
        {prefs.caretTag ? <CaretTag root={root} cells /> : null}
        <AtmanDialogs model={model} def={def} />
      </div>
    </Docking>
  );
}
