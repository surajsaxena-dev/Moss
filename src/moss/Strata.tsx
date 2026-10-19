/**
 * Strata: layers with depth. The code is a page on the bedrock. Each tool is
 * a slab: it slides in from its lip on an edge, and the page moves back a
 * little and gets darker, so the slab is in front. Escape, or a click on the
 * page, closes the slab. A pinned slab stays, and the page moves aside
 * instead of back.
 *
 * - The open files are pages in a stack: their tabs step back by age.
 * - The status is etched into the bedrock.
 * - The palette opens at the caret.
 *
 * Motion: transforms and opacity only (the slab slides with a soft spring,
 * the page scales by 3%). The dark layer is an element with opacity, not a
 * filter. With "reduce motion", the slab fades in and the page only gets
 * darker.
 */
import { type ReactNode, useEffect, useRef } from 'react';
import { useWorld } from '../kernel/world.ts';
import { Glyph } from '../ui/icons.tsx';
import { ConsoleView, VariablesPane } from './AtmanViews.tsx';
import {
  AtmanStatus,
  BOTTOM_PANES,
  BottomPaneBody,
  KernelChip,
  MenuBar,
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
  useLook,
  ViewButtons,
} from './chrome.tsx';
import { DebugCapsule } from './DebugCapsule.tsx';
import { PathParts, SymbolButton } from './Editor.tsx';
import type { IdeId } from './ides.ts';
import { Edge, panelFold, StackEdge, sideFold, useLayoutProps } from './layout/index.ts';
import { MossMenu } from './MossMenu.tsx';
import { togglePref } from './moss.ts';
import { setRunCellTestId } from './polish.ts';
import { RunCapsule } from './RunCapsule.tsx';
import { PANEL_TABS, StatusItems, useFrontTab, useIdeTerminal, useProblemCount } from './soul.tsx';
import { useCode } from './store.ts';
import { AtmanDialogs } from './Tide.tsx';

/** A slab: a solid layer with its head. */
function Slab({
  side,
  label,
  pinned,
  onPin,
  children,
  testId,
  ide,
}: {
  side: 'left' | 'bottom' | 'right';
  label: string;
  pinned: boolean;
  onPin?: () => void;
  children: ReactNode;
  testId?: string;
  /** The IDE of the slab. A slab on the left or at the foot has a border that you drag. */
  ide?: IdeId;
}) {
  return (
    <section
      className={`rumi-slab is-${side} ${pinned ? 'is-pinned' : ''}`}
      aria-label={label}
      data-testid={testId}
    >
      {onPin ? (
        <button
          type="button"
          className="rumi-slab-pin rumi-moss-icon"
          aria-pressed={pinned}
          aria-label={pinned ? 'Unpin the slab' : 'Pin the slab: the page moves aside, not back'}
          title={pinned ? 'Unpin' : 'Pin'}
          onClick={onPin}
        >
          <Glyph name="pin" size={13} />
        </button>
      ) : null}
      {ide && side === 'left' ? (
        <Edge ide={ide} pane="side" at="end" className="is-inside" {...sideFold} />
      ) : null}
      {ide && side === 'bottom' ? (
        <Edge ide={ide} pane="panel" at="start" className="is-inside" {...panelFold} />
      ) : null}
      {children}
    </section>
  );
}

/** Escape closes the slab that is not pinned. */
function useEscapeCloses(open: boolean, close: () => void): void {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const t = e.target as HTMLElement | null;
      // Escape in a menu or a dialog closes that first.
      if (t?.closest('[role="menu"], [role="dialog"], .rumi-palette')) return;
      close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, close]);
}

/** The lips of the panel on the bottom edge: Terminal, Problems and Output. */
function PanelLips() {
  const panel = useCode((s) => s.panel);
  const tab = useCode((s) => s.panelTab);
  const problems = useProblemCount();
  return (
    <div className="rumi-lips is-bottom" role="tablist" aria-label="Panel">
      {PANEL_TABS.map(([id, title, glyph]) => (
        <button
          key={id}
          type="button"
          role="tab"
          className="rumi-lip"
          aria-selected={panel && tab === id}
          onClick={() =>
            useCode.setState((s) =>
              s.panel && s.panelTab === id ? { panel: false } : { panel: true, panelTab: id },
            )
          }
          data-testid={`code-lip-${id}`}
          title={title}
        >
          <Glyph name={glyph} size={13} /> <span className="rumi-lip-label">{title}</span>
          {id === 'problems' && problems > 0 ? (
            <span className="rumi-count">{problems}</span>
          ) : null}
        </button>
      ))}
    </div>
  );
}

/** Strata for the workbench engine (Soul, Gusto). */
export function StrataWorkbench({ def, repoId, access, islands }: LayoutProps) {
  const root = useRef<HTMLDivElement | null>(null);
  const { prefs } = useLook(def.id);
  const sidebar = useCode((s) => s.sidebar);
  const panel = useCode((s) => s.panel);
  const tab = useFrontTab(repoId);
  const colors = useIdeTerminal(def.id);
  const repoName = useWorld((s) => s.islands.find((i) => i.repoId === repoId)?.name ?? 'repo');
  const sideBack = sidebar && !prefs.pinSide;
  const panelBack = panel && !prefs.pinPanel;
  const back = sideBack || panelBack;
  const closeSlabs = () =>
    useCode.setState({
      ...(sideBack ? { sidebar: false } : {}),
      ...(panelBack ? { panel: false } : {}),
    });
  useEscapeCloses(back, closeSlabs);
  const layout = useLayoutProps(def.id);

  return (
    <div
      ref={root}
      className={`rumi-look rumi-strata ${back ? 'is-back' : ''} ${sidebar && prefs.pinSide ? 'has-pinned-side' : ''} ${panel && prefs.pinPanel ? 'has-pinned-panel' : ''}`}
      data-testid={`moss-${def.id}`}
      data-look="strata"
      {...layout}
    >
      <TopBar className="rumi-strata-top">
        <MossMenu />
        <span className="flex-1" />
        <nav className="rumi-strata-path" aria-label="The file in front">
          <button
            type="button"
            className="rumi-strata-find"
            onClick={() => useCode.setState({ palette: 'files' })}
            title="Go to File (⌘P)"
            data-testid="moss-command-center"
          >
            {repoName}
          </button>
          {tab ? <PathParts tab={tab} /> : null}
          {tab && !tab.loading && !tab.binary && !tab.error ? (
            <SymbolButton tab={tab} group={0} />
          ) : null}
        </nav>
        {def.flavor === 'java' ? <RunCapsule repoId={repoId} def={def} /> : null}
        <DebugCapsule repoId={repoId} def={def} />
        <span className="flex-1" />
        {prefs.paletteAtCaret ? (
          <span className="rumi-strata-hint">
            <kbd className="rumi-moss-kbd">{def.keymap === 'intellij' ? '⇧⌘A' : '⇧⌘P'}</kbd> opens
            at the caret
          </span>
        ) : null}
        <ConsentChip repoId={repoId} access={access} />
        <LayoutControls ide={def.id} />
      </TopBar>
      <div className="rumi-strata-floor">
        <ViewButtons repoId={repoId} ide={def.id} variant="lips" />
        <div className="rumi-strata-stage">
          {sidebar && prefs.pinSide ? (
            <Slab
              side="left"
              label="Side view"
              pinned
              ide={def.id}
              onPin={() => togglePref(def.id, 'pinSide')}
            >
              <SideView repoId={repoId} islands={islands} access={access} />
            </Slab>
          ) : null}
          <div className="rumi-page" data-moss-fill>
            <EditorArea def={def} repoId={repoId} tabs="stack" />
            {/* The dark layer over the page while a slab is in front. A click closes the slab. */}
            <button
              type="button"
              className="rumi-page-dim"
              aria-label="Close the slab"
              tabIndex={-1}
              onClick={closeSlabs}
            />
          </div>
          {sidebar && !prefs.pinSide ? (
            <Slab
              side="left"
              label="Side view"
              pinned={false}
              ide={def.id}
              onPin={() => togglePref(def.id, 'pinSide')}
            >
              <SideView repoId={repoId} islands={islands} access={access} />
            </Slab>
          ) : null}
        </div>
      </div>
      {panel ? (
        <Slab
          side="bottom"
          label="Panel"
          pinned={prefs.pinPanel}
          ide={def.id}
          onPin={() => togglePref(def.id, 'pinPanel')}
          testId="code-panel"
        >
          <PanelView
            repoId={repoId}
            access={access}
            colors={colors}
            onClose={() => useCode.setState({ panel: false })}
          />
        </Slab>
      ) : null}
      <footer className="rumi-strata-foot">
        <PanelLips />
        <span className="flex-1" />
        <div className="rumi-etched" data-testid="code-status">
          <StatusItems repoId={repoId} tab={tab} writable={access?.write === true} />
        </div>
      </footer>
      {prefs.caretTag ? <CaretTag root={root} /> : null}
    </div>
  );
}

/** Strata for the science engine (Atman): the panes are slabs that stay pinned on the right. */
export function StrataScience({ def, repoId, access }: LayoutProps) {
  const root = useRef<HTMLDivElement | null>(null);
  const layout = useLayoutProps(def.id);
  const { prefs } = useLook(def.id);
  const model = useAtman(def, repoId, access);
  const top = useAtmanUi((s) => s.top);
  const bottom = useAtmanUi((s) => s.bottom);

  useEffect(() => {
    setRunCellTestId(null);
  }, []);

  const lip = (
    id: string,
    title: string,
    glyph: Parameters<typeof Glyph>[0]['name'],
    on: boolean,
    go: () => void,
  ) => (
    <button
      key={id}
      type="button"
      role="tab"
      className="rumi-lip"
      aria-selected={on}
      aria-label={title}
      title={title}
      onClick={go}
      data-testid={`atman-tab-${id}`}
    >
      <Glyph name={glyph} size={16} />
    </button>
  );

  return (
    <div
      ref={root}
      className="rumi-look rumi-strata is-science"
      data-testid={`moss-${def.id}`}
      data-look="strata"
      {...layout}
    >
      <TopBar className="rumi-strata-top">
        <MossMenu />
        <MenuBar menus={model.menus} />
        <span className="flex-1" />
        <DebugCapsule repoId={repoId} def={def} />
        <div className="rumi-strata-tools">
          <RunTools model={model} />
        </div>
        <KernelChip session={model.session} />
      </TopBar>
      <div className="rumi-strata-floor is-science">
        <div className="rumi-page" data-moss-fill>
          <EditorArea def={def} repoId={repoId} tabs="stack" />
        </div>
        <div className="rumi-strata-panes">
          <Edge ide={def.id} pane="tools" at="start" name="The panes" />
          <section className="rumi-slab is-right is-pinned" aria-label="Variables, plots and help">
            <p className="rumi-slab-title">
              <Glyph name={TOP_PANES.find((p) => p.id === top)?.glyph ?? 'variable'} size={14} />
              {TOP_PANES.find((p) => p.id === top)?.title}
            </p>
            <TopPaneBody
              pane={top}
              model={model}
              repoId={repoId}
              variables={
                model.session ? (
                  <VariablesPane session={model.session} view={prefs.varView} />
                ) : null
              }
            />
          </section>
          <StackEdge ide={def.id} />
          <section
            className="rumi-slab is-right is-pinned"
            aria-label="Console, history and terminal"
          >
            <p className="rumi-slab-title">
              <Glyph name={BOTTOM_PANES.find((p) => p.id === bottom)?.glyph ?? 'stack'} size={14} />
              {BOTTOM_PANES.find((p) => p.id === bottom)?.title}
              {bottom === 'console' && prefs.consoleView === 'stack' ? (
                <small>runs, the newest in front</small>
              ) : null}
            </p>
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
        <nav className="rumi-lips is-right" aria-label="Panes">
          <div role="tablist" aria-label="Top slab">
            {TOP_PANES.map((p) =>
              lip(p.id, p.title, p.glyph, top === p.id, () => useAtmanUi.setState({ top: p.id })),
            )}
          </div>
          <span className="rumi-views-gap" aria-hidden />
          <div role="tablist" aria-label="Bottom slab">
            {BOTTOM_PANES.map((p) =>
              lip(p.id, p.title, p.glyph, bottom === p.id, () =>
                useAtmanUi.setState({ bottom: p.id }),
              ),
            )}
          </div>
        </nav>
      </div>
      <footer className="rumi-strata-foot">
        <div className="rumi-etched" data-testid="code-status">
          <AtmanStatus repoId={repoId} model={model} />
        </div>
      </footer>
      {prefs.caretTag ? <CaretTag root={root} cells /> : null}
      <AtmanDialogs model={model} def={def} />
    </div>
  );
}
