/**
 * Tide: content first. The code fills the window, and the controls float at
 * its edges: the capsule (the path, which is also the search field), the sheet
 * of the view and the tray of the open files. The views, the status and
 * Layouts are in the bottom bar of Moss (bar/), the same in every look. While
 * you type, the controls ebb away (opacity only: nothing moves or changes its
 * size); when you stop, or move the pointer, they come back. A setting keeps
 * them in view.
 *
 * Tide shows the workbench engine (Soul, Gusto) and the science engine
 * (Atman) with the same parts and the same keys as the other looks.
 */
import { type CSSProperties, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { useWorld } from '../kernel/world.ts';
import { Glyph } from '../ui/icons.tsx';
import { ConsoleView, VariablesPane } from './AtmanViews.tsx';
import {
  type AtmanModel,
  BOTTOM_PANES,
  BottomPaneBody,
  MenuBar,
  PaneTabs,
  Preferences,
  Shortcuts,
  TOP_PANES,
  TopPaneBody,
  useAtman,
  useAtmanUi,
} from './atman.tsx';
import { CaretTag, cellNumberAt, useEbb } from './caret.tsx';
import { EditorArea, type LayoutProps, PanelView, SideView, Tray, useLook } from './chrome.tsx';
import { stateOf } from './docs.ts';
import { PathParts, SymbolButton, useCaret } from './Editor.tsx';
import { fitsAlone } from './layout/fit.ts';
import {
  Berth,
  Docking,
  foldedByWindow,
  opened,
  type Panes,
  panelFold,
  StackEdge,
  setSheet,
  sideFold,
  useDocking,
  useLayoutProps,
  useWindowFit,
} from './layout/index.ts';
import { placeOf } from './layout/model.ts';
import { togglePref } from './moss.ts';
import { Orbit, useLinkMarks } from './Orbit.tsx';
import { setPaletteCapsule } from './Palette.tsx';
import { setRunCellTestId } from './polish.ts';
import { useFrontTab, useIdeTerminal } from './soul.tsx';
import { type CodeTab, useCode } from './store.ts';

/** The order of the panes of the top pool: the values first, as you read them while a cell runs. */
const POOL_ORDER = [
  'variables',
  'plots',
  'help',
  'files',
  'outline',
  'find',
  'debugger',
  'problems',
] as const;

/** The name of a repo, for the capsule. */
function useRepoName(repoId: string): string {
  return useWorld((s) => s.islands.find((i) => i.repoId === repoId)?.name ?? 'repo');
}

/**
 * The first size of each place: the first size of the pane in front of it, from the tokens of a
 * look (`--tide-first-side`, `--tide-first-panel-h`). Set it on the box of the places.
 */
export function useFirstSizes(look: string): CSSProperties {
  const lead = useDocking()?.lead;
  return {
    '--moss-first-left': `var(--${look}-first-${lead?.left ?? 'side'})`,
    '--moss-first-right': `var(--${look}-first-${lead?.right ?? 'tools'})`,
    '--moss-first-bottom': `var(--${look}-first-${lead?.bottom ?? 'panel'}-h)`,
  } as CSSProperties;
}

/** The box of the places of a look: it gives the berths in it their first sizes. */
export function Places({
  look,
  className,
  children,
}: {
  look: string;
  className: string;
  children: ReactNode;
}) {
  return (
    <div className={className} style={useFirstSizes(look)}>
      {children}
    </div>
  );
}

/**
 * Show the panes of Atman when the window folds them (they never close). A window too narrow for
 * them even alone shows them as a sheet over the editor, and the same button ends the sheet.
 */
export function showPanes(): void {
  const { width, sheet, dock } = useWindowFit.getState();
  if (placeOf(dock, 'tools') === 'bottom') return;
  if (!fitsAlone(width, 'tools')) setSheet(sheet === 'tools' ? null : 'tools');
  else if (foldedByWindow('tools')) opened('tools');
}

/**
 * The capsule of Tide: the path of the file in front is also the search field. A click on it opens
 * Go to File out of the capsule; a click on a folder finds a file in that folder; the symbol lists
 * the symbols. The Search button of the top bar does the same from the window bar.
 */
function TideCapsule({
  repoName,
  tab,
  tail,
}: {
  repoName: string;
  tab: CodeTab | null;
  /** The end of the path, instead of the symbol (for example the cell of Atman). */
  tail?: ReactNode;
}) {
  const box = useRef<HTMLElement | null>(null);
  useEffect(() => {
    setPaletteCapsule(box.current);
    return () => setPaletteCapsule(null);
  }, []);
  const find = (scope: string | null) =>
    useCode.setState({ palette: 'files', paletteScope: scope, paletteFromCapsule: true });
  return (
    <search ref={box} className="rumi-capsule">
      <button
        type="button"
        className="rumi-capsule-find"
        onClick={() => find(null)}
        aria-label="Go to File from the path (Command-P)"
        title="Go to File (⌘P)"
        data-testid="tide-capsule-find"
      >
        <Glyph name="seek" size={14} />
        <span className="rumi-capsule-repo">{repoName}</span>
      </button>
      {tab ? (
        <span className="rumi-capsule-path">
          <PathParts tab={tab} onFolder={(f) => find(f)} />
          {tail ??
            (!tab.loading && !tab.error && !tab.binary ? (
              <SymbolButton tab={tab} group={0} />
            ) : null)}
        </span>
      ) : (
        <button type="button" className="rumi-capsule-hint" onClick={() => find(null)}>
          Find a file, or type &gt; for commands
        </button>
      )}
      <button type="button" className="rumi-capsule-kbd" onClick={() => find(null)} tabIndex={-1}>
        <kbd className="rumi-moss-kbd">⌘P</kbd>
      </button>
    </search>
  );
}

/** Tide for the workbench engine (Soul, Gusto). */
export function TideWorkbench({ def, repoId, access, islands }: LayoutProps) {
  const root = useRef<HTMLDivElement | null>(null);
  const { prefs } = useLook(def.id);
  const ebb = useEbb(root, !prefs.keepControls);
  const sidebar = useCode((s) => s.sidebar);
  const panel = useCode((s) => s.panel);
  const tab = useFrontTab(repoId);
  const colors = useIdeTerminal(def.id);
  const repoName = useRepoName(repoId);
  const marks = useLinkMarks(repoId, prefs.orbit ? (tab?.path ?? null) : null);
  const layout = useLayoutProps(def.id);
  const panes: Panes = {
    side: {
      name: 'Side view',
      open: sidebar,
      close: sideFold.onFold,
      reopen: sideFold.onUnfold,
      node: (
        <aside className="rumi-tide-sheet" aria-label="Side view">
          <SideView
            repoId={repoId}
            islands={islands}
            access={access}
            marks={marks}
            head={
              <button
                type="button"
                className="rumi-moss-icon"
                aria-pressed={prefs.pinSide}
                aria-label="Pin the sheet: it stays while you type"
                title="Pin"
                onClick={() => togglePref(def.id, 'pinSide')}
              >
                <Glyph name="pin" size={13} />
              </button>
            }
          />
        </aside>
      ),
    },
    panel: {
      name: 'Panel',
      open: panel,
      close: panelFold.onFold,
      reopen: panelFold.onUnfold,
      node: (
        <section className="rumi-tide-drawer" aria-label="Panel" data-testid="code-panel">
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
        className={`rumi-look rumi-tide ${ebb ? 'is-ebb' : ''} ${prefs.pinSide ? 'is-pinned' : ''}`}
        data-testid={`moss-${def.id}`}
        data-look="tide"
        {...layout}
      >
        <div className="rumi-tide-head">
          <TideCapsule repoName={repoName} tab={tab} />
        </div>
        {/* The side sheet and the drawer float at their places; any pane may dock at any of them. */}
        <Places look="tide" className="rumi-tide-body">
          <Berth place="left" className="rumi-tide-berth" />
          <div className="rumi-tide-main">
            <main className="rumi-tide-code" data-moss-fill>
              <EditorArea def={def} repoId={repoId} tabs="none" />
              {prefs.orbit && tab ? (
                <div className="rumi-tide-orbit rumi-float rumi-ebb">
                  <Orbit
                    repoId={repoId}
                    path={tab.path}
                    onClose={() => togglePref(def.id, 'orbit')}
                  />
                </div>
              ) : null}
            </main>
            <Berth place="bottom" className="rumi-tide-berth" />
            <footer className="rumi-tide-foot">
              <span className="rumi-ebb rumi-tide-tray">
                <Tray repoId={repoId} />
              </span>
            </footer>
          </div>
          <Berth place="right" className="rumi-tide-berth" />
        </Places>
        {prefs.caretTag ? <CaretTag root={root} /> : null}
      </div>
    </Docking>
  );
}

/** The cell at the caret, for the end of the capsule of Atman: "%% Weekly totals". */
function CellTail({ tab }: { tab: AtmanModel['tab'] }) {
  const head = useCaret((s) => s.pos[0].head);
  const dirty = tab?.dirty;
  const title = useMemo(() => {
    void dirty;
    const st = tab ? stateOf(tab.id) : undefined;
    if (!st) return null;
    const text = st.doc.toString();
    if (!cellNumberAt(text, head)) return null;
    const before = text.slice(0, head).split('\n');
    for (let i = before.length - 1; i >= 0; i--) {
      const m = /^\s*#\s*%%\s*(.*)$/.exec(before[i] ?? '');
      if (m) return m[1]?.trim() || `Cell at line ${i + 1}`;
    }
    return null;
  }, [tab, head, dirty]);
  if (!title) return null;
  return (
    <span className="rumi-capsule-cell">
      <span className="rumi-jump-sep" aria-hidden />
      <span className="rumi-capsule-cell-mark" aria-hidden>
        %%
      </span>
      {title}
    </span>
  );
}

/** The dialogs of Atman: Preferences and the keyboard shortcuts. */
export function AtmanDialogs({ model, def }: { model: AtmanModel; def: LayoutProps['def'] }) {
  const dialog = useAtmanUi((s) => s.dialog);
  if (dialog === 'prefs')
    return <Preferences def={def} kernelName={model.session?.displayName ?? 'Python'} />;
  if (dialog === 'keys') return <Shortcuts def={def} />;
  return null;
}

/** Tide for the science engine (Atman). */
export function TideScience({ def, repoId, access }: LayoutProps) {
  const root = useRef<HTMLDivElement | null>(null);
  const { prefs } = useLook(def.id);
  const ebb = useEbb(root, !prefs.keepControls);
  const model = useAtman(def, repoId, access);
  const top = useAtmanUi((s) => s.top);
  const bottom = useAtmanUi((s) => s.bottom);
  const repoName = useRepoName(repoId);
  const [menus, setMenus] = useState(false);
  const layout = useLayoutProps(def.id);

  // The Run cell button floats on the cell: it takes the test id of the button.
  useEffect(() => {
    setRunCellTestId('atman-run-cell');
    return () => setRunCellTestId(null);
  }, []);

  // The two pools stand on each other at the place of the panes. They never close.
  const panes: Panes = {
    tools: {
      name: 'The panes',
      open: true,
      node: (
        <div className="rumi-tide-pools">
          <section className="rumi-pool rumi-float" aria-label="Variables, plots and help">
            <div className="rumi-pool-head">
              <PaneTabs
                tabs={POOL_ORDER.map(
                  (id) => TOP_PANES.find((p) => p.id === id) as (typeof TOP_PANES)[number],
                )}
                value={top}
                onChange={(v) => useAtmanUi.setState({ top: v })}
                label="Top pool"
                counts={{ plots: model.plots }}
                variant="text"
              />
            </div>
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
          <section className="rumi-pool rumi-float" aria-label="Console, history and terminal">
            <div className="rumi-pool-head">
              <PaneTabs
                tabs={BOTTOM_PANES}
                value={bottom}
                onChange={(v) => useAtmanUi.setState({ bottom: v })}
                label="Bottom pool"
                variant="text"
              />
            </div>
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
        className={`rumi-look rumi-tide is-science ${ebb ? 'is-ebb' : ''}`}
        data-testid={`moss-${def.id}`}
        data-look="tide"
        {...layout}
      >
        {/* The menus come down when the pointer touches the top edge. */}
        <div
          className={`rumi-tide-menus ${menus ? 'is-open' : ''}`}
          onPointerEnter={() => setMenus(true)}
          onPointerLeave={() => setMenus(false)}
          onFocusCapture={() => setMenus(true)}
          onBlurCapture={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setMenus(false);
          }}
        >
          <MenuBar menus={model.menus} className="rumi-float" />
        </div>
        <div className="rumi-tide-head">
          <TideCapsule repoName={repoName} tab={model.tab} tail={<CellTail tab={model.tab} />} />
          <button
            type="button"
            className="rumi-run-file rumi-float"
            onClick={() => model.run('file')}
            title="Run file (F5)"
            data-testid="atman-run-file"
          >
            <Glyph name="play" size={13} /> Run file <kbd className="rumi-moss-kbd">F5</kbd>
          </button>
        </div>
        <Places look="tide" className="rumi-tide-science">
          <Berth place="left" className="rumi-tide-berth" />
          <div className="rumi-tide-main">
            <main className="rumi-tide-code" data-moss-fill>
              <EditorArea def={def} repoId={repoId} tabs="none" />
            </main>
            <Berth place="bottom" className="rumi-tide-berth" />
            <footer className="rumi-tide-foot">
              <span className="rumi-ebb rumi-tide-tray">
                <Tray repoId={repoId} />
              </span>
            </footer>
          </div>
          <Berth place="right" className="rumi-tide-berth" />
        </Places>
        {prefs.caretTag ? <CaretTag root={root} cells /> : null}
        <AtmanDialogs model={model} def={def} />
      </div>
    </Docking>
  );
}
