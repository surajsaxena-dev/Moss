/**
 * The open notebooks of Zeal: their cells, the cell in front, the mode (a
 * cell in edit mode, or the notebook in command mode), the runs, and the
 * save to disk.
 *
 * - A notebook opens from its file (fs.read) and saves to it (fs.write) with
 *   the SHA-256 of the file as it opened. A file that changed on disk after
 *   that stops the save, and Zeal asks you.
 * - Each notebook has its own kernel (a Jupyter session of the repo). It is
 *   never the console of Atman. A kernel needs the consent "shell".
 * - The outputs of a notebook file are untrusted: they show through the
 *   views of the console, which never run a script.
 * - The unsaved changes of a notebook go to its draft in the kernel
 *   (../drafts.ts). After a lock, restoreNotebookDraft opens it again.
 */
import { type KernelCallError, kernel, Turns } from '@engine';
import { create } from 'zustand';
import { useAccess } from '../../kernel/access.ts';
import { toast } from '../../ui/toast.ts';
import { forgetDraft, markKept, scheduleDraft } from '../drafts.ts';
import {
  execute,
  interrupt,
  isNotebookSession,
  type KernelSpec,
  loadSpecs,
  type Output,
  onJupyterOutput,
  restart,
  type Session,
  startSession,
  stopSession,
  useJupyter,
} from '../jupyter.ts';
import {
  applyOutput,
  changeType as changeCellType,
  clearOutputs,
  copyCells,
  deleteCells,
  insertCell,
  kernelName,
  mergeCells,
  moveCells,
  type NbCell,
  type NbCellType,
  type Notebook,
  nbLanguage,
  newNotebook,
  parseNotebook,
  pasteCells,
  type RemovedCell,
  restoreCells,
  serializeNotebook,
  setSource as setCellSource,
  splitCell,
  updateDisplay,
} from './model.ts';

/** The most bytes of a notebook file that Zeal opens (the limit of a read of the kernel). */
const MAX_BYTES = 8 * 1024 * 1024;

export type NbMode = 'command' | 'edit';

export interface CellRun {
  msgId: string;
  status: 'queued' | 'running' | 'ok' | 'error' | 'aborted';
  startedAt: number | null;
  endedAt: number | null;
  /** The source of the cell when it ran: a change after it marks the cell as edited. */
  source: string;
}

export interface NbDoc {
  key: string;
  repoId: string;
  path: string;
  nb: Notebook | null;
  loading: boolean;
  error: string | null;
  sha: string | null;
  dirty: boolean;
  saving: boolean;
  /** The file changed on disk after it opened. */
  conflict: boolean;
  focus: string | null;
  mode: NbMode;
  /** More cells in the selection (Shift-Up and Shift-Down), besides the cell in front. */
  selected: string[];
  /** The second lens of the Lens look (Option-click on a bead). */
  lens2: string | null;
  session: string | null;
  runs: Record<string, CellRun>;
  /** The deletes that Z can take back, the newest last. */
  undo: RemovedCell[][];
  /** Cells with their outputs folded away. */
  folded: Record<string, boolean>;
  lineNumbers: boolean;
}

interface NbStore {
  docs: Record<string, NbDoc>;
  /** The notebook in front, for each repo. */
  active: Record<string, string>;
  /** Copied cells (C or X), for V. */
  clipboard: NbCell[];
}

export const useNotebooks = create<NbStore>(() => ({ docs: {}, active: {}, clipboard: [] }));

export const nbKey = (repoId: string, path: string) => `${repoId}:${path}`;

/** The msgId of each run of a notebook, to find its cell. */
const runOwner = new Map<string, { key: string; cellId: string }>();
const clearNext = new Map<string, boolean>();

function patch(key: string, fn: (d: NbDoc) => Partial<NbDoc>): void {
  useNotebooks.setState((s) => {
    const d = s.docs[key];
    if (!d) return s;
    return { docs: { ...s.docs, [key]: { ...d, ...fn(d) } } };
  });
}

/** Change the notebook of a doc. "edit": a change of the cells that the file must keep. */
function change(key: string, fn: (nb: Notebook) => Notebook, edit = true): void {
  patch(key, (d) => {
    if (!d.nb) return {};
    const nb = fn(d.nb);
    return nb === d.nb ? {} : { nb, dirty: d.dirty || edit };
  });
}

export function docOf(key: string | null | undefined): NbDoc | null {
  return key ? (useNotebooks.getState().docs[key] ?? null) : null;
}

// ---------------------------------------------------------------------------
// Open, save, new.

export async function openNotebook(repoId: string, path: string): Promise<void> {
  const key = nbKey(repoId, path);
  useNotebooks.setState((s) => ({ active: { ...s.active, [repoId]: key } }));
  if (useNotebooks.getState().docs[key]) return;
  const doc: NbDoc = {
    key,
    repoId,
    path,
    nb: null,
    loading: true,
    error: null,
    sha: null,
    dirty: false,
    saving: false,
    conflict: false,
    focus: null,
    mode: 'command',
    selected: [],
    lens2: null,
    session: null,
    runs: {},
    undo: [],
    folded: {},
    lineNumbers: false,
  };
  useNotebooks.setState((s) => ({ docs: { ...s.docs, [key]: doc } }));
  try {
    const r = await kernel.call<{
      content: string;
      encoding: string;
      truncated: boolean;
      sha: string | null;
    }>('fs.read', { repoId, path, maxBytes: MAX_BYTES }, 60_000);
    if (r.encoding !== 'utf8' || r.truncated)
      throw new Error('This notebook is too large or is not text.');
    const nb = parseNotebook(r.content);
    patch(key, () => ({ nb, sha: r.sha, loading: false, focus: nb.cells[0]?.id ?? null }));
    // A kernel of this notebook from before a reload of the page comes back.
    const saved = savedSession(key);
    if (saved && useJupyter.getState().sessions[saved]?.state !== 'dead')
      patch(key, () => ({ session: saved }));
  } catch (e) {
    patch(key, () => ({ loading: false, error: (e as Error).message }));
  }
}

/** Make a new notebook file next to a path (or at the root) and open it. */
export async function createNotebook(
  repoId: string,
  dir: string,
  spec: KernelSpec | null,
): Promise<void> {
  const base = dir ? `${dir.replace(/\/$/, '')}/` : '';
  const files = await kernel.call<{ paths: string[] }>('fs.files', { repoId }, 40_000).then(
    (r) => new Set(r.paths),
    () => new Set<string>(),
  );
  let name = `${base}Untitled.ipynb`;
  for (let i = 1; files.has(name); i++) name = `${base}Untitled ${i}.ipynb`;
  const nb = newNotebook({
    name: spec?.id ?? 'python3',
    displayName: spec?.displayName ?? 'Python 3',
    language: spec?.language ?? 'python',
  });
  try {
    await kernel.call('fs.write', {
      repoId,
      path: name,
      content: serializeNotebook(nb),
      create: true,
    });
    await openNotebook(repoId, name);
  } catch (e) {
    toast((e as Error).message, { tone: 'error' });
  }
}

export async function saveNotebook(key: string, overwrite = false): Promise<boolean> {
  const d = docOf(key);
  if (!d?.nb || d.saving) return false;
  if (useAccess.getState().repos[d.repoId]?.write !== true) {
    toast('Allow changes for this repo first.', { tone: 'error' });
    return false;
  }
  const nb = d.nb;
  patch(key, () => ({ saving: true }));
  try {
    const r = await kernel.call<{ sha: string }>('fs.write', {
      repoId: d.repoId,
      path: d.path,
      content: serializeNotebook(nb),
      ...(overwrite ? {} : { baseSha: d.sha }),
    });
    patch(key, (now) => ({ sha: r.sha, dirty: now.nb !== nb, conflict: false }));
    return true;
  } catch (error) {
    const e = error as KernelCallError;
    if (e.code === 'E_CONFLICT') patch(key, () => ({ conflict: true }));
    else toast(e.message, { tone: 'error' });
    return false;
  } finally {
    patch(key, () => ({ saving: false }));
  }
}

/** Read the file again: the changes of the page go away. */
export async function reloadNotebook(key: string): Promise<void> {
  const d = docOf(key);
  if (!d) return;
  useNotebooks.setState((s) => {
    const docs = { ...s.docs };
    delete docs[key];
    return { docs };
  });
  await openNotebook(d.repoId, d.path);
}

/**
 * Open a notebook again with its draft (../restore.ts): the cells of the
 * draft are unsaved changes. When the file changed on disk after the changes
 * started, the notebook shows the conflict, and a save does not write over
 * the disk. It returns false when the notebook needs no draft or cannot take it.
 */
export async function restoreNotebookDraft(
  repoId: string,
  path: string,
  text: string,
  baseSha: string | null,
): Promise<boolean> {
  const key = nbKey(repoId, path);
  if (useNotebooks.getState().docs[key]) return false;
  let nb: Notebook;
  try {
    nb = parseNotebook(text);
  } catch {
    forgetDraft(repoId, path);
    return false;
  }
  await openNotebook(repoId, path);
  const d = docOf(key);
  if (!d?.nb || d.error) return false;
  if (serializeNotebook(d.nb) === text) {
    forgetDraft(repoId, path);
    return false;
  }
  const changed = baseSha !== d.sha;
  patch(key, () => ({
    nb,
    dirty: true,
    focus: nb.cells[0]?.id ?? null,
    ...(changed ? { conflict: true, sha: baseSha } : {}),
  }));
  markKept(repoId, path);
  return true;
}

export function closeNotebook(key: string): void {
  useNotebooks.setState((s) => {
    const docs = { ...s.docs };
    const d = docs[key];
    delete docs[key];
    const active = { ...s.active };
    if (d && active[d.repoId] === key) {
      const next = Object.values(docs).find((x) => x.repoId === d.repoId);
      if (next) active[d.repoId] = next.key;
      else delete active[d.repoId];
    }
    return { docs, active };
  });
}

// ---------------------------------------------------------------------------
// Focus, mode and selection.

export function focusCell(key: string, id: string | null, mode?: NbMode): void {
  patch(key, () => ({ focus: id, selected: [], ...(mode ? { mode } : {}) }));
}

export function setMode(key: string, mode: NbMode): void {
  patch(key, () => ({ mode }));
}

/** Move the focus up or down. "extend" grows the selection. */
export function moveFocus(key: string, step: number, extend = false): void {
  patch(key, (d) => {
    const cells = d.nb?.cells ?? [];
    const i = cells.findIndex((c) => c.id === d.focus);
    const next = cells[Math.max(0, Math.min(cells.length - 1, (i < 0 ? 0 : i) + step))];
    if (!next) return {};
    if (!extend) return { focus: next.id, selected: [] };
    const sel = new Set([...d.selected, ...(d.focus ? [d.focus] : [])]);
    sel.add(next.id);
    return { focus: next.id, selected: [...sel] };
  });
}

/** The cells of the selection, in the order of the notebook. */
export function selectionOf(d: NbDoc): string[] {
  const set = new Set([...d.selected, ...(d.focus ? [d.focus] : [])]);
  return (d.nb?.cells ?? []).filter((c) => set.has(c.id)).map((c) => c.id);
}

// ---------------------------------------------------------------------------
// The cells.

export function setSource(key: string, id: string, source: string): void {
  change(key, (nb) => setCellSource(nb, id, source));
}

export function addCell(
  key: string,
  where: 'above' | 'below' | 'end',
  type: NbCellType = 'code',
): string | null {
  let made: string | null = null;
  patch(key, (d) => {
    if (!d.nb) return {};
    const i = d.nb.cells.findIndex((c) => c.id === d.focus);
    const index = where === 'end' || i < 0 ? d.nb.cells.length : where === 'above' ? i : i + 1;
    const r = insertCell(d.nb, index, type);
    made = r.id;
    return { nb: r.nb, dirty: true, focus: r.id, selected: [], mode: 'edit' };
  });
  return made;
}

export function deleteSelection(key: string): void {
  patch(key, (d) => {
    if (!d.nb) return {};
    const ids = selectionOf(d);
    if (ids.length === 0) return {};
    const i = d.nb.cells.findIndex((c) => c.id === ids[0]);
    const r = deleteCells(d.nb, ids);
    let nb = r.nb;
    // A notebook keeps one cell at least.
    if (nb.cells.length === 0) nb = insertCell(nb, 0, 'code').nb;
    const focus = nb.cells[Math.min(Math.max(0, i), nb.cells.length - 1)]?.id ?? null;
    return { nb, dirty: true, undo: [...d.undo, r.removed].slice(-30), focus, selected: [] };
  });
}

export function undoDelete(key: string): void {
  patch(key, (d) => {
    const last = d.undo.at(-1);
    if (!d.nb || !last) return {};
    return {
      nb: restoreCells(d.nb, last),
      undo: d.undo.slice(0, -1),
      dirty: true,
      focus: last[0]?.cell.id ?? d.focus,
    };
  });
}

export function moveSelection(key: string, delta: number): void {
  patch(key, (d) => (d.nb ? { nb: moveCells(d.nb, selectionOf(d), delta), dirty: true } : {}));
}

export function mergeSelection(key: string, above = false): void {
  patch(key, (d) => {
    if (!d.nb) return {};
    let ids = selectionOf(d);
    if (ids.length < 2) {
      const i = d.nb.cells.findIndex((c) => c.id === d.focus);
      const other = d.nb.cells[above ? i - 1 : i + 1];
      if (!other || i < 0) return {};
      ids = above ? [other.id, d.focus as string] : [d.focus as string, other.id];
    }
    const nb = mergeCells(d.nb, ids);
    return { nb, dirty: true, focus: ids[0] ?? null, selected: [] };
  });
}

export function splitAt(key: string, id: string, offset: number): void {
  change(key, (nb) => splitCell(nb, id, offset));
}

export function setType(key: string, type: NbCellType): void {
  patch(key, (d) => {
    if (!d.nb) return {};
    let nb = d.nb;
    for (const id of selectionOf(d)) nb = changeCellType(nb, id, type);
    return nb === d.nb ? {} : { nb, dirty: true };
  });
}

export function copySelection(key: string, cut = false): void {
  const d = docOf(key);
  if (!d?.nb) return;
  useNotebooks.setState({ clipboard: copyCells(d.nb, selectionOf(d)) });
  if (cut) deleteSelection(key);
}

export function paste(key: string, above = false): void {
  const clip = useNotebooks.getState().clipboard;
  patch(key, (d) => {
    if (!d.nb || clip.length === 0) return {};
    const i = d.nb.cells.findIndex((c) => c.id === d.focus);
    const nb = pasteCells(d.nb, above ? Math.max(0, i) : i + 1, clip);
    return { nb, dirty: true };
  });
}

export function toggleFold(key: string, id: string): void {
  patch(key, (d) => ({ folded: { ...d.folded, [id]: !d.folded[id] } }));
}

export function clearAll(key: string): void {
  change(key, (nb) => clearOutputs(nb));
}

// ---------------------------------------------------------------------------
// The kernel of a notebook, and the runs.

const SESSION_KEY = 'rumi.zeal.session.';

function savedSession(key: string): string | null {
  try {
    const id = localStorage.getItem(SESSION_KEY + key);
    return id && isNotebookSession(id) ? id : null;
  } catch {
    return null;
  }
}

/** The kernel of a notebook now, or null. */
export function sessionOf(d: NbDoc | null): Session | null {
  if (!d?.session) return null;
  const s = useJupyter.getState().sessions[d.session];
  return s && s.state !== 'dead' ? s : null;
}

const starting = new Map<string, Promise<Session | null>>();

/** The kernel of a notebook: the one that runs, or a new one for its language. */
export function ensureKernel(key: string): Promise<Session | null> {
  const going = starting.get(key);
  if (going) return going;
  const p = startKernel(key).finally(() => starting.delete(key));
  starting.set(key, p);
  return p;
}

async function startKernel(key: string): Promise<Session | null> {
  const d = docOf(key);
  if (!d?.nb) return null;
  const now = sessionOf(d);
  if (now) return now;
  if (useAccess.getState().repos[d.repoId]?.shell !== true) {
    toast('A kernel runs your code: allow terminals for this repo first.', { tone: 'error' });
    return null;
  }
  if (!useJupyter.getState().specs[d.repoId]) await loadSpecs(d.repoId);
  const specs = useJupyter.getState().specs[d.repoId] ?? [];
  const name = kernelName(d.nb);
  const lang = nbLanguage(d.nb);
  const spec =
    specs.find((s) => s.source === 'repo' && s.language.toLowerCase() === lang) ??
    specs.find((s) => s.id === name || s.id.endsWith(`/${name}`)) ??
    specs.find((s) => s.language.toLowerCase() === lang) ??
    specs[0];
  if (!spec) {
    toast('This computer has no Python kernel. Install ipykernel for your Python first.', {
      tone: 'error',
    });
    return null;
  }
  try {
    const s = await startSession(d.repoId, spec.id, { console: false });
    patch(key, () => ({ session: s.id }));
    try {
      localStorage.setItem(SESSION_KEY + key, s.id);
    } catch {
      // The kernel stays with the notebook for this page only.
    }
    return s;
  } catch (e) {
    toast((e as Error).message, { tone: 'error' });
    return null;
  }
}

/** The runs of each notebook: a second Run waits until the cells of the first have gone to the kernel. */
const batches = new Turns();

/**
 * Run cells in order. The kernel keeps the order of its runs, so a run does
 * not wait for the end of the one before it; a run that fails stops the runs
 * after it (they are aborted). The cells of one Run go together: a Run that
 * comes during them waits, so its cells never land between them.
 */
export function runCells(key: string, ids: readonly string[]): Promise<void> {
  return batches.run(key, () => sendCells(key, ids));
}

async function sendCells(key: string, ids: readonly string[]): Promise<void> {
  const d = docOf(key);
  if (!d?.nb) return;
  const cells = d.nb.cells.filter(
    (c) => ids.includes(c.id) && c.type === 'code' && c.source.trim() !== '',
  );
  // A Markdown cell "runs": it shows its text.
  if (cells.length === 0) return;
  const s = await ensureKernel(key);
  if (!s) return;
  for (const c of cells) {
    patch(key, (now) => ({
      runs: {
        ...now.runs,
        [c.id]: { msgId: '', status: 'queued', startedAt: null, endedAt: null, source: c.source },
      },
    }));
    const msgId = await execute(s, c.source);
    if (!msgId) {
      patch(key, (now) => ({
        runs: { ...now.runs, [c.id]: { ...(now.runs[c.id] as CellRun), status: 'aborted' } },
      }));
      return;
    }
    runOwner.set(msgId, { key, cellId: c.id });
    patch(key, (now) => ({
      runs: { ...now.runs, [c.id]: { ...(now.runs[c.id] as CellRun), msgId } },
    }));
    // A new run clears the old outputs of its cell at its first output (not before: no flash).
    clearNext.set(msgId, true);
  }
}

/** The command keys of running: the cell in front, then move or add a cell. */
export async function runFocus(key: string, then: 'stay' | 'next' | 'insert'): Promise<void> {
  const d = docOf(key);
  if (!d?.nb) return;
  const ids = selectionOf(d);
  const last = ids.at(-1) ?? d.focus;
  void runCells(key, ids);
  if (then === 'stay') {
    patch(key, () => ({ mode: 'command', selected: [] }));
    return;
  }
  const i = d.nb.cells.findIndex((c) => c.id === last);
  const next = d.nb.cells[i + 1];
  if (then === 'next' && next)
    patch(key, () => ({ focus: next.id, selected: [], mode: 'command' }));
  else addCell(key, 'below');
}

export function runAll(key: string, from?: string): void {
  const d = docOf(key);
  if (!d?.nb) return;
  const i = from ? d.nb.cells.findIndex((c) => c.id === from) : 0;
  void runCells(
    key,
    d.nb.cells.slice(Math.max(0, i)).map((c) => c.id),
  );
}

export async function interruptKernel(key: string): Promise<void> {
  const s = sessionOf(docOf(key));
  if (s) await interrupt(s);
}

export async function restartKernel(key: string): Promise<void> {
  const s = sessionOf(docOf(key));
  if (!s) return;
  await restart(s);
  patch(key, () => ({ runs: {} }));
}

export async function stopKernel(key: string): Promise<void> {
  const s = sessionOf(docOf(key));
  if (!s) return;
  await stopSession(s);
  patch(key, () => ({ session: null, runs: {} }));
}

/** Each output of a run of a notebook goes into its cell. */
onJupyterOutput((_session, o: Output) => {
  if (o.type === 'update') {
    // A display with this id can be in any cell of any open notebook.
    for (const d of Object.values(useNotebooks.getState().docs)) {
      if (d.nb && d.session === _session)
        change(d.key, (nb) => updateDisplay(nb, o.displayId, o.data), false);
    }
    return;
  }
  const owner = runOwner.get(o.msgId);
  if (!owner) return;
  const { key, cellId } = owner;
  if (o.type === 'input') {
    patch(key, (d) => {
      const run = d.runs[cellId];
      return run
        ? {
            runs: {
              ...d.runs,
              [cellId]: { ...run, status: 'running', startedAt: o.at ?? Date.now() },
            },
          }
        : {};
    });
    return;
  }
  if (o.type === 'done') {
    runOwner.delete(o.msgId);
    clearNext.delete(o.msgId);
    patch(key, (d) => {
      const run = d.runs[cellId];
      const status = o.status === 'ok' ? 'ok' : o.status === 'aborted' ? 'aborted' : 'error';
      return run
        ? {
            runs: {
              ...d.runs,
              [cellId]: {
                ...run,
                status,
                endedAt: o.at ?? Date.now(),
                startedAt: run.startedAt ?? o.at ?? Date.now(),
              },
            },
          }
        : {};
    });
  }
  // The outputs change the notebook too: the file keeps them.
  change(key, (nb) => {
    const cell = nb.cells.find((c) => c.id === cellId);
    if (!cell) return nb;
    const first = clearNext.get(o.msgId) === true && o.type !== 'done';
    const base = first ? { ...cell, outputs: [] } : cell;
    if (first) clearNext.set(o.msgId, false);
    const r = applyOutput(base, o, { clearNext: false });
    if (o.type === 'clear' && o.wait) clearNext.set(o.msgId, true);
    return { ...nb, cells: nb.cells.map((c) => (c.id === cellId ? r.cell : c)) };
  });
});

// The unsaved changes of each notebook follow its draft. A notebook that
// closes, or reloads from disk, drops its changes and its draft.
useNotebooks.subscribe((s, before) => {
  for (const [key, d] of Object.entries(s.docs)) {
    const b = before.docs[key];
    if (!d.nb || (b && b.nb === d.nb && b.dirty === d.dirty && b.sha === d.sha)) continue;
    scheduleDraft(d.repoId, d.path, () => {
      const now = docOf(key);
      return now?.nb
        ? { text: serializeNotebook(now.nb), baseSha: now.sha, dirty: now.dirty }
        : null;
    });
  }
  for (const [key, b] of Object.entries(before.docs))
    if (!s.docs[key] && b.dirty) forgetDraft(b.repoId, b.path);
});
