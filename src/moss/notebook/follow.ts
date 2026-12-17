/**
 * The open notebooks and your extensions, in step (../extensions/notebooks.ts).
 *
 * - The extensions know each notebook of their own kinds. A Jupyter notebook goes to them only when one of
 *   them asks for it: Moss reads, writes and runs it itself.
 * - A change goes to them a moment after it. What a run of theirs writes comes back into the cells.
 * - A notebook of an extension opens when the extensions run, and its runs end when they stop.
 */
import { openFile } from '../docs.ts';
import { homeOf, onHost, onHostStart, useHomes } from '../extensions/host.ts';
import { useExtensions } from '../extensions/installed.ts';
import {
  closeInHost,
  forgetNotebooks,
  type HostEdit,
  type HostOutput,
  kernelsFor,
  knownOutputs,
  outputsIn,
  tellFront,
  tellNotebook,
  withEdits,
} from '../extensions/notebooks.ts';
import { fitOfPath, ideDef } from '../ides.ts';
import { openRoom } from '../moss.ts';
import { useCode } from '../store.ts';
import {
  type CellRun,
  change,
  docOf,
  extKernel,
  focusCell,
  loadNotebook,
  type NbDoc,
  nbKey,
  openNotebook,
  patch,
  saveNotebook,
  selectionOf,
  useNotebooks,
} from './docs.ts';
import { JUPYTER, openAs } from './kinds.ts';
import type { Notebook } from './model.ts';

/** A small wait, so that fast typing is one change. */
const WAIT = 70;

const docsOf = (repoId: string): NbDoc[] =>
  Object.values(useNotebooks.getState().docs).filter((d) => d.repoId === repoId);

// ---- To the extensions ---------------------------------------------------------------------------------------

function wanted(d: NbDoc): boolean {
  if (d.type !== JUPYTER || kernelsFor(JUPYTER, homeOf(d.repoId).kernels).length) return true;
  const asks = [`onNotebook:${JUPYTER}`, 'onNotebook:*'];
  return useExtensions
    .getState()
    .list.some(
      (e) => e.enabled && e.codeAllowed && e.parts.activation.some((a) => asks.includes(a)),
    );
}

const timers = new Map<string, number>();
const fronts = new Map<string, string>();

/** Bring the extensions of a project up to its notebooks now. */
export function syncNotebooks(repoId: string): void {
  window.clearTimeout(timers.get(repoId));
  timers.delete(repoId);
  if (homeOf(repoId).state !== 'on') return;
  for (const d of docsOf(repoId)) if (wanted(d)) tellNotebook(d, extKernel(d)?.id ?? null);
  const shows = ideDef(useCode.getState().ide).engine === 'notebook';
  const d = shows ? docOf(useNotebooks.getState().active[repoId]) : null;
  const ids = d ? selectionOf(d) : [];
  const at = ids.map((id) => d?.nb?.cells.findIndex((c) => c.id === id) ?? 0);
  const [from, to] = at.length ? [Math.min(...at), Math.max(...at) + 1] : [0, 1];
  const sign = d?.nb ? `${d.key} ${from} ${to}` : '';
  if ((fronts.get(repoId) ?? '') === sign) return;
  fronts.set(repoId, sign);
  tellFront(repoId, d?.nb ? d : null, from, to);
}

function soon(repoId: string): void {
  if (homeOf(repoId).state !== 'on') return;
  window.clearTimeout(timers.get(repoId));
  timers.set(
    repoId,
    window.setTimeout(() => syncNotebooks(repoId), WAIT),
  );
}

// ---- From the extensions -------------------------------------------------------------------------------------

type Params = Record<string, unknown>;
const END: Record<string, CellRun['status']> = { failed: 'error' };

/** A run of a kernel goes on: the mark of its cell follows. */
function heardRun(key: string, p: Params): void {
  patch(key, (d) => {
    const id = String(p.cell);
    const cell = d.nb?.cells.find((c) => c.id === id);
    if (!cell || !d.nb) return {};
    const { [id]: run, ...others } = d.runs;
    // The kernel had nothing to do for it.
    if (p.state === 'skipped') return { runs: others };
    const status = END[String(p.state)] ?? (p.state as CellRun['status']);
    const at = typeof p.at === 'number' ? p.at : Date.now();
    const begins = status === 'queued';
    const runs = {
      ...others,
      [id]: {
        msgId: '',
        status,
        source: begins || !run ? cell.source : run.source,
        startedAt: status === 'running' ? at : begins ? null : (run?.startedAt ?? null),
        endedAt: begins || status === 'running' ? null : at,
      },
    };
    const count = typeof p.count === 'number' ? p.count : cell.count;
    if (count === cell.count) return { runs };
    const nb = { ...d.nb, cells: d.nb.cells.map((c) => (c === cell ? { ...c, count } : c)) };
    return { runs, nb, dirty: d.dirty || d.type === JUPYTER };
  });
}

function heardOutputs(key: string, p: Params): void {
  const id = String(p.cell);
  const outputs = outputsIn((p.outputs as HostOutput[]) ?? []);
  knownOutputs(key, id, outputs);
  change(
    key,
    (nb) => ({ ...nb, cells: nb.cells.map((c) => (c.id === id ? { ...c, outputs } : c)) }),
    docOf(key)?.transient !== true,
  );
}

/** An extension changes a notebook that is open: an unsaved change, as one of yours. */
export function editNotebook(repoId: string, path: string, edits: readonly HostEdit[]): boolean {
  const key = nbKey(repoId, path);
  if (!docOf(key)?.nb) return false;
  patch(key, (d) => {
    if (!d.nb) return {};
    const nb = withEdits(d, d.nb, edits);
    const focus = nb.cells.some((c) => c.id === d.focus) ? d.focus : (nb.cells[0]?.id ?? null);
    return { nb, dirty: true, focus };
  });
  syncNotebooks(repoId);
  return true;
}

/** Open a notebook, in the IDE of notebooks. An extension asks for it, or you do. */
export async function showNotebook(
  repoId: string,
  path: string,
  type: string | null,
): Promise<boolean> {
  if (type) openAs(path, type);
  const ide = fitOfPath(path);
  if (ide && ideDef(useCode.getState().ide).engine !== 'notebook') openRoom(ide);
  await openFile(repoId, path);
  await openNotebook(repoId, path);
  syncNotebooks(repoId);
  return Boolean(docOf(nbKey(repoId, path))?.nb);
}

export const saveFor = (repoId: string, path: string): Promise<boolean> =>
  saveNotebook(nbKey(repoId, path));

// ---- Life -----------------------------------------------------------------------------------------------------

/** The extensions of a project stopped: nothing runs any more. */
function ended(repoId: string): void {
  forgetNotebooks(repoId);
  fronts.delete(repoId);
  for (const d of docsOf(repoId)) {
    const on = Object.entries(d.runs).filter(
      ([, r]) => !r.msgId && (r.status === 'queued' || r.status === 'running'),
    );
    if (!on.length || !(d.type !== JUPYTER || d.kernel)) continue;
    const over = on.map(([id, r]) => [id, { ...r, status: 'aborted', endedAt: Date.now() }]);
    patch(d.key, (x) => ({ runs: { ...x.runs, ...Object.fromEntries(over) } }));
  }
}

let started = false;

/** Keep the notebooks and the extensions in step, for as long as this page lives. */
export function followNotebooks(): void {
  if (started) return;
  started = true;

  useNotebooks.subscribe((s, before) => {
    const changed = new Set<string>();
    for (const [key, b] of Object.entries(before.docs)) {
      const d = s.docs[key];
      if (d === b) continue;
      changed.add(b.repoId);
      if (d?.type !== b.type) closeInHost(key);
      // Its file has it now: the extensions hear of the save.
      else if (b.saving && d.sha !== b.sha && d.nb) tellNotebook(d, extKernel(d)?.id ?? null, true);
    }
    for (const [key, d] of Object.entries(s.docs)) if (!before.docs[key]) changed.add(d.repoId);
    if (s.active !== before.active) for (const id of Object.keys(s.active)) changed.add(id);
    for (const id of changed) soon(id);
  });
  useCode.subscribe((s, before) => {
    if (s.ide !== before.ide) for (const id of Object.keys(useHomes.getState().homes)) soon(id);
  });
  useHomes.subscribe((s, before) => {
    for (const [id, h] of Object.entries(before.homes))
      if (h.state === 'on' && s.homes[id]?.state !== 'on') ended(id);
    for (const [id, h] of Object.entries(s.homes))
      if (h.kernels !== before.homes[id]?.kernels && h.state === 'on') {
        // An empty notebook waited for its kernel, to know the language of its first cell.
        for (const d of docsOf(id)) {
          const language = d.type === JUPYTER ? undefined : extKernel(d)?.languages[0];
          const first = d.nb?.cells[0];
          if (!language || d.nb?.cells.length !== 1 || first?.source || first?.type !== 'code')
            continue;
          if (first.language === 'plaintext' && language !== 'plaintext')
            patch(d.key, () => ({
              nb: { ...(d.nb as Notebook), cells: [{ ...first, language }] },
            }));
        }
        soon(id);
      }
  });
  onHostStart((repoId) => {
    ended(repoId);
    for (const d of docsOf(repoId))
      if (!d.nb && d.type !== JUPYTER) void loadNotebook(d.key).then(() => soon(repoId));
    soon(repoId);
  });
  onHost((repoId, method, p) => {
    if (!method.startsWith('moss/notebook') || typeof p.path !== 'string') return;
    const key = nbKey(repoId, p.path);
    if (method === 'moss/notebookRun') heardRun(key, p);
    else if (method === 'moss/notebookOutputs') heardOutputs(key, p);
    else if (method === 'moss/notebookReveal' && typeof p.cell === 'string')
      focusCell(key, p.cell, 'command');
  });
}
