/**
 * Threadwork for the notebook engine: Zeal, the way "Code, notes and charts
 * on one page".
 *
 * - The top bar: the path of the notebook (it opens Go to File), the rail of
 *   the rooms, the kernel chip, "Run all" in the hue, and the consents.
 * - "O Contents": the headings of the notebook as dots on a line. The section
 *   of the cell in front has a full dot; a section with a cell that has old
 *   values has a dot in the warn color. A click goes to the heading.
 * - The page: the title and the first text large, then the cells. A code cell
 *   has its run number in a round marker in the left margin, and its outputs
 *   under a dashed line. The cell in front has the outline of the hue and a
 *   soft ring. A cell with old values is hatched, with a chip that runs it
 *   again.
 * - Threads in the right margin of the page link each cell to the cells that
 *   use its values; a thread to an old value is dashed and quiet.
 * - "L Loom · values": the values that the cells set, the cell of each one,
 *   the cells that use it ("→ 2") or "old". The values of the cell in front
 *   are in the pastel fill of the hue. A click goes to the cell.
 * - The contents start on the left and the loom on the right; both dock at
 *   any place (moss/layout/Dock.tsx) and never close. The foot under the page
 *   is a place too.
 * - The status line: the branch, the code cells and the old ones, the save;
 *   at its end the kernel and its state, and Layouts. A narrow window drops
 *   the least needed items whole.
 *
 * The cells, their keys (⇧↩, A, B, D D, M, Y…) and their test ids are the
 * cells of Zeal (Zeal.tsx, notebook/), so the looks of Zeal work the same.
 */
import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useWorld } from '../../kernel/world.ts';
import { Glyph } from '../../ui/icons.tsx';
import type { LayoutProps } from '../chrome.tsx';
import { BranchChip } from '../git/BranchChip.tsx';
import type { IdeId } from '../ides.ts';
import { useJupyter } from '../jupyter.ts';
import {
  Berth,
  Docking,
  LayoutsButton,
  type Panes,
  useBerths,
  useDocking,
  useLayoutProps,
} from '../layout/index.ts';
import { themeOf, useMoss } from '../moss.ts';
import {
  addCell,
  type CellRun,
  deleteSelection,
  focusCell,
  interruptKernel,
  moveSelection,
  type NbDoc,
  openNotebook,
  reloadNotebook,
  restartKernel,
  runAll,
  runCells,
  saveNotebook,
} from '../notebook/docs.ts';
import { type NbCell, nbLanguage } from '../notebook/model.ts';
import { type Threads, threadsOf } from '../notebook/threads.ts';
// Pulse: a request in front shows its request page in Zeal too.
import { useZealRequest, ZealRequestPage } from '../pulse/index.ts';
import { useCode } from '../store.ts';
import {
  CellShell,
  KeysSheet,
  NoNotebook,
  useCellFocus,
  useCommandKeys,
  useFrontDoc,
} from '../Zeal.tsx';
import { Icon } from './art.tsx';
import { InfoButton } from './Info.tsx';
import { KernelChip, kernelStatus } from './Kernel.tsx';
import {
  type Arc,
  arcPlan,
  cellSummary,
  contentsOf,
  type LoomValue,
  linksOf,
  loomValues,
} from './nb.ts';
import { Panel } from './parts.tsx';
import { ConsentSwitch, TwFrame, useStatusDrop } from './Window.tsx';

/** The threads of the values of a notebook (notebook/threads.ts), or null with no notebook. */
function useNbThreads(doc: NbDoc | null): Threads | null {
  const nb = doc?.nb ?? null;
  const runs = doc?.runs;
  return useMemo(() => {
    if (!nb) return null;
    return threadsOf(
      nb.cells
        .filter((c) => c.type === 'code')
        .map((c) => {
          const run = runs?.[c.id];
          return {
            id: c.id,
            code: c.source,
            ranAt: run?.endedAt ?? null,
            edited: run ? run.source !== c.source : false,
          };
        }),
    );
  }, [nb, runs]);
}

/** The run number of a code cell in a round marker: "*" while it runs, a ring before its first run. */
function Marker({ cell, run, old }: { cell: NbCell; run: CellRun | undefined; old: boolean }) {
  const busy = run?.status === 'queued' || run?.status === 'running';
  const error = run?.status === 'error';
  const n = cell.count;
  return (
    <span
      className={`tw-nb-n ${old ? 'is-old' : ''} ${error ? 'is-error' : ''} ${n === null && !busy ? 'is-none' : ''}`}
      role="img"
      aria-label={busy ? 'Running' : n !== null ? `Run ${n}` : 'Not run yet'}
    >
      {busy ? '*' : (n ?? '')}
    </span>
  );
}

/** The tools of the cell in front: run it, move it, delete it. */
function CellTools({ doc, cell }: { doc: NbDoc; cell: NbCell }) {
  return (
    <div className="tw-nb-tools" role="toolbar" aria-label="The cell">
      <button
        type="button"
        className="tw-icon-btn"
        aria-label="Run the cell (Command-Enter)"
        title="Run (⌘↩)"
        onClick={() => void runCells(doc.key, [cell.id])}
        data-testid="zeal-run-cell"
      >
        <Glyph name="play" size={12} />
      </button>
      <button
        type="button"
        className="tw-icon-btn"
        aria-label="Move the cell up (Option-Up)"
        title="Up (⌥↑)"
        onClick={() => moveSelection(doc.key, -1)}
      >
        <Glyph name="chevron-up" size={13} />
      </button>
      <button
        type="button"
        className="tw-icon-btn"
        aria-label="Move the cell down (Option-Down)"
        title="Down (⌥↓)"
        onClick={() => moveSelection(doc.key, 1)}
      >
        <Glyph name="chevron-down" size={13} />
      </button>
      <button
        type="button"
        className="tw-icon-btn"
        aria-label="Delete the cell (D, D)"
        title="Delete (D, D)"
        onClick={() => deleteSelection(doc.key)}
      >
        <Glyph name="trash" size={12} />
      </button>
    </div>
  );
}

/** "O Contents": the headings as dots on a line. */
function Contents({ doc, threads }: { doc: NbDoc | null; threads: Threads | null }) {
  const items = useMemo(
    () =>
      doc?.nb
        ? contentsOf(doc.nb.cells, doc.focus, threads?.stale ?? new Map<string, string[]>())
        : [],
    [doc?.nb, doc?.focus, threads],
  );
  return (
    <Panel k="O" title="Contents" className="tw-nb-contents" testId="zeal-contents">
      {items.length === 0 ? (
        <p className="tw-empty">The headings of the text cells show here.</p>
      ) : (
        <ol className="tw-nb-toc">
          {items.map((h, i) => (
            <li
              // Two headings of one cell share its id: their place keeps them apart.
              // biome-ignore lint/suspicious/noArrayIndexKey: the headings keep their order
              key={`${h.id}:${i}`}
              className={`is-h${h.level} ${h.front ? 'is-front' : ''} ${h.old ? 'is-old' : ''}`}
            >
              <button
                type="button"
                onClick={() => doc && focusCell(doc.key, h.id, 'command')}
                aria-current={h.front ? 'location' : undefined}
                aria-label={`${h.text}${h.old ? ', a cell here has old values' : ''}`}
                title={h.old ? 'A cell of this part has old values' : undefined}
              >
                <i className="tw-nb-toc-dot" aria-hidden />
                <span>{h.text}</span>
              </button>
            </li>
          ))}
        </ol>
      )}
    </Panel>
  );
}

/** "L Loom · values": the values that the cells set, and the cells that use them. */
function Loom({ doc, values }: { doc: NbDoc | null; values: readonly LoomValue[] }) {
  return (
    <Panel
      k="L"
      title="Loom"
      meta="values"
      label="Loom: the values of the cells"
      className="tw-nb-loom"
      actions={<InfoButton tool="loom" />}
    >
      {values.length === 0 ? (
        <p className="tw-empty">
          The values that the code cells set show here, with the cells that use them.
        </p>
      ) : (
        <ol className="tw-nb-vals tw-cascade" data-testid="zeal-loom">
          {values.map((v, i) => {
            const on = doc?.focus === v.writer;
            const uses = v.readers.length ? `, used in cell ${v.readers.join(' and ')}` : '';
            return (
              <li key={v.key} style={{ '--i': Math.min(i, 12) } as CSSProperties}>
                <button
                  type="button"
                  className={`tw-nb-val ${on ? 'tw-on' : ''} ${v.old ? 'is-old' : ''}`}
                  onClick={() => doc && focusCell(doc.key, v.writer, 'command')}
                  aria-label={`${v.name}, set in cell ${v.cell}${uses}${v.old ? ', old' : ''}`}
                  aria-current={on ? 'true' : undefined}
                >
                  <span className="tw-nb-val-n">{i + 1}</span>
                  <span className="tw-nb-val-name">
                    {v.name}
                    <small>cell {v.cell}</small>
                  </span>
                  <span className="tw-nb-val-tags">
                    {v.readers.length ? (
                      <span className="tw-nb-val-tag">→ {v.readers.join(', ')}</span>
                    ) : null}
                    {v.old ? <span className="tw-nb-val-tag is-old">old</span> : null}
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
      )}
    </Panel>
  );
}

/** The places of the code cells in the sheet: the top and the height of each, and their right edge. */
interface Geometry {
  x: number;
  cells: Record<string, { top: number; h: number }>;
}

function sameGeometry(a: Geometry | null, b: Geometry): boolean {
  if (!a || a.x !== b.x) return false;
  const ka = Object.keys(a.cells);
  const kb = Object.keys(b.cells);
  return (
    ka.length === kb.length &&
    kb.every((k) => a.cells[k]?.top === b.cells[k]?.top && a.cells[k]?.h === b.cells[k]?.h)
  );
}

/** The threads in the right margin of the page, from each cell to the cells that use its values. */
function Arcs({ arcs, geo }: { arcs: readonly Arc[]; geo: Geometry | null }) {
  if (!geo || arcs.length === 0) return null;
  const port = (c: { top: number; h: number }, n: number) =>
    c.top + Math.min(Math.max(14, c.h - 10), 20 + 11 * n);
  return (
    <svg className="tw-nb-arcs" width={geo.x + 120} height={1} aria-hidden>
      {arcs.map((a) => {
        const from = geo.cells[a.from];
        const to = geo.cells[a.to];
        if (!from || !to) return null;
        const y1 = port(from, a.outPort);
        const y2 = port(to, a.inPort);
        const bend = 40 + 22 * (Math.min(a.lane, 4) - 1);
        const x = geo.x;
        return (
          <g key={a.id} className={a.soft ? 'is-soft' : undefined}>
            <path
              className="tw-thread-path"
              d={`M${x},${y1} C${x + bend},${y1} ${x + bend},${y2} ${x},${y2}`}
              pathLength={a.soft ? undefined : 1}
            />
            <circle className="tw-thread-node" cx={x} cy={y1} r={3.5} />
            <circle className="tw-thread-dot" cx={x} cy={y2} r={3.5} />
          </g>
        );
      })}
    </svg>
  );
}

/** The page: the cells, with their markers, their outputs and the threads of their values. */
function Page({
  doc,
  theme,
  readOnly,
  threads,
  arcs,
}: {
  doc: NbDoc;
  theme: string;
  readOnly: boolean;
  threads: Threads | null;
  arcs: readonly Arc[];
}) {
  const nb = doc.nb;
  const sheet = useRef<HTMLDivElement | null>(null);
  const [geo, setGeo] = useState<Geometry | null>(null);
  const ids = nb ? nb.cells.map((c) => c.id).join(',') : '';

  // The places of the cells, again after each change of their sizes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the ids of the cells hold the list
  useLayoutEffect(() => {
    const el = sheet.current;
    if (!el) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const r = el.getBoundingClientRect();
      const next: Geometry = { x: 0, cells: {} };
      for (const c of el.querySelectorAll<HTMLElement>('[data-arc]')) {
        const b = c.getBoundingClientRect();
        next.cells[c.dataset.arc as string] = {
          top: Math.round(b.top - r.top),
          h: Math.round(b.height),
        };
        next.x = Math.max(next.x, Math.round(b.right - r.left));
      }
      setGeo((g) => (sameGeometry(g, next) ? g : next));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    schedule();
    const resize = new ResizeObserver(schedule);
    resize.observe(el);
    for (const c of el.querySelectorAll('[data-arc]')) resize.observe(c);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      resize.disconnect();
    };
  }, [ids]);

  if (!nb) return null;
  const language = nbLanguage(nb);
  return (
    <div className="tw-nb-sheet" ref={sheet}>
      {nb.cells.map((cell, i) => {
        const old = threads?.stale.get(cell.id);
        return (
          <CellShell
            key={cell.id}
            doc={doc}
            cell={cell}
            index={i}
            theme={theme}
            language={language}
            readOnly={readOnly}
            frame={({ body, outputs, focused }) =>
              cell.type === 'code' ? (
                <div className={`tw-nb-card ${old ? 'is-old' : ''}`} data-arc={cell.id}>
                  <Marker cell={cell} run={doc.runs[cell.id]} old={old !== undefined} />
                  {focused ? <CellTools doc={doc} cell={cell} /> : null}
                  {old ? (
                    <button
                      type="button"
                      className="tw-nb-old"
                      onClick={() => void runCells(doc.key, [cell.id])}
                      aria-label={`Old values of ${old.join(' and ')}. Run this cell again.`}
                      title={`This cell used old values of ${old.join(' and ')}. Run it again.`}
                    >
                      <Icon name="warn" size={11} />
                      Old values
                    </button>
                  ) : null}
                  <div className="tw-nb-in">{body}</div>
                  {cell.outputs.length > 0 && !doc.folded[cell.id] ? (
                    <div className="tw-nb-out">{outputs}</div>
                  ) : null}
                </div>
              ) : (
                <div className="tw-nb-text">{body}</div>
              )
            }
          />
        );
      })}
      <div className="tw-nb-add">
        <button
          type="button"
          className="tw-btn"
          onClick={() => addCell(doc.key, 'end', 'code')}
          data-testid="zeal-add-code"
        >
          <Glyph name="plus" size={12} /> Code <kbd className="tw-kbd">B</kbd>
        </button>
        <button
          type="button"
          className="tw-btn"
          onClick={() => addCell(doc.key, 'end', 'markdown')}
          data-testid="zeal-add-text"
        >
          <Glyph name="plus" size={12} /> Text <kbd className="tw-kbd">M</kbd>
        </button>
      </div>
      <Arcs arcs={arcs} geo={geo} />
    </div>
  );
}

/** The start of the status line: the branch, the code cells and the old ones, the save. */
function Status({ repoId, doc, old }: { repoId: string; doc: NbDoc | null; old: number }) {
  const own = useRef<HTMLSpanElement | null>(null);
  useStatusDrop(own);
  const code = doc?.nb ? doc.nb.cells.filter((c) => c.type === 'code').length : 0;
  // In a narrow window the save stays longest; the kernel at the end goes first (the top bar has it).
  return (
    <span ref={own} className="tw-nb-status">
      <span data-drop="2">
        <BranchChip repoId={repoId} />
      </span>
      {doc?.nb ? <span data-drop="3">{cellSummary(code, old)}</span> : null}
      {doc?.nb ? (
        <span data-drop="1">
          {doc.saving
            ? 'Saving…'
            : doc.conflict
              ? 'Changed on disk'
              : doc.dirty
                ? 'Not saved'
                : 'Saved'}
        </span>
      ) : null}
    </span>
  );
}

export function ThreadworkNotebook({ def, repoId, access }: LayoutProps) {
  // The keys of the notebook work in the whole room: also after a click on the top bar.
  const root = useRef<HTMLDivElement | null>(null);
  const doc = useFrontDoc(repoId);
  const theme = useMoss((s) => themeOf(def.id, s));
  const repoName = useWorld((s) => s.islands.find((i) => i.repoId === repoId)?.name ?? 'repo');
  const front = useCode(
    (s) => s.tabs.find((t) => t.id === s.active && t.repoId === repoId)?.path ?? null,
  );
  const session = useJupyter((s) => (doc?.session ? s.sessions[doc.session] : undefined));
  const [help, setHelp] = useState(false);
  const onHelp = useCallback(() => setHelp(true), []);
  const readOnly = access?.write !== true;
  useCommandKeys(root, doc, onHelp);
  useCellFocus(root, doc);

  // A notebook that came to the front (Go to File, or from another IDE) opens here.
  useEffect(() => {
    if (front?.toLowerCase().endsWith('.ipynb')) void openNotebook(repoId, front);
  }, [front, repoId]);

  const threads = useNbThreads(doc);
  const code = useMemo(
    () => (doc?.nb ? doc.nb.cells.filter((c) => c.type === 'code') : []),
    [doc?.nb],
  );
  const links = useMemo(() => (threads ? linksOf(code, threads) : []), [code, threads]);
  const values = useMemo(
    () => (threads ? loomValues(code, threads, links) : []),
    [code, threads, links],
  );
  const arcs = useMemo(
    () =>
      arcPlan(
        code.map((c) => c.id),
        links,
      ),
    [code, links],
  );
  const ready = doc && !doc.loading && !doc.error && doc.nb;

  const request = useZealRequest(repoId);
  let page: ReactNode;
  if (request) page = <ZealRequestPage tab={request} />;
  else if (!doc) page = <NoNotebook repoId={repoId} />;
  else if (doc.loading) page = <p className="tw-empty">Opening {doc.path}…</p>;
  else if (doc.error || !doc.nb)
    page = <p className="tw-empty is-error">{doc.error ?? 'This notebook did not open.'}</p>;
  else page = <Page doc={doc} theme={theme} readOnly={readOnly} threads={threads} arcs={arcs} />;

  // The contents and the loom always show, at the place where you docked them.
  const panes: Panes = {
    side: {
      name: 'Contents',
      open: true,
      node: <Contents doc={ready ? doc : null} threads={threads} />,
    },
    tools: {
      name: 'Loom',
      open: true,
      node: <Loom doc={ready ? doc : null} values={values} />,
    },
  };

  return (
    <Docking ide={def.id} panes={panes}>
      <TwFrame
        room={def.id}
        hue={def.id}
        testId={`moss-${def.id}`}
        crumb={[repoName, ...(doc ? doc.path.split('/') : [])]}
        className="tw-nb"
        bodyClassName="tw-nb-body"
        rootRef={root}
        chips={
          <>
            <KernelChip
              session={session}
              onInterrupt={() => doc && void interruptKernel(doc.key)}
              onRestart={() => doc && void restartKernel(doc.key)}
              testId="zeal-kernel"
            />
            <button
              type="button"
              className="tw-chip tw-runall"
              onClick={() => doc && runAll(doc.key)}
              disabled={!ready}
              aria-label="Run all the cells (Control-Shift-Enter)"
              title="Run all (⌃⇧↩)"
              data-testid="zeal-run-all"
            >
              <Glyph name="play" size={11} />
              Run all
            </button>
            <ConsentSwitch repoId={repoId} access={access} scope="write" />
            <ConsentSwitch repoId={repoId} access={access} scope="shell" />
          </>
        }
        status={<Status repoId={repoId} doc={doc} old={threads?.stale.size ?? 0} />}
        statusEnd={
          <>
            <span data-drop="4">{kernelStatus(session)}</span>
            <LayoutsButton ide={def.id} />
          </>
        }
      >
        <NbGrid ide={def.id}>
          <main className="tw-nb-page" aria-label={doc ? doc.path : 'Notebook'} data-moss-fill>
            {doc?.conflict ? (
              <div className="tw-nb-conflict" role="alert">
                <p>
                  This notebook changed on disk after you opened it. Reload it (your changes go
                  away), or keep yours and save it over the file.
                </p>
                <button
                  type="button"
                  className="tw-btn"
                  onClick={() => void reloadNotebook(doc.key)}
                >
                  Reload
                </button>
                <button
                  type="button"
                  className="tw-btn"
                  onClick={() => void saveNotebook(doc.key, true)}
                >
                  Keep mine
                </button>
              </div>
            ) : null}
            {page}
          </main>
        </NbGrid>
        {help ? <KeysSheet onClose={() => setHelp(false)} /> : null}
      </TwFrame>
    </Docking>
  );
}

/**
 * The grid of the notebook: the left place, the page over the foot, the right place. The first
 * size of a place is the first size of the pane in front of it.
 */
function NbGrid({ ide, children }: { ide: IdeId; children: ReactNode }) {
  const layout = useLayoutProps(ide);
  const has = useBerths();
  const lead = useDocking()?.lead;
  let i = 0;
  const step = () => ({ '--i': i++ }) as CSSProperties;
  const style = {
    ...layout.style,
    '--moss-first-left': `var(--tw-first-${lead?.left ?? 'side'})`,
    '--moss-first-right': `var(--tw-first-${lead?.right ?? 'tools'})`,
    '--moss-first-bottom': `var(--tw-first-${lead?.bottom ?? 'tools'}-h)`,
  } as CSSProperties;
  return (
    <div
      className={`tw-nb-grid tw-cascade ${has.left ? 'has-left' : ''} ${has.right ? 'has-right' : ''}`}
      data-moss-layout={layout['data-moss-layout']}
      style={style}
    >
      <Berth place="left" className="tw-nb-west" style={step()} />
      <div className="tw-nb-center" style={step()}>
        {children}
        <Berth place="bottom" className="tw-nb-foot" />
      </div>
      <Berth place="right" className="tw-nb-east" style={step()} />
    </div>
  );
}
