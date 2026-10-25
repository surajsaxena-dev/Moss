/**
 * Zeal: the notebook IDE of Moss, in the Jupyter way of work. It opens
 * notebook files (.ipynb) of the repo, and each notebook has its own kernel.
 *
 * Three looks show the same notebook:
 *
 * - Folio: paper and type. Each cell is a sheet; text sets as the page of a
 *   book, code sits in a well, and its output prints under a fold with the
 *   time of the run. The seal in the margin is the number of the run.
 * - Loom: threads of state. Each value is a thread from the cell that writes
 *   it to the cells that read it. A changed cell makes the threads under it
 *   slack: the cells with old values say so, and one button runs them again.
 * - Lens: focus and context. The cell that you work on is large; the other
 *   cells are beads (a first line and a small note of the output). A strip
 *   shows the whole notebook and where the lens is.
 *
 * The keys of Jupyter work in all looks (notebook/keys.ts). Outputs never run
 * a script. Code runs only with the consent for terminals; the file changes
 * only with the consent for changes, when you save.
 */
import { type CSSProperties, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { useAccess } from '../kernel/access.ts';
import { useWorld } from '../kernel/world.ts';
import { ConsentBar } from '../ui/ConsentBar.tsx';
import { Glyph } from '../ui/icons.tsx';
import { type LayoutProps, TopBar } from './chrome.tsx';
import { PathParts } from './Editor.tsx';
import { BranchChip } from './git/BranchChip.tsx';
import type { IdeId } from './ides.ts';
import { useJupyter, watchVariables } from './jupyter.ts';
import {
  Berth,
  Docking,
  LayoutsButton,
  type Panes,
  useBerths,
  useDocking,
  useLayoutProps,
} from './layout/index.ts';
import { PLACES } from './layout/model.ts';
import type { LookId } from './looks.ts';
import { MossMenu } from './MossMenu.tsx';
import { themeOf, useMoss } from './moss.ts';
import {
  CellEditor,
  CellOutputs,
  headingsOf,
  MarkdownCell,
  outputSummary,
} from './notebook/Cell.tsx';
import {
  addCell,
  copySelection,
  createNotebook,
  deleteSelection,
  focusCell,
  interruptKernel,
  mergeSelection,
  moveFocus,
  moveSelection,
  type NbDoc,
  openNotebook,
  paste,
  reloadNotebook,
  restartKernel,
  runAll,
  runCells,
  runFocus,
  saveNotebook,
  setMode,
  setType,
  stopKernel,
  toggleFold,
  undoDelete,
  useNotebooks,
} from './notebook/docs.ts';
import { commandKey, KEY_HELP } from './notebook/keys.ts';
import { type NbCell, nbLanguage } from './notebook/model.ts';
import { cellIo, threadsOf } from './notebook/threads.ts';
import { filesOf } from './Palette.tsx';
// Pulse: a request in front shows its request page in Zeal too.
import { HostsChip, useZealRequest, ZealRequestPage } from './pulse/index.ts';
import { useCode } from './store.ts';
import { themeDef } from './themes.ts';

/** The doc of the notebook in front of a repo. */
export function useFrontDoc(repoId: string): NbDoc | null {
  const key = useNotebooks((s) => s.active[repoId]);
  return useNotebooks((s) => (key ? (s.docs[key] ?? null) : null));
}

const seconds = (run: { startedAt: number | null; endedAt: number | null } | undefined) =>
  run?.startedAt && run.endedAt ? `${((run.endedAt - run.startedAt) / 1000).toFixed(2)} s` : null;

/** The colors of the threads of the values: from the cells palette of the theme. */
function threadColors(names: readonly string[], palette: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const [i, n] of names.entries()) out.set(n, palette[i % palette.length] ?? '#888');
  return out;
}

// ---------------------------------------------------------------------------
// The top bar and the empty notebook.

function KernelPebble({ doc }: { doc: NbDoc | null }) {
  const session = useJupyter((s) => (doc?.session ? s.sessions[doc.session] : undefined));
  const state =
    !session || session.state === 'dead' ? 'off' : session.state === 'idle' ? 'idle' : 'busy';
  return (
    <span className={`rumi-kernel-chip is-${state}`} data-testid="zeal-kernel">
      <span className="rumi-kernel-dot" aria-hidden />
      {session ? session.displayName : 'No kernel'}
      <small>
        {session ? (session.state === 'idle' ? 'idle' : session.state) : 'starts at the first run'}
      </small>
    </span>
  );
}

function ZealTop({
  ide,
  doc,
  repoId,
  repoName,
}: {
  ide: IdeId;
  doc: NbDoc | null;
  repoId: string;
  repoName: string;
}) {
  const access = useAccess((s) => (doc ? s.repos[doc.repoId] : undefined));
  const fake = useMemo(
    () =>
      doc
        ? {
            id: doc.key,
            repoId: doc.repoId,
            path: doc.path,
            loading: false,
            error: null,
            binary: false,
            truncated: false,
            sha: null,
            isNew: false,
            dirty: doc.dirty,
            saving: doc.saving,
            conflict: null,
            jump: null,
            group: 0 as const,
            ides: [],
          }
        : null,
    [doc],
  );
  return (
    <TopBar className="rumi-zeal-top">
      <MossMenu />
      <nav className="rumi-zeal-path" aria-label="The notebook in front">
        <button
          type="button"
          className="rumi-strata-find"
          onClick={() => useCode.setState({ palette: 'files' })}
          title="Open a notebook (⌘P)"
          data-testid="moss-command-center"
        >
          {repoName}
        </button>
        {fake ? <PathParts tab={fake} /> : null}
        {doc ? (
          <span className="rumi-zeal-saved">
            ·{' '}
            {doc.saving
              ? 'Saving…'
              : doc.conflict
                ? 'Changed on disk'
                : doc.dirty
                  ? 'Not saved'
                  : 'Saved'}
          </span>
        ) : null}
      </nav>
      <span className="flex-1" />
      {/* The branch opens the Git sheet. */}
      <BranchChip repoId={repoId} />
      {/* Pulse: the hosts that you allowed, next to the consent of the repo. */}
      <HostsChip />
      {doc && access && !access.write ? (
        <ConsentBar repoId={doc.repoId} scope="write" variant="chip" />
      ) : null}
      {doc ? (
        <>
          <button
            type="button"
            className="rumi-zeal-add"
            onClick={() => addCell(doc.key, 'below', 'code')}
            data-testid="zeal-add-code"
          >
            <Glyph name="plus" size={12} /> Code
          </button>
          <button
            type="button"
            className="rumi-zeal-add"
            onClick={() => addCell(doc.key, 'below', 'markdown')}
            data-testid="zeal-add-text"
          >
            <Glyph name="plus" size={12} /> Text
          </button>
          <button
            type="button"
            className="rumi-zeal-runall"
            onClick={() => runAll(doc.key)}
            title="Run all (⌃⇧↩)"
            data-testid="zeal-run-all"
          >
            <Glyph name="play" size={12} /> Run all{' '}
            <kbd className="rumi-moss-kbd is-on-fill">⌃⇧↩</kbd>
          </button>
        </>
      ) : null}
      <KernelPebble doc={doc} />
      {/* Zeal has no status bar: the layouts are at the end of the top bar. */}
      <LayoutsButton ide={ide} />
    </TopBar>
  );
}

export function NoNotebook({ repoId }: { repoId: string }) {
  const [paths, setPaths] = useState<string[] | null>(null);
  useEffect(() => {
    let live = true;
    filesOf(repoId).then(
      (p) => live && setPaths(p.filter((x) => x.toLowerCase().endsWith('.ipynb')).slice(0, 40)),
      () => live && setPaths([]),
    );
    return () => {
      live = false;
    };
  }, [repoId]);
  const write = useAccess((s) => s.repos[repoId]?.write === true);
  const specs = useJupyter((s) => s.specs[repoId]);
  return (
    <div className="rumi-zeal-empty" data-testid="zeal-empty">
      <span className="rumi-watermark-mark" aria-hidden />
      <p className="rumi-watermark-name">Zeal opens notebooks</p>
      <p className="rumi-watermark-note">
        Open a notebook of the repo, or make a new one. Each notebook has its own kernel.
      </p>
      {paths && paths.length > 0 ? (
        <ul className="rumi-zeal-files">
          {paths.map((p) => (
            <li key={p}>
              <button
                type="button"
                onClick={() => void openNotebook(repoId, p)}
                data-testid={`zeal-open-${p}`}
              >
                <Glyph name="notebook" size={14} /> {p}
              </button>
            </li>
          ))}
        </ul>
      ) : paths ? (
        <p className="rumi-moss-note">This repo has no notebook yet.</p>
      ) : null}
      <button
        type="button"
        className="rumi-moss-button is-primary"
        disabled={!write}
        title={
          write
            ? 'Make a new notebook at the root of the repo'
            : 'Allow changes for this repo first'
        }
        onClick={() =>
          void createNotebook(repoId, '', specs?.find((s) => s.language === 'python') ?? null)
        }
        data-testid="zeal-new"
      >
        <Glyph name="plus" size={13} /> New notebook
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The keys of command mode.

export function useCommandKeys(
  root: React.RefObject<HTMLDivElement | null>,
  doc: NbDoc | null,
  onHelp: () => void,
) {
  const pending = useRef<{ key: string | null; at: number }>({ key: null, at: 0 });
  useEffect(() => {
    const el = root.current;
    if (!el || !doc) return;
    const key = doc.key;
    const onKey = (e: KeyboardEvent) => {
      const d = useNotebooks.getState().docs[key];
      if (!d) return;
      // Keys inside an editor of a cell belong to the editor (it has its own run keys).
      const inEditor =
        (e.composedPath()[0] as HTMLElement | undefined)?.closest?.('.cm-editor') ?? null;
      const target = e.target as HTMLElement;
      if (inEditor || target.closest('.rumi-zc-editor')) return;
      if (target.closest('input, textarea, select, [role="menu"], .rumi-palette')) return;
      // Keys in a docked pane (the assistant, the grips of a berth) belong to that pane.
      if (target.closest('.moss-berth')) return;
      if (e.ctrlKey && e.shiftKey && e.key === 'Enter') {
        e.preventDefault();
        runAll(key);
        return;
      }
      const p = Date.now() - pending.current.at < 1000 ? pending.current.key : null;
      const r = commandKey(
        { key: e.key, shift: e.shiftKey, alt: e.altKey, meta: e.metaKey, ctrl: e.ctrlKey },
        'command',
        p,
      );
      pending.current = { key: r.pending, at: Date.now() };
      if (!r.command) {
        if (r.pending) e.preventDefault();
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      switch (r.command) {
        case 'run':
          void runFocus(key, 'stay');
          break;
        case 'runNext':
          void runFocus(key, 'next');
          break;
        case 'runInsert':
          void runFocus(key, 'insert');
          break;
        case 'insertAbove':
          addCell(key, 'above');
          setMode(key, 'command');
          break;
        case 'insertBelow':
          addCell(key, 'below');
          setMode(key, 'command');
          break;
        case 'delete':
          deleteSelection(key);
          break;
        case 'undoDelete':
          undoDelete(key);
          break;
        case 'toCode':
          setType(key, 'code');
          break;
        case 'toMarkdown':
          setType(key, 'markdown');
          break;
        case 'toRaw':
          setType(key, 'raw');
          break;
        case 'merge':
          mergeSelection(key);
          break;
        case 'mergeAbove':
          mergeSelection(key, true);
          break;
        case 'copy':
          copySelection(key);
          break;
        case 'cut':
          copySelection(key, true);
          break;
        case 'paste':
          paste(key);
          break;
        case 'pasteAbove':
          paste(key, true);
          break;
        case 'moveUp':
          moveSelection(key, -1);
          break;
        case 'moveDown':
          moveSelection(key, 1);
          break;
        case 'focusUp':
          moveFocus(key, -1);
          break;
        case 'focusDown':
          moveFocus(key, 1);
          break;
        case 'extendUp':
          moveFocus(key, -1, true);
          break;
        case 'extendDown':
          moveFocus(key, 1, true);
          break;
        case 'selectAll':
          useNotebooks.setState((s) => {
            const x = s.docs[key];
            if (!x?.nb) return s;
            return { docs: { ...s.docs, [key]: { ...x, selected: x.nb.cells.map((c) => c.id) } } };
          });
          break;
        case 'edit':
          setMode(key, 'edit');
          break;
        case 'toggleOutput':
          if (d.focus) toggleFold(key, d.focus);
          break;
        case 'toggleLineNumbers':
          useNotebooks.setState((s) => {
            const x = s.docs[key];
            return x ? { docs: { ...s.docs, [key]: { ...x, lineNumbers: !x.lineNumbers } } } : s;
          });
          break;
        case 'interrupt':
          void interruptKernel(key);
          break;
        case 'restart':
          void restartKernel(key);
          break;
        case 'save':
          void saveNotebook(key);
          break;
        case 'help':
          onHelp();
          break;
        default:
          break;
      }
    };
    el.addEventListener('keydown', onKey);
    return () => el.removeEventListener('keydown', onKey);
  }, [root, doc?.key, onHelp, doc]);
}

/** The focus of the page follows the cell in front in command mode, so its keys work. */
export function useCellFocus(root: React.RefObject<HTMLDivElement | null>, doc: NbDoc | null) {
  useEffect(() => {
    if (!doc?.focus || doc.mode !== 'command') return;
    const el = root.current?.querySelector<HTMLElement>(`[data-cell="${CSS.escape(doc.focus)}"]`);
    if (el && document.activeElement !== el) {
      el.focus({ preventScroll: true });
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [root, doc?.focus, doc?.mode]);
}

export function KeysSheet({ onClose }: { onClose: () => void }) {
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a click outside the sheet closes it
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes it too
    <div className="rumi-dialog-back" onClick={onClose}>
      <div
        className="rumi-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="The keys of Zeal"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onClose();
        }}
      >
        <p className="rumi-dialog-title">The keys of Zeal</p>
        <div className="rumi-dialog-page">
          <dl className="rumi-keys">
            {KEY_HELP.map((k) => (
              <div key={k.keys + k.text}>
                <dt>{k.text}</dt>
                <dd>
                  <kbd className="rumi-moss-kbd">{k.keys}</kbd>
                </dd>
              </div>
            ))}
          </dl>
        </div>
        <div className="rumi-dialog-foot">
          <button type="button" className="rumi-moss-button is-primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// One cell, in the frame of a look.

interface CellProps {
  doc: NbDoc;
  cell: NbCell;
  index: number;
  theme: string;
  language: string;
  readOnly: boolean;
  /** The frame of the look around the body. */
  frame: (p: {
    body: ReactNode;
    outputs: ReactNode;
    focused: boolean;
    selected: boolean;
  }) => ReactNode;
}

function CellBody({ doc, cell, theme, language, readOnly }: Omit<CellProps, 'frame' | 'index'>) {
  const focused = doc.focus === cell.id;
  if (cell.type === 'markdown') {
    return (
      <MarkdownCell
        docKey={doc.key}
        cell={cell}
        focused={focused}
        mode={doc.mode}
        theme={theme}
        repoId={doc.repoId}
        path={doc.path}
        readOnly={readOnly}
      />
    );
  }
  return (
    <CellEditor
      docKey={doc.key}
      cell={cell}
      focused={focused}
      mode={doc.mode}
      language={cell.type === 'raw' ? 'raw' : language}
      theme={theme}
      numbers={doc.lineNumbers}
      readOnly={readOnly}
    />
  );
}

export function CellShell(props: CellProps) {
  const { doc, cell, frame } = props;
  const focused = doc.focus === cell.id;
  const selected = doc.selected.includes(cell.id);
  const outputs =
    cell.type === 'code' && !doc.folded[cell.id] ? (
      <CellOutputs outputs={cell.outputs} repoId={doc.repoId} />
    ) : null;
  return (
    // biome-ignore lint/a11y/useSemanticElements: a cell of a notebook is a group of an editor and its outputs
    <div
      role="group"
      tabIndex={-1}
      className={`rumi-zc-cell is-${cell.type} ${focused ? 'is-focused' : ''} ${selected ? 'is-selected' : ''} ${focused && doc.mode === 'edit' ? 'is-editing' : ''}`}
      data-cell={cell.id}
      aria-label={`Cell ${props.index + 1}, ${cell.type === 'code' ? 'code' : cell.type === 'markdown' ? 'text' : 'raw'}`}
      onMouseDown={(e) => {
        if ((e.target as HTMLElement).closest('button, a')) return;
        if (e.shiftKey && doc.focus && doc.focus !== cell.id) {
          useNotebooks.setState((s) => {
            const x = s.docs[doc.key];
            return x
              ? {
                  docs: {
                    ...s.docs,
                    [doc.key]: {
                      ...x,
                      selected: [...new Set([...x.selected, x.focus as string, cell.id])],
                    },
                  },
                }
              : s;
          });
          return;
        }
        if (doc.focus !== cell.id) focusCell(doc.key, cell.id, doc.mode);
      }}
      data-testid="zeal-cell"
    >
      {frame({ body: <CellBody {...props} />, outputs, focused, selected })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Folio.

function Seal({ n, run }: { n: number | null; run: NbDoc['runs'][string] | undefined }) {
  const busy = run?.status === 'queued' || run?.status === 'running';
  return (
    <span
      className={`rumi-folio-seal ${busy ? 'is-busy' : ''} ${run?.status === 'error' ? 'is-error' : ''} ${n !== null ? 'is-stamped' : ''}`}
      role="img"
      aria-label={n !== null ? `Run ${n}` : 'Not run'}
    >
      {busy ? '' : (n ?? '')}
    </span>
  );
}

function CellTools({ doc, cell }: { doc: NbDoc; cell: NbCell }) {
  return (
    <div className="rumi-folio-tools" role="toolbar" aria-label="The cell">
      <button
        type="button"
        className="rumi-moss-icon"
        aria-label="Run the cell (⌘↩)"
        title="Run (⌘↩)"
        onClick={() => void runCells(doc.key, [cell.id])}
        data-testid="zeal-run-cell"
      >
        <Glyph name="play" size={13} />
      </button>
      <button
        type="button"
        className="rumi-moss-icon"
        aria-label="Move the cell up (⌥↑)"
        title="Up (⌥↑)"
        onClick={() => moveSelection(doc.key, -1)}
      >
        <Glyph name="chevron-up" size={14} />
      </button>
      <button
        type="button"
        className="rumi-moss-icon"
        aria-label="Move the cell down (⌥↓)"
        title="Down (⌥↓)"
        onClick={() => moveSelection(doc.key, 1)}
      >
        <Glyph name="chevron-down" size={14} />
      </button>
      <button
        type="button"
        className="rumi-moss-icon"
        aria-label="Delete the cell (D, D)"
        title="Delete (D, D)"
        onClick={() => deleteSelection(doc.key)}
      >
        <Glyph name="trash" size={13} />
      </button>
    </div>
  );
}

function NotebookVariables({ doc }: { doc: NbDoc }) {
  const session = doc.session;
  const rows = useJupyter((s) => (session ? s.variables[session] : undefined));
  useEffect(() => {
    if (!session) return;
    watchVariables(session, true);
    return () => watchVariables(session, false);
  }, [session]);
  if (!rows || rows.length === 0)
    return <p className="rumi-moss-note">The values of the kernel show here.</p>;
  return (
    <ul className="rumi-folio-vars" data-testid="zeal-variables">
      {rows.slice(0, 40).map((v) => (
        <li key={v.name}>
          <b>{v.name}</b>
          <span>
            {v.type} {v.size !== '1' ? v.size : ''}
          </span>
        </li>
      ))}
    </ul>
  );
}

function KernelCard({ doc }: { doc: NbDoc }) {
  const session = useJupyter((s) => (doc.session ? s.sessions[doc.session] : undefined));
  const live = session && session.state !== 'dead';
  return (
    <section className="rumi-folio-card" aria-label="The kernel">
      <p>
        <b>{session ? session.displayName : 'No kernel'}</b>
      </p>
      <p className="rumi-moss-note">
        {live ? (session.state === 'idle' ? 'Ready' : 'Busy') : 'It starts at the first run.'}
      </p>
      {live ? (
        <div className="flex gap-2">
          <button
            type="button"
            className="rumi-moss-button"
            onClick={() => void stopKernel(doc.key)}
          >
            <Glyph name="stop" size={11} /> Stop
          </button>
          <button
            type="button"
            className="rumi-moss-button"
            onClick={() => void restartKernel(doc.key)}
          >
            <Glyph name="refresh" size={12} /> Restart
          </button>
        </div>
      ) : null}
    </section>
  );
}

/**
 * The margin of Folio: the contents, the values and the kernel. It is the side pane of the look, so
 * it docks at a place (left first); at the foot its three parts stand in a row.
 */
function FolioMargin({ doc }: { doc: NbDoc }) {
  const heads = headingsOf(doc.nb?.cells ?? []);
  return (
    <aside className="rumi-folio-margin" aria-label="Contents, values and kernel">
      <section className="rumi-folio-toc">
        <p className="rumi-folio-kicker">Contents</p>
        <ul className="rumi-folio-contents">
          {heads.length === 0 ? (
            <li className="rumi-moss-note">The headings of the text cells show here.</li>
          ) : null}
          {heads.map((h) => (
            <li
              key={h.id + h.text}
              className={`is-h${h.level} ${doc.focus === h.id ? 'is-on' : ''}`}
            >
              <button type="button" onClick={() => focusCell(doc.key, h.id, 'command')}>
                {h.text}
              </button>
            </li>
          ))}
        </ul>
      </section>
      <section className="rumi-folio-card">
        <p className="rumi-folio-kicker">Variables</p>
        <NotebookVariables doc={doc} />
      </section>
      <KernelCard doc={doc} />
    </aside>
  );
}

function Folio({ doc, theme, readOnly }: { doc: NbDoc; theme: string; readOnly: boolean }) {
  const nb = doc.nb;
  if (!nb) return null;
  const language = nbLanguage(nb);
  return (
    <div className="rumi-folio">
      <div className="rumi-folio-page" data-moss-fill>
        {nb.cells.map((cell, i) => (
          <CellShell
            key={cell.id}
            doc={doc}
            cell={cell}
            index={i}
            theme={theme}
            language={language}
            readOnly={readOnly}
            frame={({ body, outputs, focused }) => (
              <>
                {cell.type === 'code' ? <Seal n={cell.count} run={doc.runs[cell.id]} /> : null}
                <div className="rumi-folio-sheet">
                  <div className={cell.type === 'code' ? 'rumi-folio-well' : 'rumi-folio-text'}>
                    {body}
                  </div>
                  {cell.type === 'code' && (cell.outputs.length > 0 || doc.runs[cell.id]) ? (
                    <div className="rumi-folio-fold">
                      <span>{seconds(doc.runs[cell.id]) ?? ''}</span>
                    </div>
                  ) : null}
                  {outputs}
                </div>
                {focused ? <CellTools doc={doc} cell={cell} /> : null}
              </>
            )}
          />
        ))}
        <div className="rumi-folio-add">
          <button
            type="button"
            className="rumi-zc-add"
            onClick={() => addCell(doc.key, 'end', 'code')}
          >
            <Glyph name="plus" size={12} /> Code
          </button>
          <button
            type="button"
            className="rumi-zc-add"
            onClick={() => addCell(doc.key, 'end', 'markdown')}
          >
            <Glyph name="plus" size={12} /> Text
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Loom.

function useThreads(doc: NbDoc) {
  const nb = doc.nb;
  return useMemo(() => {
    const code = (nb?.cells ?? []).filter((c) => c.type === 'code');
    return threadsOf(
      code.map((c) => {
        const run = doc.runs[c.id];
        return {
          id: c.id,
          code: c.source,
          ranAt: run?.endedAt ?? null,
          edited: run ? run.source !== c.source : false,
        };
      }),
    );
  }, [nb, doc.runs]);
}

/** The threads of a notebook, with a color for each value (the lane and the legend share them). */
function useLoomThreads(doc: NbDoc, theme: string) {
  const threads = useThreads(doc);
  const palette = themeDef(theme).cells;
  const names = useMemo(
    () =>
      [...threads.values.keys()].filter(
        (n) => (threads.values.get(n)?.readers.length ?? 0) > 0 || true,
      ),
    [threads],
  );
  const colors = useMemo(() => threadColors(names, palette), [names, palette]);
  return { threads, lanes: names.slice(0, 12), colors };
}

/** The legend of the threads: the side pane of Loom, at a place (left first). */
function LoomSide({ doc, theme }: { doc: NbDoc; theme: string }) {
  const { lanes, colors } = useLoomThreads(doc, theme);
  return (
    <aside className="rumi-loom-side" aria-label="Threads">
      <p className="rumi-folio-kicker">Threads: values</p>
      <ul className="rumi-loom-legend">
        {lanes.map((n) => (
          <li key={n}>
            <i style={{ background: colors.get(n) }} /> {n}
          </li>
        ))}
        {lanes.length === 0 ? (
          <li className="rumi-moss-note">The values of the code cells show here.</li>
        ) : null}
      </ul>
    </aside>
  );
}

function Loom({ doc, theme, readOnly }: { doc: NbDoc; theme: string; readOnly: boolean }) {
  const nb = doc.nb;
  const { threads, lanes, colors } = useLoomThreads(doc, theme);
  const page = useRef<HTMLDivElement | null>(null);
  const [marks, setMarks] = useState<Record<string, number>>({});

  // The places of the cells, for the threads of the lane (measured after each layout change).
  // biome-ignore lint/correctness/useExhaustiveDependencies: a change of the cells measures them again
  useEffect(() => {
    const el = page.current;
    if (!el) return;
    const measure = () => {
      const out: Record<string, number> = {};
      const top = el.getBoundingClientRect().top - el.scrollTop;
      for (const c of el.querySelectorAll<HTMLElement>('[data-cell]')) {
        out[c.dataset.cell as string] = c.getBoundingClientRect().top - top + 18;
      }
      setMarks(out);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    for (const c of el.querySelectorAll('[data-cell]')) ro.observe(c);
    return () => ro.disconnect();
  }, [nb?.cells.length, nb]);

  if (!nb) return null;
  const language = nbLanguage(nb);
  const stale = [...threads.stale.entries()];
  const edited = nb.cells.find((c) => {
    const r = doc.runs[c.id];
    return r && r.source !== c.source && c.type === 'code';
  });
  const staleCells = stale.map(([id]) => id);
  const indexOf = (id: string) => nb.cells.findIndex((c) => c.id === id) + 1;
  const laneX = (i: number) => 22 + i * 18;
  const height = Math.max(...Object.values(marks), 0) + 120;
  return (
    <div className="rumi-loom">
      <div ref={page} className="rumi-loom-page" data-moss-fill>
        <svg
          className="rumi-loom-lane"
          width={laneX(lanes.length) + 10}
          height={height}
          aria-hidden
        >
          {lanes.map((n, i) => {
            const v = threads.values.get(n);
            if (!v) return null;
            const ys = [...v.writers, ...v.readers]
              .map((id) => marks[id])
              .filter((y): y is number => y !== undefined);
            if (ys.length === 0) return null;
            const top = Math.min(...ys);
            const bottom = Math.max(...ys);
            const slack = v.readers.some((r) => staleCells.includes(r));
            return (
              <g key={n}>
                <line
                  x1={laneX(i)}
                  x2={laneX(i)}
                  y1={top}
                  y2={bottom}
                  stroke={colors.get(n)}
                  strokeWidth={2}
                  strokeDasharray={slack ? '4 4' : undefined}
                  opacity={slack ? 0.7 : 0.9}
                />
                {v.writers.map((id) =>
                  marks[id] !== undefined ? (
                    <circle
                      key={`w${id}`}
                      cx={laneX(i)}
                      cy={marks[id]}
                      r={5}
                      fill={colors.get(n)}
                    />
                  ) : null,
                )}
                {v.readers.map((id) =>
                  marks[id] !== undefined ? (
                    <circle
                      key={`r${id}`}
                      cx={laneX(i)}
                      cy={marks[id]}
                      r={5}
                      fill="var(--moss-surface)"
                      stroke={colors.get(n)}
                      strokeWidth={2}
                    />
                  ) : null,
                )}
              </g>
            );
          })}
        </svg>
        <div className="rumi-loom-cells">
          {edited && staleCells.length > 0 ? (
            <div className="rumi-loom-note" role="status" data-testid="zeal-stale">
              <Glyph name="problems" size={14} />
              <span>
                You changed cell {indexOf(edited.id)}. {staleCells.length === 1 ? 'Cell' : 'Cells'}{' '}
                {staleCells.map(indexOf).join(' and ')} {staleCells.length === 1 ? 'uses' : 'use'}{' '}
                its old values of <b>{[...new Set(stale.flatMap(([, v]) => v))].join(' and ')}</b>.
              </span>
              <button
                type="button"
                className="rumi-moss-button is-primary"
                onClick={() => void runCells(doc.key, [edited.id, ...staleCells])}
                data-testid="zeal-run-stale"
              >
                Run them
              </button>
            </div>
          ) : null}
          {nb.cells.map((cell, i) => {
            const io =
              threads.io.get(cell.id) ?? (cell.type === 'code' ? cellIo(cell.source) : null);
            const run = doc.runs[cell.id];
            const old = threads.stale.get(cell.id);
            const changed = run && run.source !== cell.source;
            return (
              <CellShell
                key={cell.id}
                doc={doc}
                cell={cell}
                index={i}
                theme={theme}
                language={language}
                readOnly={readOnly}
                frame={({ body, outputs }) =>
                  cell.type === 'code' ? (
                    <div
                      className={`rumi-loom-card ${old ? 'is-old' : ''} ${changed ? 'is-edited' : ''}`}
                    >
                      <div className="rumi-loom-head">
                        <span className="rumi-loom-n">[{cell.count ?? ' '}]</span>
                        {io?.writes.length ? <span className="rumi-loom-k">writes</span> : null}
                        {io?.writes.slice(0, 5).map((w) => (
                          <span key={w} className="rumi-loom-chip">
                            <i style={{ background: colors.get(w) }} /> {w}
                          </span>
                        ))}
                        {io?.reads.length ? <span className="rumi-loom-k">reads</span> : null}
                        {io?.reads.slice(0, 5).map((r) => (
                          <span key={r} className="rumi-loom-chip is-read">
                            <i style={{ borderColor: colors.get(r) }} /> {r}
                          </span>
                        ))}
                        {changed ? <span className="rumi-loom-flag is-edited">edited</span> : null}
                        {old ? <span className="rumi-loom-flag is-old">old values</span> : null}
                        <span className="rumi-loom-time">{seconds(run) ?? ''}</span>
                      </div>
                      <div className="rumi-loom-body">{body}</div>
                      {outputs ? <div className="rumi-loom-out">{outputs}</div> : null}
                    </div>
                  ) : (
                    <div className="rumi-loom-text">{body}</div>
                  )
                }
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Lens.

function Lens({ doc, theme, readOnly }: { doc: NbDoc; theme: string; readOnly: boolean }) {
  const nb = doc.nb;
  const threads = useThreads(doc);
  if (!nb) return null;
  const language = nbLanguage(nb);
  return (
    <div className="rumi-lens">
      <div className="rumi-lens-page" data-moss-fill>
        {nb.cells.map((cell, i) => {
          const isLens = doc.focus === cell.id || doc.lens2 === cell.id;
          const run = doc.runs[cell.id];
          if (!isLens && cell.type === 'markdown') {
            return (
              <CellShell
                key={cell.id}
                doc={doc}
                cell={cell}
                index={i}
                theme={theme}
                language={language}
                readOnly={readOnly}
                frame={({ body }) => <div className="rumi-lens-text">{body}</div>}
              />
            );
          }
          if (!isLens) {
            const lines = cell.source.split('\n');
            const sum = outputSummary(cell.outputs);
            return (
              <button
                key={cell.id}
                type="button"
                className="rumi-lens-bead"
                data-cell={cell.id}
                onClick={(e) => {
                  if (e.altKey)
                    useNotebooks.setState((s) => {
                      const x = s.docs[doc.key];
                      return x
                        ? {
                            docs: {
                              ...s.docs,
                              [doc.key]: { ...x, lens2: x.lens2 === cell.id ? null : cell.id },
                            },
                          }
                        : s;
                    });
                  else focusCell(doc.key, cell.id, 'command');
                }}
                aria-label={`Cell ${i + 1}: ${lines[0] ?? ''}. Put the lens on it.`}
                data-testid="zeal-bead"
              >
                <span className={`rumi-lens-n ${run?.status === 'error' ? 'is-error' : ''}`}>
                  {cell.count ?? i + 1}
                </span>
                <code className="rumi-lens-line">
                  {lines[0] || ' '}
                  {lines.length > 1 ? (
                    <span className="rumi-lens-more"> …{lines.length - 1} more</span>
                  ) : null}
                </code>
                {sum ? (
                  <span className="rumi-lens-sum">
                    <Glyph name={sum.glyph} size={12} /> {sum.text}
                  </span>
                ) : null}
              </button>
            );
          }
          const io = threads.io.get(cell.id);
          return (
            <CellShell
              key={cell.id}
              doc={doc}
              cell={cell}
              index={i}
              theme={theme}
              language={language}
              readOnly={readOnly}
              frame={({ body, outputs }) => (
                <div className="rumi-lens-glass">
                  <div className="rumi-lens-head">
                    <span className="rumi-lens-n is-on">{cell.count ?? i + 1}</span>
                    <b>Cell {i + 1}</b>
                    <span className="rumi-moss-note">
                      {seconds(run) ? `· ${seconds(run)}` : ''}
                    </span>
                    <span className="flex-1" />
                    {io?.writes.length ? (
                      <span className="rumi-lens-writes">
                        writes <b>{io.writes.slice(0, 4).join(', ')}</b>
                      </span>
                    ) : null}
                  </div>
                  <div className="rumi-lens-body">{body}</div>
                  {outputs ? <div className="rumi-lens-out">{outputs}</div> : null}
                  {cell.type === 'code' ? (
                    <div className="rumi-lens-actions">
                      <button
                        type="button"
                        className="rumi-moss-button is-primary"
                        onClick={() => void runFocus(doc.key, 'next')}
                      >
                        <Glyph name="play" size={12} /> Run and next{' '}
                        <kbd className="rumi-moss-kbd is-on-fill">⇧↩</kbd>
                      </button>
                      <button
                        type="button"
                        className="rumi-moss-button"
                        onClick={() => void runCells(doc.key, [cell.id])}
                      >
                        <Glyph name="run-cell" size={13} /> Run{' '}
                        <kbd className="rumi-moss-kbd">⌘↩</kbd>
                      </button>
                      <button
                        type="button"
                        className="rumi-moss-button"
                        onClick={() => runAll(doc.key, cell.id)}
                      >
                        <Glyph name="run-next" size={13} /> Run all below
                      </button>
                      <span className="flex-1" />
                      <button
                        type="button"
                        className="rumi-moss-button"
                        onClick={() => addCell(doc.key, 'below')}
                      >
                        <Glyph name="plus" size={12} /> Cell below{' '}
                        <kbd className="rumi-moss-kbd">B</kbd>
                      </button>
                    </div>
                  ) : null}
                </div>
              )}
            />
          );
        })}
        <div className="rumi-lens-add">
          <button
            type="button"
            className="rumi-zc-add"
            onClick={() => addCell(doc.key, 'end', 'code')}
          >
            <Glyph name="plus" size={12} /> Code <kbd className="rumi-moss-kbd">B</kbd>
          </button>
          <span aria-hidden>·</span>
          <button
            type="button"
            className="rumi-zc-add"
            onClick={() => addCell(doc.key, 'end', 'markdown')}
          >
            <Glyph name="plus" size={12} /> Text <kbd className="rumi-moss-kbd">M</kbd>
          </button>
        </div>
      </div>
      <nav className="rumi-lens-strip" aria-label="The whole notebook">
        {nb.cells.map((c, i) => (
          <button
            key={c.id}
            type="button"
            className={`rumi-lens-dot ${c.type} ${doc.focus === c.id ? 'is-on' : ''} ${doc.runs[c.id]?.status === 'error' ? 'is-error' : ''}`}
            style={{ flexGrow: Math.min(6, Math.max(1, c.source.split('\n').length)) }}
            aria-label={`Cell ${i + 1}`}
            onClick={() => focusCell(doc.key, c.id, 'command')}
          />
        ))}
      </nav>
      <p className="rumi-lens-keys">
        <kbd className="rumi-moss-kbd">↑</kbd> <kbd className="rumi-moss-kbd">↓</kbd> move the lens
        · <kbd className="rumi-moss-kbd">⎋</kbd> command mode ·{' '}
        <kbd className="rumi-moss-kbd">⌥</kbd> click a bead: two lenses
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The layout.

/**
 * The body of Zeal: the page between the places. The left and the right are beside it, the foot is
 * under it. The first size of a place is the first size of the pane in front of it. `data-side`
 * tells where the side pane shows now (or "none"), so the page turns its lane and its room to it.
 */
function ZealBody({ children }: { children: ReactNode }) {
  const has = useBerths();
  const front = useDocking()?.front;
  const lead = useDocking()?.lead;
  const side = PLACES.find((p) => has[p] && front?.[p] === 'side') ?? 'none';
  const style = {
    '--moss-first-left': `var(--zeal-first-${lead?.left ?? 'side'})`,
    '--moss-first-right': `var(--zeal-first-${lead?.right ?? 'ai'})`,
    '--moss-first-bottom': `var(--zeal-first-${lead?.bottom ?? 'side'}-h)`,
  } as CSSProperties;
  return (
    <div className="rumi-zeal-body" data-side={side} style={style}>
      <Berth place="left" className="rumi-zeal-berth" edgeClassName="is-straddle" />
      <div className="rumi-zeal-center">
        <div className="rumi-zeal-main">{children}</div>
        <Berth place="bottom" className="rumi-zeal-berth" edgeClassName="is-straddle" />
      </div>
      <Berth place="right" className="rumi-zeal-berth" edgeClassName="is-straddle" />
    </div>
  );
}

export function ZealLayout({ def, repoId, access, look }: LayoutProps & { look: LookId }) {
  const layout = useLayoutProps(def.id);
  const root = useRef<HTMLDivElement | null>(null);
  const doc = useFrontDoc(repoId);
  const theme = useMoss((s) => themeOf(def.id, s));
  const repoName = useWorld((s) => s.islands.find((i) => i.repoId === repoId)?.name ?? 'repo');
  const front = useCode(
    (s) => s.tabs.find((t) => t.id === s.active && t.repoId === repoId)?.path ?? null,
  );
  const [help, setHelp] = useState(false);
  const readOnly = access?.write !== true;
  useCommandKeys(root, doc, () => setHelp(true));
  useCellFocus(root, doc);

  // A notebook that came to the front (Go to File, or from another IDE) opens here.
  useEffect(() => {
    if (front?.toLowerCase().endsWith('.ipynb')) void openNotebook(repoId, front);
  }, [front, repoId]);

  // The kernel of the notebook needs the consent for terminals; the save needs the consent for changes.
  const shell = access?.shell === true;

  const request = useZealRequest(repoId);
  // The margin of Folio and the threads of Loom are the side pane: they show with an open
  // notebook, and they never close. Lens has no pane of its own; its places take the assistant.
  const ready = !request && doc && !doc.loading && !doc.error && doc.nb ? doc : null;
  const panes: Panes = {};
  if (look === 'folio')
    panes.side = {
      name: 'Margin',
      open: ready !== null,
      node: ready ? <FolioMargin doc={ready} /> : null,
    };
  else if (look === 'loom')
    panes.side = {
      name: 'Threads',
      open: ready !== null,
      node: ready ? <LoomSide doc={ready} theme={theme} /> : null,
    };

  let body: ReactNode;
  if (request) body = <ZealRequestPage tab={request} />;
  else if (!doc) body = <NoNotebook repoId={repoId} />;
  else if (doc.loading) body = <p className="rumi-group-note">Opening {doc.path}…</p>;
  else if (doc.error || !doc.nb)
    body = <p className="rumi-group-note is-error">{doc.error ?? 'This notebook did not open.'}</p>;
  else if (look === 'loom') body = <Loom doc={doc} theme={theme} readOnly={readOnly} />;
  else if (look === 'lens') body = <Lens doc={doc} theme={theme} readOnly={readOnly} />;
  else body = <Folio doc={doc} theme={theme} readOnly={readOnly} />;

  return (
    <Docking ide={def.id} panes={panes}>
      <div
        ref={root}
        className={`rumi-look rumi-zeal is-${look}`}
        data-testid={`moss-${def.id}`}
        data-look={look}
        {...layout}
      >
        <ZealTop ide={def.id} doc={doc} repoId={repoId} repoName={repoName} />
        {doc?.conflict ? (
          <div className="rumi-code-conflict" role="alert">
            <p className="flex-1 text-[12px]">
              This notebook changed on disk after you opened it. Reload it (your changes go away),
              or keep yours and save it over the file.
            </p>
            <button
              type="button"
              className="rumi-mini-button"
              onClick={() => void reloadNotebook(doc.key)}
            >
              Reload
            </button>
            <button
              type="button"
              className="rumi-mini-button"
              onClick={() => void saveNotebook(doc.key, true)}
            >
              Keep mine
            </button>
          </div>
        ) : null}
        {doc && !shell && access ? (
          <div className="rumi-zeal-consent">
            <ConsentBar
              repoId={repoId}
              scope="shell"
              variant="chip"
              note="Each notebook runs a kernel of this computer: your code runs as you, in the folder of the repo."
            />
          </div>
        ) : null}
        <ZealBody>{body}</ZealBody>
        {help ? <KeysSheet onClose={() => setHelp(false)} /> : null}
      </div>
    </Docking>
  );
}
