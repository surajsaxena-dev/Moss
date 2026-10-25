/**
 * Threadwork for the science engine: Atman, the way "Run a line, see the
 * result".
 *
 * - The top bar: the path of the file in front (it opens Go to File), the
 *   rail of the rooms, the capsule of a debug run while one lives, the kernel
 *   chip (its name and its state, Interrupt and Restart), and the consents.
 * - The editor panel: the open files as tabs, the menus of Atman, and the
 *   run control "Run file · Cell · Line". Each cell ("# %%") has a square in
 *   the gutter and a line over it; the line of the caret takes the soft hue
 *   (cellMarks.ts).
 * - The column of the values (first on the right): the values of the console
 *   (or the files, the outline, find and the debugger: the tabs of its
 *   panel), and the plots under it.
 * - The console (first at the foot): the console, its history, the help, a
 *   terminal, the tests and the debug output, with the dots of the river of
 *   the last runs. Both dock at any place (moss/layout/Dock.tsx) and never
 *   close.
 * - A thread links the cell that ran last to the values that it changed:
 *   from the line that set each value to its row.
 * - The status line: the branch, the cell of the caret and the save; at its
 *   end the language server, the line and the column, the kernel and Layouts.
 *   A narrow window drops the least needed items whole.
 *
 * The parts, the keys and the test ids come from the engine (atman.tsx), so
 * the other looks of Atman and this one work the same.
 */
import {
  type CSSProperties,
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { create } from 'zustand';
import { allowAccess, type RepoAccess } from '../../kernel/access.ts';
import { useWorld } from '../../kernel/world.ts';
import { Glyph } from '../../ui/icons.tsx';
import { ConsoleView, VarLarge } from '../AtmanViews.tsx';
import {
  type AtmanModel,
  ConsoleStart,
  Help,
  History,
  MenuBar,
  Outline,
  useAtman,
  useAtmanUi,
} from '../atman.tsx';
import { CaretTag } from '../caret.tsx';
import { EditorArea, type LayoutProps, useLook } from '../chrome.tsx';
import { DebugCapsule } from '../DebugCapsule.tsx';
import { DebugPanel } from '../DebugPanel.tsx';
import { DebugSide } from '../DebugSide.tsx';
import { closeTab, stateOf, viewOf } from '../docs.ts';
import { LspChip, useCaret } from '../Editor.tsx';
import { BranchChip } from '../git/BranchChip.tsx';
import type { IdeDef } from '../ides.ts';
import { interrupt, restart, type Session, useJupyter } from '../jupyter.ts';
import {
  Berth,
  Docking,
  Edge,
  LayoutsButton,
  type Panes,
  useBerths,
  useDocking,
  useLayoutProps,
} from '../layout/index.ts';
import { SearchPanel } from '../Panels.tsx';
import { tintOf } from '../Paper.tsx';
import { setRunCellTestId } from '../polish.ts';
import { MadeFrom, useChangedNames, useRuns, VarSnapshot } from '../River.tsx';
import { pickRun, useRiver, useRunMeta } from '../runs.ts';
import { PanelTerminal } from '../soul.tsx';
import { type CodeTab, groupIn, showTab, useCode } from '../store.ts';
import { TestLanes } from '../TestLanes.tsx';
import { AtmanDialogs } from '../Tide.tsx';
import { CodeTree } from '../Tree.tsx';
import { InfoButton } from './Info.tsx';
import { KernelChip, kernelStatus } from './Kernel.tsx';
import { Key, onTabKeys, Panel } from './parts.tsx';
import {
  assignLineOf,
  cellLinesOf,
  isSidePane,
  LOW_PANES,
  type LowPane,
  runsText,
  SIDE_PANES,
  type SidePane,
  valuesText,
} from './sci.ts';
import { type Thread, Threads } from './Threads.tsx';
import { PlotsBody, PlotTools, VarRows } from './Vars.tsx';
import { ConsentSwitch, TwFrame, useStatusDrop } from './Window.tsx';

/** The glyphs of the tabs of the right column. */
const SIDE_GLYPH: Record<SidePane, 'variable' | 'files' | 'outline' | 'seek' | 'bug'> = {
  variables: 'variable',
  files: 'files',
  outline: 'outline',
  find: 'seek',
  debugger: 'bug',
};

/**
 * The pane in front of the right column and of the bottom panel. They follow
 * the store of Atman (the View menu, ⌘I, the debugger), so the menus and the
 * keys of the engine move them as in the other looks. Help shows in the
 * bottom panel here; the plots have their own panel.
 */
function usePanes(session: Session | null) {
  const [side, setSide] = useState<SidePane>(() => {
    const top = useAtmanUi.getState().top;
    return isSidePane(top) ? top : 'variables';
  });
  const [low, setLow] = useState<LowPane>(() => {
    const s = useAtmanUi.getState();
    return s.top === 'help' ? 'help' : s.bottom;
  });
  useEffect(
    () =>
      useAtmanUi.subscribe((s, b) => {
        if (s.top !== b.top) {
          if (s.top === 'help') setLow('help');
          else if (isSidePane(s.top)) setSide(s.top);
        }
        if (s.help !== b.help && s.help) setLow('help');
        if (s.bottom !== b.bottom) setLow(s.bottom);
      }),
    [],
  );
  // A new run brings the console to the front, from its history or the help.
  const lastRun = useJupyter((s) => (session ? s.cells[session.id]?.at(-1)?.msgId : undefined));
  const seen = useRef(lastRun);
  useEffect(() => {
    if (lastRun && lastRun !== seen.current) {
      setLow((l) => (l === 'help' || l === 'history' ? 'console' : l));
    }
    seen.current = lastRun;
  }, [lastRun]);
  return {
    side,
    low,
    pickSide(p: SidePane) {
      setSide(p);
      useAtmanUi.setState({ top: p });
    },
    pickLow(p: LowPane) {
      setLow(p);
      if (p === 'help') useAtmanUi.setState({ top: 'help' });
      else useAtmanUi.setState({ bottom: p });
    },
  };
}

/**
 * The values that the last run of a cell changed, with the line of the cell
 * that set each one: the ends of the threads in the code. A run of the whole
 * file, of a line or of the console has no cell, so it has no thread.
 */
function useRunLinks(
  session: Session | null,
  tab: CodeTab | null,
): { run: string | null; links: Array<{ name: string; line: number }> } {
  const runs = useRuns(session);
  const meta = useRunMeta((s) => s.meta);
  const changed = useChangedNames(session);
  const typedAt = useCaret((s) => s.typedAt);
  const last = useMemo(() => runs.filter((r) => r.vars).at(-1) ?? null, [runs]);
  return useMemo(() => {
    void typedAt;
    const m = last ? meta[last.msgId] : undefined;
    if (!last || !m || !tab || tab.loading || m.path !== tab.path) return { run: null, links: [] };
    if (m.kind !== 'cell' && m.kind !== 'cell-next') return { run: null, links: [] };
    const st = stateOf(tab.id);
    if (!st) return { run: null, links: [] };
    const lines = st.doc.toString().split('\n');
    const cell = cellLinesOf(lines, m.title);
    if (!cell) return { run: null, links: [] };
    const links: Array<{ name: string; line: number }> = [];
    for (const name of changed) {
      const at = assignLineOf(lines, name, cell.first + 1, cell.last);
      if (at !== null) links.push({ name, line: at + 1 });
      if (links.length >= 5) break;
    }
    return { run: last.msgId, links };
  }, [last, meta, tab, changed, typedAt]);
}

/** The links of the last run, for the layout: they change after a run, not on each key. */
const useLinks = create<{ run: string | null; links: Array<{ name: string; line: number }> }>(
  () => ({ run: null, links: [] }),
);

/**
 * Keeps the links of the last run up to date. Only this small part follows
 * the keys (the lines of a cell move while you type), so the layout of
 * Atman does not draw again on each key.
 */
function RunLinksWatcher({ session, tab }: { session: Session | null; tab: CodeTab | null }) {
  const next = useRunLinks(session, tab);
  useEffect(() => {
    const now = useLinks.getState();
    const same =
      now.run === next.run &&
      now.links.length === next.links.length &&
      now.links.every((l, i) => l.name === next.links[i]?.name && l.line === next.links[i]?.line);
    if (!same) useLinks.setState(next);
  }, [next]);
  useEffect(() => () => useLinks.setState({ run: null, links: [] }), []);
  return null;
}

/**
 * The ends of the threads in the code: a small mark after the text of each
 * line that set a value. The editor lives in a shadow root, so the marks
 * stand in a layer over it, at the places that the editor gives.
 */
function CodeAnchors({
  tab,
  links,
}: {
  tab: CodeTab | null;
  links: ReadonlyArray<{ name: string; line: number }>;
}) {
  const box = useRef<HTMLDivElement | null>(null);
  const key = links.map((l) => `${l.name}@${l.line}`).join('|');

  // biome-ignore lint/correctness/useExhaustiveDependencies: the key holds the links; the load of the tab makes its view
  useEffect(() => {
    const el = box.current;
    const view = tab ? viewOf(tab.id) : null;
    if (!el || !view || links.length === 0) return;
    let frame = 0;
    const place = () => {
      frame = 0;
      const r = el.getBoundingClientRect();
      const s = view.scrollDOM.getBoundingClientRect();
      const doc = view.state.doc;
      for (const link of links) {
        const a = el.querySelector<HTMLElement>(
          `[data-tw-anchor="${CSS.escape(`code:${link.name}`)}"]`,
        );
        if (!a) continue;
        const c = link.line <= doc.lines ? view.coordsAtPos(doc.line(link.line).to) : null;
        const shown = c !== null && c.top >= s.top && c.bottom <= s.bottom;
        a.hidden = !shown;
        if (c && shown) {
          const x = Math.round(c.right - r.left + 12);
          const y = Math.round((c.top + c.bottom) / 2 - r.top - 1);
          a.style.transform = `translate(${x}px, ${y}px)`;
        }
      }
      // The threads measure again: the ends moved. (A scroll of the editor stays in its shadow root.)
      el.dispatchEvent(new Event('scroll'));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(place);
    };
    schedule();
    view.scrollDOM.addEventListener('scroll', schedule, { passive: true });
    const resize = new ResizeObserver(schedule);
    resize.observe(view.scrollDOM);
    const off = useCaret.subscribe(schedule);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      view.scrollDOM.removeEventListener('scroll', schedule);
      resize.disconnect();
      off();
    };
  }, [tab?.id, tab?.loading, key]);

  return (
    <div ref={box} className="tw-sci-anchors" aria-hidden>
      {links.map((l) => (
        <span key={l.name} className="tw-sci-anchor" data-tw-anchor={`code:${l.name}`} hidden />
      ))}
    </div>
  );
}

/** The open files of the editor, as tabs. */
function FileTabs({ repoId }: { repoId: string }) {
  const all = useCode((s) => s.tabs);
  const ide = useCode((s) => s.ide);
  const active = useCode((s) => s.groupActive[0]);
  const tabs = useMemo(
    () => all.filter((t) => t.repoId === repoId && t.ides.includes(ide) && groupIn(t, ide) === 0),
    [all, repoId, ide],
  );
  return (
    <div className="tw-sci-tabs" role="tablist" aria-label="Open files" onKeyDown={onTabKeys}>
      {tabs.map((t) => {
        const name = t.path.split('/').pop() ?? t.path;
        const on = t.id === active;
        return (
          <div key={t.id} className={`tw-sci-tab ${on ? 'is-on' : ''}`}>
            <button
              type="button"
              role="tab"
              aria-selected={on}
              tabIndex={on ? 0 : -1}
              onClick={() => showTab(t.id)}
              onAuxClick={(e) => {
                if (e.button === 1) closeTab(t.id);
              }}
              title={t.path}
              data-testid="code-tab"
            >
              <i className="tw-sci-tab-dot" style={{ background: tintOf(name) }} aria-hidden />
              <span className="tw-sci-tab-name">{name}</span>
              {t.dirty ? (
                <span className="tw-sci-tab-dirty" role="img" aria-label="Not saved" />
              ) : null}
            </button>
            <button
              type="button"
              className="tw-sci-tab-close"
              aria-label={`Close ${t.path}`}
              title="Close"
              onClick={() => closeTab(t.id)}
            >
              <Glyph name="close" size={9} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

/** The run control: Run file, the cell or the line (or the selection). */
function RunControl({ model }: { model: AtmanModel }) {
  return (
    <div className="tw-seg tw-sci-run" role="toolbar" aria-label="Run">
      <button
        type="button"
        className="is-on"
        onClick={() => model.run('file')}
        aria-label="Run file (F5)"
        title="Run file (F5)"
        data-testid="atman-run-file"
      >
        <Glyph name="play" size={10} />
        Run file
      </button>
      <button
        type="button"
        onClick={() => model.run('cell')}
        aria-label="Run cell (Command-Enter)"
        title="Run cell (⌘↩)"
        data-testid="atman-run-cell"
      >
        Cell
      </button>
      <button
        type="button"
        onClick={() => model.run('selection')}
        aria-label="Run line or selection (F9)"
        title="Run line or selection (F9)"
        data-testid="atman-run-line"
      >
        Line
      </button>
    </div>
  );
}

/** The editor panel: the tabs, the menus and the run control over the editor. */
function CodePanel({
  def,
  repoId,
  model,
  links,
}: {
  def: IdeDef;
  repoId: string;
  model: AtmanModel;
  links: ReadonlyArray<{ name: string; line: number }>;
}) {
  return (
    <section className="tw-panel tw-sci-code" aria-label="Code" data-tw-cells data-moss-fill>
      <header className="tw-sci-code-head">
        <FileTabs repoId={repoId} />
        <MenuBar menus={model.menus} className="tw-sci-menus" />
        <RunControl model={model} />
      </header>
      <div className="tw-sci-code-body">
        <EditorArea def={def} repoId={repoId} tabs="none" />
        <CodeAnchors tab={model.tab} links={links} />
      </div>
    </section>
  );
}

/** The values of the console: the rows, a picked run of the river, and a value opened large. */
function ValuesPane({ session, changed }: { session: Session; changed: ReadonlySet<string> }) {
  const picked = useRiver((s) => s.picked[session.id] ?? null);
  const [selected, setSelected] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  return (
    <>
      {picked ? (
        <VarSnapshot session={session} selected={selected} onSelect={setSelected} />
      ) : (
        <VarRows
          session={session}
          changed={changed}
          selected={selected}
          onSelect={(n) => setSelected((s) => (s === n ? null : n))}
          onOpen={setOpen}
        />
      )}
      {/* A picked value shows what it was made from: its sources, and the cells that made it. */}
      {selected ? (
        <div className="tw-sci-made">
          <InfoButton tool="made-from" className="tw-sci-made-info" />
          <MadeFrom session={session} name={selected} />
        </div>
      ) : null}
      {open ? <VarLarge session={session} name={open} onClose={() => setOpen(null)} /> : null}
    </>
  );
}

/** The right column: the pane in front (the values first) and the plots. */
function SidePanels({
  def,
  repoId,
  model,
  pane,
  onPane,
  changed,
}: {
  def: IdeDef;
  repoId: string;
  model: AtmanModel;
  pane: SidePane;
  onPane(p: SidePane): void;
  changed: ReadonlySet<string>;
}) {
  const { session } = model;
  const live = session && session.state !== 'dead' ? session : null;
  const count = useJupyter((s) => (live ? (s.variables[live.id]?.length ?? null) : null));
  const runs = useRuns(session);
  const plots = useJupyter((s) => (session ? s.plots[session.id] : undefined));
  const [plot, setPlot] = useState<string | null>(null);
  const front = plots?.find((p) => p.id === plot) ?? plots?.at(-1) ?? null;
  // The plot is named by the cell that drew it ("Plot"), or by its run in the console ("In [7]").
  const drew = front?.msgId ? runs.find((r) => r.msgId === front.msgId) : undefined;
  const plotTitle = !drew
    ? undefined
    : drew.kind === 'console' || drew.kind === 'selection'
      ? drew.n !== null
        ? `In [${drew.n}]`
        : undefined
      : drew.title;
  const def0 = SIDE_PANES.find((p) => p.id === pane) ?? SIDE_PANES[0];
  return (
    <div className={`tw-sci-side ${front ? 'has-plots' : ''}`}>
      <Panel
        k={def0?.k}
        title={def0?.title ?? 'Variables'}
        meta={pane === 'variables' && count !== null ? valuesText(count) : undefined}
        className={`tw-sci-pane is-${pane}`}
        actions={
          <div className="tw-sci-panetabs" role="tablist" aria-label="Panes" onKeyDown={onTabKeys}>
            {SIDE_PANES.map((p) => (
              <button
                key={p.id}
                type="button"
                role="tab"
                className="tw-icon-btn"
                aria-selected={pane === p.id}
                tabIndex={pane === p.id ? 0 : -1}
                aria-label={p.title}
                title={p.title}
                onClick={() => onPane(p.id)}
                data-testid={`atman-tab-${p.id}`}
              >
                <Glyph name={SIDE_GLYPH[p.id]} size={14} />
              </button>
            ))}
          </div>
        }
      >
        {pane === 'variables' ? (
          live ? (
            <ValuesPane session={live} changed={changed} />
          ) : (
            <p className="tw-empty">
              The values of the console show here. Run a cell (⌘↩) to start a kernel.
            </p>
          )
        ) : null}
        {pane === 'files' ? <CodeTree repoId={repoId} writable={model.writable} /> : null}
        {pane === 'outline' ? <Outline tab={model.tab} /> : null}
        {pane === 'find' ? <SearchPanel repoId={repoId} /> : null}
        {pane === 'debugger' ? <DebugSide repoId={repoId} def={def} /> : null}
      </Panel>
      <Panel
        k="P"
        title="Plots"
        meta={plotTitle}
        label="Plots"
        className="tw-sci-plots"
        actions={<PlotTools session={session} current={front?.id ?? null} />}
      >
        <PlotsBody session={session} current={front?.id ?? null} onPick={setPlot} />
      </Panel>
      {front ? (
        // The border stands in the gap under the first row.
        <Edge
          ide={def.id}
          pane="stack"
          at="end"
          style={{ gridRow: '1 / 2', gridColumn: '1 / 2' }}
          measure={(edge) =>
            edge.parentElement?.querySelector<HTMLElement>(':scope > .tw-sci-pane') ?? null
          }
          partner={(edge) =>
            edge.parentElement?.querySelector<HTMLElement>(':scope > .tw-sci-plots') ?? null
          }
        />
      ) : null}
    </div>
  );
}

/** The dots of the river: the last runs of the console. A click shows the values after a run. */
function RiverDots({ session }: { session: Session }) {
  const runs = useRuns(session);
  const picked = useRiver((s) => s.picked[session.id] ?? null);
  const compare = useRiver((s) => s.compare[session.id] ?? null);
  if (runs.length === 0) return <span className="tw-river-text">River · no runs yet</span>;
  const shown = runs.slice(-10);
  return (
    <div className="tw-river" role="toolbar" aria-label="River: the last runs">
      {shown.map((r, i) => {
        const on = r.msgId === picked || r.msgId === compare;
        const what = `Run ${r.n ?? ''}: ${r.title}${r.status === 'error' ? ', an error' : ''}`;
        return (
          <button
            key={r.msgId}
            type="button"
            className={`tw-river-dot ${r.status === 'error' ? 'is-error' : ''} ${on ? 'is-on' : ''}`}
            style={{ '--k': (i + 1) / shown.length } as CSSProperties}
            aria-pressed={on}
            aria-label={`${what}. Show the values after it.`}
            title={`${what} · ⌥ click a second run to compare`}
            onClick={(e) => pickRun(session.id, on && !e.altKey ? null : r.msgId, e.altKey)}
          />
        );
      })}
      <span className="tw-river-text">River · {runsText(runs.length)}</span>
      <InfoButton tool="river" />
      {picked ? (
        <button type="button" className="tw-link" onClick={() => pickRun(session.id, null)}>
          Back to now
        </button>
      ) : null}
    </div>
  );
}

/** The console with terminals off: why, and the consent. */
function ShellOff({ repoId }: { repoId: string }) {
  return (
    <div className="tw-empty is-block">
      <p>
        The console runs a kernel of this computer: your code runs as you, in the folder of the
        repo. Allow terminals to start one.
      </p>
      <button type="button" className="tw-btn" onClick={() => void allowAccess(repoId, 'shell')}>
        <Glyph name="terminal" size={13} /> Allow terminals
      </button>
    </div>
  );
}

/** The bottom panel: the console and the other panes, with the river. */
function LowPanel({
  repoId,
  access,
  model,
  pane,
  onPane,
  consoleView,
}: {
  repoId: string;
  access: RepoAccess | undefined;
  model: AtmanModel;
  pane: LowPane;
  onPane(p: LowPane): void;
  consoleView: 'log' | 'stack';
}) {
  const { session } = model;
  const live = session && session.state !== 'dead' ? session : null;
  let body: React.ReactNode = null;
  if (pane === 'console') {
    if (access && !access.shell) body = <ShellOff repoId={repoId} />;
    else if (!live)
      body = <ConsoleStart repoId={repoId} session={session} languages={model.languages} />;
    else body = <ConsoleView session={live} theme={model.theme} view={consoleView} />;
  } else if (pane === 'history') body = <History session={session} />;
  else if (pane === 'help') body = <Help />;
  else if (pane === 'terminal')
    body = <PanelTerminal repoId={repoId} access={access} colors={model.colors} />;
  else if (pane === 'tests') body = <TestLanes repoId={repoId} />;
  else body = <DebugPanel repoId={repoId} />;
  return (
    <section className="tw-panel tw-sci-low" aria-label="Console">
      <header className="tw-panel-head">
        <Key>C</Key>
        <div
          className="tw-seg tw-sci-lowtabs"
          role="tablist"
          aria-label="Console and more"
          onKeyDown={onTabKeys}
        >
          {LOW_PANES.map((p) => (
            <button
              key={p.id}
              type="button"
              role="tab"
              aria-selected={pane === p.id}
              tabIndex={pane === p.id ? 0 : -1}
              className={pane === p.id ? 'is-on' : undefined}
              onClick={() => onPane(p.id)}
              data-testid={`atman-tab-${p.id}`}
            >
              {pane === p.id ? <i className="tw-seg-dot" aria-hidden /> : null}
              {p.title}
            </button>
          ))}
        </div>
        {live ? <RiverDots session={live} /> : null}
        <span className="tw-panel-tools">
          {pane === 'tests' ? <InfoButton tool="lanes" /> : null}
          <button
            type="button"
            className="tw-icon-btn"
            aria-label="Interrupt the kernel"
            title="Interrupt"
            disabled={session?.state !== 'busy'}
            onClick={() => session && void interrupt(session)}
          >
            <Glyph name="stop" size={11} />
          </button>
        </span>
      </header>
      <div className="tw-panel-body">{body}</div>
    </section>
  );
}

/** The offsets of the cells ("# %%") of a text, read once for each version of the text. */
const startsOf = new WeakMap<object, number[]>();
function cellStarts(doc: { iterLines(): Iterable<string> }): number[] {
  const known = startsOf.get(doc);
  if (known) return known;
  const mark = /^\s*#\s*(%%|In\[|<codecell>)/;
  const out: number[] = [];
  let at = 0;
  for (const line of doc.iterLines()) {
    if (mark.test(line)) out.push(at);
    at += line.length + 1;
  }
  startsOf.set(doc, out);
  return out;
}

/** The start of the status line: the branch, the cell of the caret and the save. */
function Status({ repoId, tab }: { repoId: string; tab: CodeTab | null }) {
  const own = useRef<HTMLSpanElement | null>(null);
  useStatusDrop(own);
  const head = useCaret((s) => s.pos[0].head);
  const cell = useMemo(() => {
    const st = tab ? stateOf(tab.id) : undefined;
    if (!st) return null;
    const starts = cellStarts(st.doc);
    if (starts.length === 0) return null;
    let n = 0;
    for (const at of starts) {
      if (at > head) break;
      n++;
    }
    return { n: Math.max(1, n), of: starts.length };
  }, [tab, head]);
  // The save and the branch stay longest; the facts of the caret go first.
  return (
    <span ref={own} className="tw-sci-status" data-testid="code-status">
      <span data-drop="3">
        <BranchChip repoId={repoId} />
      </span>
      {cell ? (
        <span data-drop="5">
          cell {cell.n} of {cell.of}
        </span>
      ) : null}
      {tab ? (
        <span data-drop="2">{tab.saving ? 'Saving…' : tab.dirty ? 'Not saved' : 'Saved'}</span>
      ) : null}
    </span>
  );
}

/**
 * The end of the status line: the language server, the line and the column, the kernel, and
 * Layouts. The kernel also shows in the top bar, so it drops early; Layouts never drops.
 */
function StatusEnd({
  repoId,
  model,
  ide,
}: {
  repoId: string;
  model: AtmanModel;
  ide: IdeDef['id'];
}) {
  const c = useCaret((s) => s.pos[0]);
  const { tab, session } = model;
  return (
    <>
      {tab ? (
        <span data-drop="7">
          <LspChip repoId={repoId} tab={tab} />
        </span>
      ) : null}
      {tab ? (
        <span data-testid="code-cursor" data-drop="4">
          Ln {c.line}, Col {c.col}
        </span>
      ) : null}
      <span data-drop="6">{kernelStatus(session)}</span>
      <LayoutsButton ide={ide} />
    </>
  );
}

export function ThreadworkScience({ def, repoId, access }: LayoutProps) {
  const root = useRef<HTMLDivElement | null>(null);
  const { prefs } = useLook(def.id);
  const model = useAtman(def, repoId, access);
  const { session, tab } = model;
  const repoName = useWorld((s) => s.islands.find((i) => i.repoId === repoId)?.name ?? 'repo');
  const panes = usePanes(session);
  const changed = useChangedNames(session);
  const run = useLinks((s) => s.run);
  const links = useLinks((s) => s.links);

  // The Run cell button is in the run control here: the editor's own Run cell has no test id.
  // (A layout effect: it comes before the editor makes its view.)
  useLayoutEffect(() => {
    setRunCellTestId(null);
  }, []);

  const threads: Thread[] =
    run && panes.side === 'variables'
      ? links.map((l) => ({
          id: `${run}:${l.name}`,
          from: `code:${l.name}`,
          to: `var:${l.name}`,
          shape: 'elbow',
          turn: 'end',
        }))
      : [];

  // The values and the plots, and the console: both always show, at the place where you docked them.
  const docked: Panes = {
    tools: {
      name: 'Variables and plots',
      open: true,
      node: (
        <SidePanels
          def={def}
          repoId={repoId}
          model={model}
          pane={panes.side}
          onPane={panes.pickSide}
          changed={changed}
        />
      ),
    },
    panel: {
      name: 'Console',
      open: true,
      node: (
        <LowPanel
          repoId={repoId}
          access={access}
          model={model}
          pane={panes.low}
          onPane={panes.pickLow}
          consoleView={prefs.consoleView}
        />
      ),
    },
  };

  return (
    <Docking ide={def.id} panes={docked}>
      <TwFrame
        room={def.id}
        hue={def.id}
        testId={`moss-${def.id}`}
        crumb={[repoName, ...(tab ? tab.path.split('/') : [])]}
        className="tw-sci"
        bodyClassName="tw-sci-body"
        chips={
          <>
            <DebugCapsule repoId={repoId} def={def} />
            <KernelChip
              session={session}
              onInterrupt={() => session && void interrupt(session)}
              onRestart={() => session && void restart(session)}
              testId="atman-kernel"
              interruptTestId="atman-interrupt"
            />
            <ConsentSwitch repoId={repoId} access={access} scope="write" />
            <ConsentSwitch repoId={repoId} access={access} scope="shell" />
          </>
        }
        status={<Status repoId={repoId} tab={tab} />}
        statusEnd={<StatusEnd repoId={repoId} model={model} ide={def.id} />}
      >
        <RunLinksWatcher session={session} tab={tab} />
        <SciGrid ide={def.id} root={root} threads={threads} caretTag={prefs.caretTag}>
          <CodePanel def={def} repoId={repoId} model={model} links={links} />
        </SciGrid>
        <AtmanDialogs model={model} def={def} />
      </TwFrame>
    </Docking>
  );
}

/**
 * The grid of Atman: the left place, the code over the foot, the right place. The first size of a
 * place is the first size of the pane in front of it. The threads and the tag of the caret draw over
 * the whole grid, so they stand in the grid, never in a berth (a berth hides what overflows it).
 */
function SciGrid({
  ide,
  root,
  threads,
  caretTag,
  children,
}: {
  ide: IdeDef['id'];
  root: RefObject<HTMLDivElement | null>;
  threads: Thread[];
  caretTag: boolean;
  children: ReactNode;
}) {
  const layout = useLayoutProps(ide);
  const has = useBerths();
  const d = useDocking();
  const front = d?.front;
  const lead = d?.lead;
  // A thread runs from the end of a line of code to its value, so it shows when the values stand
  // to the right of the code, in their place. On the left or at the foot it would cross the code.
  const toRight =
    has.right && d?.dock.tools === 'right' && front?.right === 'tools' && d.sheet !== 'tools';
  let i = 0;
  const step = () => ({ '--i': i++ }) as CSSProperties;
  const style = {
    ...layout.style,
    '--moss-first-left': `var(--tw-first-${lead?.left ?? 'tools'})`,
    '--moss-first-right': `var(--tw-first-${lead?.right ?? 'tools'})`,
    '--moss-first-bottom': `var(--tw-first-${lead?.bottom ?? 'panel'}-h)`,
  } as CSSProperties;
  return (
    <div
      ref={root}
      className={`tw-sci-grid tw-cascade ${has.left ? 'has-left' : ''} ${has.right ? 'has-right' : ''}`}
      data-tw-root
      data-moss-layout={layout['data-moss-layout']}
      style={style}
    >
      <Berth place="left" className="tw-sci-west" style={step()} />
      <div className="tw-sci-center" style={step()}>
        {children}
        <Berth place="bottom" className="tw-sci-foot" />
      </div>
      <Berth place="right" className="tw-sci-east" style={step()} />
      <Threads root={root} threads={toRight ? threads : []} />
      {caretTag ? <CaretTag root={root} cells /> : null}
    </div>
  );
}
