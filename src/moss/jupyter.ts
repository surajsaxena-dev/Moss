/**
 * The Jupyter sessions of Atman (the "science" engine of Moss): the console log of each session,
 * its input request, its plots and its variables.
 *
 * - The kernel pushes the output of a session only to this page
 *   ("jupyter.output"). Each output has a number, so an output that is in
 *   the kept history after an attach does not show twice.
 * - A kernel runs your code, so a session needs the consent "shell".
 */
import { kernel, Turns } from '@engine';
import { create } from 'zustand';
import { endTask, putTask, useTasks } from '../kernel/tasks.ts';
import { openMoss } from '../nav.ts';
import { toast } from '../ui/toast.ts';

export interface KernelSpec {
  id: string;
  displayName: string;
  language: string;
  source: string;
  program: string;
}

export interface Session {
  id: string;
  repoId: string;
  specId: string;
  displayName: string;
  language: string;
  implementation: string | null;
  state: 'starting' | 'idle' | 'busy' | 'restarting' | 'dead';
  pid: number | null;
  startedAt: string;
  variables: boolean;
  banner: string | null;
  message: string | null;
}

export type Mime = Record<string, unknown>;

export type Output =
  | { type: 'input'; msgId: string; code: string; count: number | null; at?: number }
  | { type: 'stream'; msgId: string; name: 'stdout' | 'stderr'; text: string }
  | { type: 'result'; msgId: string; count: number | null; data: Mime }
  | { type: 'display'; msgId: string; data: Mime; displayId: string | null }
  | { type: 'update'; msgId: string; data: Mime; displayId: string }
  | { type: 'error'; msgId: string; ename: string; evalue: string; traceback: string[] }
  | { type: 'clear'; msgId: string; wait: boolean }
  | { type: 'input-request'; msgId: string; prompt: string; password: boolean }
  | { type: 'input-reply'; msgId: string; value: string }
  | {
      type: 'done';
      msgId: string;
      status: string;
      count: number | null;
      /** The time of the end (milliseconds since 1970). */
      at?: number;
      /** The variables after the run, for the run river (an IPython kernel only). */
      vars?: VarRow[] | null;
    }
  | { type: 'restart'; msgId: string };

/** One output inside a cell of the console. */
export type CellOutput =
  | { kind: 'stream'; name: 'stdout' | 'stderr'; text: string }
  | { kind: 'data'; data: Mime; count: number | null; result: boolean; displayId: string | null }
  | { kind: 'error'; ename: string; evalue: string; traceback: string[] };

export interface ConsoleCell {
  msgId: string;
  code: string;
  count: number | null;
  outputs: CellOutput[];
  status: 'running' | 'ok' | 'error' | 'aborted';
  /** A clear_output with wait: the next output clears first. */
  clearNext: boolean;
  /** The start and the end of the run (milliseconds since 1970), when known. */
  startedAt: number | null;
  endedAt: number | null;
  /** The variables after the run (the run river), or null. */
  vars: VarRow[] | null;
}

export interface Plot {
  id: string;
  mime: string;
  data: string;
  /** The run that drew it, when known. */
  msgId?: string;
}

/** A small preview of a value, for the cards of Values. */
export type VarPreview =
  | { kind: 'nums'; values: number[] }
  | { kind: 'table'; columns: string[]; rows: string[][] }
  | { kind: 'text'; text: string };

export interface VarRow {
  name: string;
  type: string;
  module: string;
  size: string;
  value: string;
  preview?: VarPreview | null;
}

interface JupyterStore {
  specs: Record<string, KernelSpec[]>;
  sessions: Record<string, Session>;
  /** The session in front, for each repo. */
  active: Record<string, string>;
  cells: Record<string, ConsoleCell[]>;
  seq: Record<string, number>;
  input: Record<string, { prompt: string; password: boolean } | null>;
  plots: Record<string, Plot[]>;
  variables: Record<string, VarRow[] | null>;
  /** True while the page has Values in view: it reads the variables after each run. */
  watching: Record<string, boolean>;
  /** True while the cards of Values show: the variables come with small previews. */
  previews: Record<string, boolean>;
}

export const useJupyter = create<JupyterStore>(() => ({
  specs: {},
  sessions: {},
  active: {},
  cells: {},
  seq: {},
  input: {},
  plots: {},
  variables: {},
  watching: {},
  previews: {},
}));

const MAX_CELLS = 400;
const MAX_PLOTS = 60;
let plotN = 0;

/** A cell that runs longer than this becomes a task of Moss, with a Stop action. */
const SHOW_CELL_AFTER_MS = 1500;
const cellTimers = new Map<string, number>();

/** Show a cell that runs for a long time as a task of Moss (kernel/tasks.ts). */
function watchCell(id: string, msgId: string, code: string, count: number | null): void {
  const key = `${id}:${msgId}`;
  window.clearTimeout(cellTimers.get(key));
  cellTimers.set(
    key,
    window.setTimeout(() => {
      cellTimers.delete(key);
      const st = useJupyter.getState();
      const session = st.sessions[id];
      const cell = st.cells[id]?.find((c) => c.msgId === msgId);
      if (!session || cell?.status !== 'running') return;
      const line =
        code
          .split('\n')
          .map((l) => l.trim())
          .find((l) => l !== '' && !l.startsWith('#')) ?? '';
      putTask(
        {
          id: `cell:${key}`,
          kind: 'kernel',
          title: count !== null ? `In [${count}]` : 'A cell',
          detail: line ? line.slice(0, 80) : `Runs in ${session.displayName}`,
          progress: null,
          state: 'running',
          repoId: session.repoId,
          startedAt: Date.now(),
          endedAt: null,
        },
        () => void interrupt(session),
      );
    }, SHOW_CELL_AFTER_MS),
  );
}

/** The end of a cell: its task ends too. */
function endCell(id: string, msgId: string, status: string): void {
  const key = `${id}:${msgId}`;
  window.clearTimeout(cellTimers.get(key));
  cellTimers.delete(key);
  const taskId = `cell:${key}`;
  if (!useTasks.getState().tasks.some((t) => t.id === taskId && t.endedAt === null)) return;
  const repoId = useJupyter.getState().sessions[id]?.repoId;
  endTask(
    taskId,
    status === 'ok' ? 'done' : 'failed',
    status === 'ok' ? 'Done' : status === 'aborted' ? 'Stopped' : 'Stopped with an error',
    repoId
      ? { label: 'Show', run: () => openMoss({ repoId, ide: 'atman', n: `${Date.now()}` }) }
      : undefined,
  );
}

/** End the cells that run in a session that died. */
function endCells(id: string): void {
  const cells = useJupyter.getState().cells[id] ?? [];
  if (!cells.some((c) => c.status === 'running')) return;
  for (const c of cells) if (c.status === 'running') endCell(id, c.msgId, 'aborted');
  useJupyter.setState((s) => ({
    cells: {
      ...s.cells,
      [id]: cells.map((c) => (c.status === 'running' ? { ...c, status: 'aborted' as const } : c)),
    },
    input: { ...s.input, [id]: null },
  }));
}

export async function loadSpecs(repoId: string): Promise<void> {
  try {
    const r = await kernel.call<{ specs: KernelSpec[] }>('jupyter.specs', { repoId }, 20_000);
    useJupyter.setState((s) => ({ specs: { ...s.specs, [repoId]: r.specs } }));
  } catch {
    useJupyter.setState((s) => ({ specs: { ...s.specs, [repoId]: [] } }));
  }
}

function putSession(session: Session): void {
  useJupyter.setState((s) => ({ sessions: { ...s.sessions, [session.id]: session } }));
}

function reset(id: string): void {
  useJupyter.setState((s) => ({
    cells: { ...s.cells, [id]: [] },
    seq: { ...s.seq, [id]: 0 },
    input: { ...s.input, [id]: null },
    plots: { ...s.plots, [id]: s.plots[id] ?? [] },
    variables: { ...s.variables, [id]: null },
  }));
}

/** Put one output into the console log of a session. */
/** The listeners of the outputs of each session, for example a notebook of Zeal. */
const outputListeners = new Set<(session: string, o: Output) => void>();

/** Hear each new output of each session. The answer stops it. */
export function onJupyterOutput(fn: (session: string, o: Output) => void): () => void {
  outputListeners.add(fn);
  return () => {
    outputListeners.delete(fn);
  };
}

function apply(id: string, seq: number, o: Output): void {
  const st = useJupyter.getState();
  if (seq <= (st.seq[id] ?? 0)) return;
  for (const fn of outputListeners) {
    try {
      fn(id, o);
    } catch {
      // A listener never stops the console.
    }
  }
  let cells = [...(st.cells[id] ?? [])];
  let plots = st.plots[id] ?? [];
  let input = st.input[id] ?? null;
  const at = (msgId: string): number => {
    let i = cells.findIndex((c) => c.msgId === msgId);
    if (i < 0) {
      cells.push({
        msgId,
        code: '',
        count: null,
        outputs: [],
        status: 'running',
        clearNext: false,
        startedAt: null,
        endedAt: null,
        vars: null,
      });
      i = cells.length - 1;
    }
    return i;
  };
  const add = (msgId: string, out: CellOutput) => {
    const i = at(msgId);
    const c = cells[i] as ConsoleCell;
    const outputs = c.clearNext ? [] : [...c.outputs];
    const last = outputs[outputs.length - 1];
    // Stream text of one kind joins the text before it.
    if (out.kind === 'stream' && last?.kind === 'stream' && last.name === out.name) {
      outputs[outputs.length - 1] = { ...last, text: (last.text + out.text).slice(-400_000) };
    } else outputs.push(out);
    cells[i] = { ...c, outputs: outputs.slice(-200), clearNext: false };
  };
  const plot = (data: Mime, msgId: string) => {
    for (const mime of ['image/png', 'image/jpeg', 'image/gif', 'image/svg+xml']) {
      const v = data[mime];
      if (typeof v === 'string') {
        plots = [...plots, { id: `p${++plotN}`, mime, data: v, msgId }].slice(-MAX_PLOTS);
        return;
      }
    }
  };
  switch (o.type) {
    case 'input': {
      const i = at(o.msgId);
      cells[i] = {
        ...(cells[i] as ConsoleCell),
        code: o.code,
        count: o.count,
        startedAt: o.at ?? Date.now(),
      };
      watchCell(id, o.msgId, o.code, o.count);
      break;
    }
    case 'stream':
      add(o.msgId, { kind: 'stream', name: o.name, text: o.text });
      break;
    case 'result':
      add(o.msgId, { kind: 'data', data: o.data, count: o.count, result: true, displayId: null });
      plot(o.data, o.msgId);
      break;
    case 'display':
      add(o.msgId, {
        kind: 'data',
        data: o.data,
        count: null,
        result: false,
        displayId: o.displayId,
      });
      plot(o.data, o.msgId);
      break;
    case 'update':
      cells = cells.map((c) => ({
        ...c,
        outputs: c.outputs.map((x) =>
          x.kind === 'data' && x.displayId === o.displayId ? { ...x, data: o.data } : x,
        ),
      }));
      break;
    case 'error':
      add(o.msgId, { kind: 'error', ename: o.ename, evalue: o.evalue, traceback: o.traceback });
      break;
    case 'clear': {
      const i = at(o.msgId);
      const c = cells[i] as ConsoleCell;
      cells[i] = o.wait ? { ...c, clearNext: true } : { ...c, outputs: [] };
      break;
    }
    case 'input-request':
      input = { prompt: o.prompt, password: o.password };
      add(o.msgId, { kind: 'stream', name: 'stdout', text: o.prompt });
      break;
    case 'input-reply': {
      input = null;
      const last = cells[cells.length - 1];
      if (last) add(last.msgId, { kind: 'stream', name: 'stdout', text: `${o.value}\n` });
      break;
    }
    case 'done': {
      const i = at(o.msgId);
      const c = cells[i] as ConsoleCell;
      cells[i] = {
        ...c,
        status: o.status === 'ok' ? 'ok' : o.status === 'aborted' ? 'aborted' : 'error',
        count: c.count ?? o.count,
        endedAt: o.at ?? Date.now(),
        vars: Array.isArray(o.vars) ? o.vars : null,
      };
      input = null;
      endCell(id, o.msgId, o.status);
      if (st.watching[id]) void loadVariables(id);
      break;
    }
    case 'restart':
      for (const c of cells) if (c.status === 'running') endCell(id, c.msgId, 'aborted');
      cells = [];
      input = null;
      break;
  }
  useJupyter.setState((s) => ({
    cells: { ...s.cells, [id]: cells.slice(-MAX_CELLS) },
    seq: { ...s.seq, [id]: seq },
    input: { ...s.input, [id]: input },
    plots: { ...s.plots, [id]: plots },
  }));
}

const NOTEBOOK_SESSIONS = 'rumi.zeal.sessions';

function notebookSessions(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(NOTEBOOK_SESSIONS) ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** True for the kernel of a notebook (Zeal): it is never the console of Atman. */
export function isNotebookSession(id: string): boolean {
  return notebookSessions().includes(id);
}

/**
 * Start a kernel for a repo. The kernel needs the consent "shell". A kernel
 * of the console becomes the console of the repo; the kernel of a notebook
 * ("console: false") stays with its notebook.
 */
export async function startSession(
  repoId: string,
  specId: string,
  options: { console?: boolean } = {},
): Promise<Session> {
  const r = await kernel.call<{ session: Session }>('jupyter.start', { repoId, specId }, 120_000);
  reset(r.session.id);
  putSession(r.session);
  if (options.console === false) {
    try {
      localStorage.setItem(
        NOTEBOOK_SESSIONS,
        JSON.stringify([...notebookSessions(), r.session.id].slice(-40)),
      );
    } catch {
      // The kernel stays with its notebook for this page only.
    }
  } else useJupyter.setState((s) => ({ active: { ...s.active, [repoId]: r.session.id } }));
  return r.session;
}

/** Show the sessions of a repo again (after a reload or a lock), with their kept output. */
export async function attachSessions(repoId: string): Promise<void> {
  try {
    const { sessions } = await kernel.call<{ sessions: Session[] }>('jupyter.list', { repoId });
    for (const session of sessions) {
      putSession(session);
      if (session.state === 'dead') continue;
      const r = await kernel.call<{
        session: Session;
        outputs: Array<{ seq: number; output: Output }>;
        seq: number;
      }>('jupyter.attach', { repoId, id: session.id });
      reset(session.id);
      putSession(r.session);
      for (const o of r.outputs) apply(session.id, o.seq, o.output);
    }
    const first = sessions.find((s) => s.state !== 'dead' && !isNotebookSession(s.id));
    if (first && !useJupyter.getState().active[repoId]) {
      useJupyter.setState((s) => ({ active: { ...s.active, [repoId]: first.id } }));
    }
  } catch {
    // Without the consent "shell", there is no session to show.
  }
}

/**
 * The runs of a kernel reach it in the order of the page (engine/turns.ts): run `x = 1` and then
 * `print(x)` fast, and the second never starts first.
 */
const runs = new Turns();

/** Run code in the console. The answer is the id of the run, or null. */
export async function execute(session: Session, code: string): Promise<string | null> {
  try {
    const r = await runs.run(session.id, () =>
      kernel.call<{ msgId: string }>('jupyter.execute', {
        repoId: session.repoId,
        id: session.id,
        code,
      }),
    );
    return r.msgId;
  } catch (e) {
    toast((e as Error).message, { tone: 'error' });
    return null;
  }
}

export async function sendInput(session: Session, value: string): Promise<void> {
  await kernel.call('jupyter.input', { repoId: session.repoId, id: session.id, value });
}

export async function interrupt(session: Session): Promise<void> {
  await kernel
    .call('jupyter.interrupt', { repoId: session.repoId, id: session.id })
    .catch((e: Error) => toast(e.message, { tone: 'error' }));
}

export async function restart(session: Session): Promise<void> {
  try {
    const r = await kernel.call<{ session: Session }>(
      'jupyter.restart',
      { repoId: session.repoId, id: session.id },
      120_000,
    );
    putSession(r.session);
    useJupyter.setState((s) => ({ variables: { ...s.variables, [session.id]: null } }));
  } catch (e) {
    toast((e as Error).message, { tone: 'error' });
  }
}

export async function stopSession(session: Session): Promise<void> {
  await kernel.call('jupyter.stop', { repoId: session.repoId, id: session.id }).catch(() => {});
  forget(session.id);
}

function forget(id: string): void {
  for (const c of useJupyter.getState().cells[id] ?? [])
    if (c.status === 'running') endCell(id, c.msgId, 'aborted');
  useJupyter.setState((s) => {
    const sessions = { ...s.sessions };
    const repoId = sessions[id]?.repoId;
    delete sessions[id];
    const active = { ...s.active };
    if (repoId && active[repoId] === id) {
      const next = Object.values(sessions).find((x) => x.repoId === repoId);
      if (next) active[repoId] = next.id;
      else delete active[repoId];
    }
    return { sessions, active };
  });
}

export async function loadVariables(id: string): Promise<void> {
  const session = useJupyter.getState().sessions[id];
  if (!session?.variables || session.state === 'dead') return;
  try {
    const preview = useJupyter.getState().previews[id] === true;
    const r = await kernel.call<{ variables: VarRow[] }>(
      'jupyter.variables',
      { repoId: session.repoId, id, ...(preview ? { preview: true } : {}) },
      40_000,
    );
    useJupyter.setState((s) => ({ variables: { ...s.variables, [id]: r.variables } }));
  } catch {
    // A busy kernel answers after its cell; "done" reads them again.
  }
}

export function watchVariables(id: string, on: boolean): void {
  useJupyter.setState((s) => ({ watching: { ...s.watching, [id]: on } }));
  if (on) void loadVariables(id);
}

/** The cards of Values show: read the variables with their previews. */
export function watchPreviews(id: string, on: boolean): void {
  const was = useJupyter.getState().previews[id] === true;
  useJupyter.setState((s) => ({ previews: { ...s.previews, [id]: on } }));
  if (on && !was) void loadVariables(id);
}

export function removePlot(id: string, plotId: string | null): void {
  useJupyter.setState((s) => ({
    plots: {
      ...s.plots,
      [id]: plotId === null ? [] : (s.plots[id] ?? []).filter((p) => p.id !== plotId),
    },
  }));
}

kernel.onEvent((e) => {
  const d = e.data as { id?: string; seq?: number; output?: Output; state?: Session['state'] };
  if (!d.id) return;
  switch (e.event) {
    case 'jupyter.output':
      if (d.output && typeof d.seq === 'number') apply(d.id, d.seq, d.output);
      break;
    case 'jupyter.state': {
      const session = useJupyter.getState().sessions[d.id];
      if (session && d.state) putSession({ ...session, state: d.state });
      // A kernel that died ends its cells, and their tasks.
      if (d.state === 'dead') endCells(d.id);
      break;
    }
    case 'jupyter.stopped':
      if (useJupyter.getState().sessions[d.id]) forget(d.id);
      break;
  }
});

kernel.onState((s) => {
  if (s === 'online') {
    // After a lock or a reload, the sessions of this page attach again.
    const repos = new Set(Object.values(useJupyter.getState().sessions).map((x) => x.repoId));
    for (const repoId of repos) void attachSessions(repoId);
  } else if (s === 'closed') {
    useJupyter.setState({
      sessions: {},
      active: {},
      cells: {},
      seq: {},
      input: {},
      plots: {},
      variables: {},
      watching: {},
      previews: {},
    });
  }
});
