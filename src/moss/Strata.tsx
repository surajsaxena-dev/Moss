/**
 * Strata: layers with depth. The code is a page on the bedrock. Each tool is
 * a slab: it slides in from the edge where it docks (the left, the right or
 * the foot), and the page moves back a little, away from it, and gets darker,
 * so the slab is in front. Escape, or a click on the page, closes the slab. A
 * pinned slab stays in the flow, and the page moves aside instead of back.
 *
 * - The open files are pages in a stack: their tabs step back by age.
 * - The views, the status and Layouts are in the bottom bar of Moss (bar/),
 *   the same in every look; a slab brings the pane of an icon.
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
  BOTTOM_PANES,
  BottomPaneBody,
  MenuBar,
  RunTools,
  TOP_PANES,
  TopPaneBody,
  useAtman,
} from './atman.tsx';
import { showBottom, showTop, useAtmanUi } from './atmanui.ts';
import { CaretTag } from './caret.tsx';
import {
  EditorArea,
  type LayoutProps,
  PanelView,
  SideView,
  useLook,
  useSidePane,
} from './chrome.tsx';
import { PathParts, SymbolButton } from './Editor.tsx';
import { useEscapeCloses } from './focus.ts';
import {
  Berth,
  Docking,
  type Panes,
  paneFold,
  panelFold,
  StackEdge,
  togglePane,
  useBerths,
  useDocking,
  useLayoutProps,
  usePaneOpen,
} from './layout/index.ts';
import { type DockPane, PLACES, type Place } from './layout/model.ts';
import { togglePref } from './moss.ts';
import { setRunCellTestId } from './polish.ts';
import { useFrontTab, useIdeTerminal } from './soul.tsx';
import { useCode } from './store.ts';
import { AtmanDialogs, useFirstSizes } from './Tide.tsx';

/** What a slab holds: the pane, and the pin that keeps it in the flow. */
function Slab({
  label,
  pinned,
  onPin,
  children,
  testId,
}: {
  label: string;
  pinned: boolean;
  onPin?: () => void;
  children: ReactNode;
  testId?: string;
}) {
  return (
    <section className="rumi-slab-face" aria-label={label} data-testid={testId}>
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
      {children}
    </section>
  );
}

type Prefs = ReturnType<typeof useLook>['prefs'];

/** True when the pane stays in the flow: a pane with no pin of its own (the assistant, the panes of Atman) always does. */
function pinnedOf(pane: DockPane | null, prefs: Prefs): boolean {
  if (pane === 'side') return prefs.pinSide;
  if (pane === 'panel') return prefs.pinPanel;
  return true;
}

/**
 * The stage of Strata: the page, with a slab at each place (the left, the right, the foot under
 * the page). A slab that is not pinned slides in from its own edge over the page, and the page
 * moves back away from it and gets darker; Escape or a click on the page closes it. A pinned
 * slab stands in the flow, and the page moves aside.
 */
function Stage({ prefs, page }: { prefs: Prefs; page: ReactNode }) {
  const d = useDocking();
  const has = useBerths();
  const style = useFirstSizes('strata');
  // The places that show a slab in front of the page (a sheet of a narrow window is not one).
  const loose = PLACES.filter((place) => {
    const pane = d?.front[place] ?? null;
    if (!d || !pane || !has[place] || pinnedOf(pane, prefs)) return false;
    return !(d.sheet && d.dock[d.sheet] === place);
  });
  const back = loose.length > 0;
  const closeSlabs = () => {
    for (const place of loose) {
      const pane = d?.front[place];
      if (pane) d?.panes[pane]?.close?.();
    }
  };
  useEscapeCloses(back, closeSlabs);
  // The page moves back away from the slab: from the left slab to the right, and so on. It keeps
  // that side while it comes forward again, so it does not jump when the slab closes.
  const from = useRef<Place>('left');
  if (back) from.current = loose[0] ?? 'left';
  const slab = (place: Place) =>
    `rumi-slab ${pinnedOf(d?.front[place] ?? null, prefs) ? 'is-pinned' : ''}`;
  return (
    <div
      className={`rumi-strata-stage from-${from.current} ${back ? 'is-back' : ''}`}
      style={style}
    >
      <Berth place="left" className={slab('left')} />
      <div className="rumi-strata-column">
        <div className="rumi-page" data-moss-fill>
          {page}
          {/* The dark layer over the page while a slab is in front. A click closes the slab. */}
          <button
            type="button"
            className="rumi-page-dim"
            aria-label="Close the slab"
            tabIndex={-1}
            onClick={closeSlabs}
          />
        </div>
        <Berth place="bottom" className={slab('bottom')} />
      </div>
      <Berth place="right" className={slab('right')} />
    </div>
  );
}

/** Strata for the workbench engine (Soul, Gusto). */
export function StrataWorkbench({ def, repoId, access, islands }: LayoutProps) {
  const root = useRef<HTMLDivElement | null>(null);
  const { prefs } = useLook(def.id);
  const panel = useCode((s) => s.panel);
  const tab = useFrontTab(repoId);
  const colors = useIdeTerminal(def.id);
  const repoName = useWorld((s) => s.islands.find((i) => i.repoId === repoId)?.name ?? 'repo');
  const layout = useLayoutProps(def.id);
  const sidePane = useSidePane(
    <Slab label="Side view" pinned={prefs.pinSide}>
      <SideView
        def={def}
        repoId={repoId}
        islands={islands}
        access={access}
        extra={
          <button
            type="button"
            className="rumi-moss-icon"
            aria-pressed={prefs.pinSide}
            aria-label={
              prefs.pinSide ? 'Unpin the slab' : 'Pin the slab: the page moves aside, not back'
            }
            title={
              prefs.pinSide
                ? 'Let the side view slide over the page'
                : 'Keep the side view beside the page'
            }
            onClick={() => togglePref(def.id, 'pinSide')}
          >
            <Glyph name={prefs.pinSide ? 'lock' : 'unlock'} size={13} />
          </button>
        }
      />
    </Slab>,
  );
  const panes: Panes = {
    side: sidePane,
    panel: {
      name: 'Panel',
      open: panel,
      close: panelFold.onFold,
      reopen: panelFold.onUnfold,
      node: (
        <Slab
          label="Panel"
          pinned={prefs.pinPanel}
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
      ),
    },
  };

  return (
    <Docking ide={def.id} panes={panes}>
      <div
        ref={root}
        className="rumi-look rumi-strata"
        data-testid={`moss-${def.id}`}
        data-look="strata"
        {...layout}
      >
        <header className="rumi-strata-head">
          <span className="flex-1" />
          <nav className="rumi-strata-path" aria-label="The file in front">
            <button
              type="button"
              className="rumi-strata-find"
              onClick={() => useCode.setState({ palette: 'files' })}
              title="Go to File (⌘P)"
              data-testid="strata-path-find"
            >
              {repoName}
            </button>
            {tab ? <PathParts tab={tab} /> : null}
            {tab && !tab.loading && !tab.binary && !tab.error ? (
              <SymbolButton tab={tab} group={0} />
            ) : null}
          </nav>
          <span className="flex-1" />
          {prefs.paletteAtCaret ? (
            <span className="rumi-strata-hint">
              <kbd className="rumi-moss-kbd">{def.keymap === 'intellij' ? '⇧⌘A' : '⇧⌘P'}</kbd> opens
              at the caret
            </span>
          ) : null}
        </header>
        <div className="rumi-strata-floor">
          <Stage prefs={prefs} page={<EditorArea def={def} repoId={repoId} tabs="stack" />} />
        </div>
        {prefs.caretTag ? <CaretTag root={root} /> : null}
      </div>
    </Docking>
  );
}

/** Strata for the science engine (Atman): the panes are slabs that stay pinned on the right. */
export function StrataScience({ def, repoId, access, islands }: LayoutProps) {
  const root = useRef<HTMLDivElement | null>(null);
  const layout = useLayoutProps(def.id);
  const { prefs } = useLook(def.id);
  const model = useAtman(def, repoId, access);
  const top = useAtmanUi((s) => s.top);
  const bottom = useAtmanUi((s) => s.bottom);

  useEffect(() => {
    setRunCellTestId(null);
  }, []);

  // A lip shows its pane; the lip of the pane in front hides the panes.
  const toolsOpen = usePaneOpen(def.id);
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
      aria-selected={on && toolsOpen}
      aria-label={title}
      title={title}
      onClick={() => (on && toolsOpen ? togglePane(def.id) : go())}
      data-testid={`atman-tab-${id}`}
    >
      <Glyph name={glyph} size={16} />
    </button>
  );

  const sidePane = useSidePane(
    <Slab label="Side view" pinned>
      <SideView def={def} repoId={repoId} islands={islands} access={access} />
    </Slab>,
  );
  const panes: Panes = {
    side: sidePane,
    tools: {
      name: 'The panes',
      open: toolsOpen,
      ...paneFold(def.id, 'tools'),
      node: (
        <div className="rumi-strata-panes">
          <section className="rumi-slab is-pool" aria-label="Variables, plots and help">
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
          <section className="rumi-slab is-pool" aria-label="Console, history and terminal">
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
      ),
    },
  };

  return (
    <Docking ide={def.id} panes={panes}>
      <div
        ref={root}
        className="rumi-look rumi-strata is-science"
        data-testid={`moss-${def.id}`}
        data-look="strata"
        {...layout}
      >
        <header className="rumi-strata-head">
          <MenuBar menus={model.menus} />
          <span className="flex-1" />
          <div className="rumi-strata-tools">
            <RunTools model={model} />
          </div>
        </header>
        <div className="rumi-strata-floor is-science">
          <Stage
            prefs={{ ...prefs, pinSide: true }}
            page={<EditorArea def={def} repoId={repoId} tabs="stack" />}
          />
          <nav className="rumi-lips is-right" aria-label="Panes">
            <div role="tablist" aria-label="Top slab">
              {TOP_PANES.map((p) => lip(p.id, p.title, p.glyph, top === p.id, () => showTop(p.id)))}
            </div>
            <span className="rumi-lips-gap" aria-hidden />
            <div role="tablist" aria-label="Bottom slab">
              {BOTTOM_PANES.map((p) =>
                lip(p.id, p.title, p.glyph, bottom === p.id, () => showBottom(p.id)),
              )}
            </div>
          </nav>
        </div>
        {prefs.caretTag ? <CaretTag root={root} cells /> : null}
        <AtmanDialogs model={model} def={def} />
      </div>
    </Docking>
  );
}
