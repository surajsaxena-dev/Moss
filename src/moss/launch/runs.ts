/**
 * The runs of the launch path.
 *
 * A step with a command runs in a task terminal (`run.start`). The terminal
 * sends its output as "term.data" and its end as "term.exit" (with the exit
 * code). Each run keeps its state, its time, its exit code and the tail of its
 * output in a store, and in the storage of the browser for the Logs tab.
 *
 * - A step that only reads has no command: running it reads the plan again.
 * - "Run from step N" runs the steps one after the other and stops at the
 *   first one that fails, that you stop, or that has nothing to run yet.
 * - A step that starts a program that goes on (the app) is up when a port
 *   listens: the next step can begin, and Stop ends the program.
 * - Ship runs the local rehearsal only. A command that aims at a real cloud
 *   never runs from here (model.ts localOnly).
 */
import { kernel } from '@engine';
import { create } from 'zustand';
import { allowAccess, neededConsent, useAccess } from '../../kernel/access.ts';
import { termCall } from '../../terminal/send.ts';
import { toast } from '../../ui/toast.ts';
import { type PlanStep, readPorts, readStarted } from './contract.ts';
import { forgetRuns, readRuns, writeRuns } from './logs.ts';
import { deriveSteps, localOnly, type RunRecord, type RunState } from './model.ts';
import { KEPT_CHARS, PhaseTracker, redact, tailOf } from './phases.ts';
import { forgetPlan, loadPlan, usePlan } from './plan.ts';

interface RunsStore {
  /** The runs of each repo, the newest first. */
  runs: Record<string, RunRecord[]>;
  counter: Record<string, number>;
  loaded: Record<string, boolean>;
  /** The launch run that goes on, for each repo. */
  seq: Record<string, { n: number; from: number } | null>;
}

export const useRuns = create<RunsStore>(() => ({ runs: {}, counter: {}, loaded: {}, seq: {} }));

/**
 * What the screen shows in front: the step and the tab of the console, for each repo. Plan,
 * Output ("run") and Logs are the tabs of the step; Docker and Preview belong to the whole path.
 */
export type StepTab = 'plan' | 'run' | 'logs' | 'docker' | 'preview';

export const useLaunchUi = create<{
  sel: Record<string, number>;
  tab: Record<string, StepTab>;
}>(() => ({ sel: {}, tab: {} }));

export function focusStep(repoId: string, n: number, tab?: StepTab): void {
  useLaunchUi.setState((s) => ({
    sel: { ...s.sel, [repoId]: n },
    tab: tab ? { ...s.tab, [repoId]: tab } : s.tab,
  }));
}

export function showTab(repoId: string, tab: StepTab): void {
  useLaunchUi.setState((s) => ({ tab: { ...s.tab, [repoId]: tab } }));
}

/** Read the runs of a repo from the storage, once. */
export function loadRuns(repoId: string): void {
  if (useRuns.getState().loaded[repoId]) return;
  const saved = readRuns(repoId);
  useRuns.setState((s) => ({
    runs: { ...s.runs, [repoId]: s.runs[repoId] ?? saved.runs },
    counter: { ...s.counter, [repoId]: Math.max(s.counter[repoId] ?? 0, saved.counter) },
    loaded: { ...s.loaded, [repoId]: true },
  }));
}

function save(repoId: string): void {
  const s = useRuns.getState();
  writeRuns(repoId, s.counter[repoId] ?? 0, s.runs[repoId] ?? []);
}

function put(repoId: string, rec: RunRecord): void {
  useRuns.setState((s) => ({ runs: { ...s.runs, [repoId]: [rec, ...(s.runs[repoId] ?? [])] } }));
}

function patch(repoId: string, id: string, p: Partial<RunRecord>): void {
  useRuns.setState((s) => ({
    runs: {
      ...s.runs,
      [repoId]: (s.runs[repoId] ?? []).map((r) => (r.id === id ? { ...r, ...p } : r)),
    },
  }));
}

/** The consent of a repo; with none, ask for it (the engine shows its own dialog). */
async function ensureAccess(
  repoId: string,
  scope: 'shell' | 'write',
  why: string,
): Promise<boolean> {
  if (useAccess.getState().repos[repoId]?.[scope] === true) return true;
  return allowAccess(repoId, scope, why);
}

// ---- the terminals of the steps ---------------------------------------------------------------

interface Live {
  repoId: string;
  recId: string;
  step: PlanStep;
  termId: string;
  started: number;
  tracker: PhaseTracker;
  /** The number of the last chunk that the page took. */
  seq: number;
  /** Characters shown and not yet told to the terminal (flow control). */
  owed: number;
  lastPaint: number;
  stopping: boolean;
  ended: boolean;
  poll: ReturnType<typeof setInterval> | null;
  /** Gives the finished run (or the run that is up) to the one who waits. */
  resolve(rec: RunRecord | null): void;
  untilUp: boolean;
}

const live = new Map<string, Live>();
/** How many `run.start` calls wait for their answer. */
let starting = 0;
/** Events of a terminal that came before `run.start` answered: kept for a moment. */
const stray = new Map<
  string,
  { data: Array<{ seq: number; data: string }>; exit?: number | null }
>();

const ACK_AT = 200_000;
const PAINT_MS = 120;

function strayOf(id: string) {
  let s = stray.get(id);
  if (!s) {
    s = { data: [] };
    stray.set(id, s);
    // Keep the last few terminals only.
    for (const k of [...stray.keys()].slice(0, Math.max(0, stray.size - 12))) stray.delete(k);
  }
  return s;
}

function paint(l: Live, force = false): void {
  const now = Date.now();
  if (!force && now - l.lastPaint < PAINT_MS) return;
  l.lastPaint = now;
  patch(l.repoId, l.recId, { tail: l.tracker.output() });
}

function take(l: Live, data: string): void {
  l.tracker.feed(data, Date.now());
  l.owed += data.length;
  if (l.owed >= ACK_AT) {
    const chars = l.owed;
    l.owed = 0;
    void kernel.call('term.ack', { repoId: l.repoId, id: l.termId, chars }).catch(() => {});
  }
  paint(l);
}

/** The run is over: keep its state, its time, its exit code and its tail. */
function settle(l: Live, exit: number | null): void {
  if (l.ended) return;
  l.ended = true;
  if (l.poll) clearInterval(l.poll);
  live.delete(l.termId);
  const ms = Math.max(1, Date.now() - l.started);
  const state: RunState = l.stopping || exit === null ? 'stopped' : exit === 0 ? 'pass' : 'fail';
  const out = l.tracker.output();
  patch(l.repoId, l.recId, {
    state,
    exit,
    ms,
    tail: redact(tailOf(out, KEPT_CHARS)),
    parts: l.tracker.parts(ms, state === 'fail', partName(l.step)),
    ports: [],
  });
  save(l.repoId);
  // The terminal did its job: closing it keeps the room for the terminals of the person.
  void kernel.call('term.close', { repoId: l.repoId, id: l.termId }).catch(() => {});
  l.resolve(find(l.repoId, l.recId));
}

function find(repoId: string, id: string): RunRecord | null {
  return useRuns.getState().runs[repoId]?.find((r) => r.id === id) ?? null;
}

/** The name of the one bar of a run that has no parts of its own. */
export function partName(step: PlanStep): string {
  switch (step.id) {
    case 'read':
      return 'Read the files';
    case 'prepare':
      return 'Check the tools';
    case 'build':
      return 'Build';
    case 'test':
      return 'Run the tests';
    case 'run':
      return 'Start the app';
    case 'ship':
      return 'Rehearse the deploy';
    default:
      return step.name;
  }
}

/** A short pause after the exit, so the last output (it can come after the exit) is in. */
const SETTLE_MS = 120;

function ended(l: Live, exit: number | null): void {
  if (l.ended) return;
  setTimeout(() => settle(l, exit), SETTLE_MS);
}

kernel.onEvent((e) => {
  if (e.event !== 'term.data' && e.event !== 'term.exit' && e.event !== 'term.stopped') return;
  const d = e.data as { id?: string; seq?: number; data?: string; exitCode?: number | null };
  const id = d.id;
  if (typeof id !== 'string') return;
  const l = live.get(id);
  if (e.event === 'term.data') {
    if (typeof d.data !== 'string') return;
    const seq = d.seq ?? e.seq;
    if (!l) {
      if (starting > 0) {
        const st = strayOf(id);
        if (st.data.length < 400) st.data.push({ seq, data: d.data });
      }
      return;
    }
    if (seq <= l.seq) return;
    l.seq = seq;
    take(l, d.data);
    return;
  }
  const exit = typeof d.exitCode === 'number' ? d.exitCode : null;
  if (!l) {
    if (starting > 0) strayOf(id).exit = exit;
    return;
  }
  ended(l, exit);
});

/** A launch run stops when the link drops: the terminals are not ours any more. */
kernel.onState((s) => {
  if (s === 'online') return;
  for (const l of [...live.values()]) settle(l, null);
});

// ---- one step ----------------------------------------------------------------------------------

const mark = (level: string) =>
  level === 'ok' ? '✓' : level === 'bad' ? '✕' : level === 'note' ? '•' : '·';

/** A step that only reads: read the plan again, and say how it went. */
async function readStep(repoId: string, step: PlanStep, rec: RunRecord): Promise<RunRecord | null> {
  const t0 = Date.now();
  await loadPlan(repoId, true);
  const entry = usePlan.getState().byRepo[repoId];
  const fresh = entry?.plan?.steps.find((s) => s.id === step.id) ?? step;
  const failedRead = entry?.phase === 'error';
  const bad = fresh.facts.filter((f) => f.level === 'bad');
  const lines = failedRead
    ? [entry?.error ?? 'Moss could not read this repo.']
    : fresh.facts.map((f) => `${mark(f.level)} ${f.text}${f.source ? `  (${f.source})` : ''}`);
  const ms = Math.max(1, Date.now() - t0);
  const bad1 = failedRead || bad.length > 0;
  patch(repoId, rec.id, {
    state: bad1 ? 'fail' : 'pass',
    exit: bad1 ? 1 : 0,
    ms,
    tail: redact(lines.join('\n')),
    parts: [{ name: partName(step), from: 0, to: ms, ok: !bad1 }],
  });
  save(repoId);
  return find(repoId, rec.id);
}

export interface RunOptions {
  /** Give the run back as soon as a port listens (the next step can begin). */
  untilUp?: boolean;
}

/** Why a step cannot run now, or null. */
export function cannotRun(step: PlanStep): string | null {
  if (!localOnly(step)) return 'Moss runs Ship on the local cloud only.';
  if (!step.runnable) return 'This step has nothing to run yet.';
  return null;
}

/**
 * Run one step. Gives the run when it ends (or when it is up, with `untilUp`), or null when the
 * step did not start (a refusal, no consent).
 */
export async function runStep(
  repoId: string,
  step: PlanStep,
  n: number,
  options: RunOptions = {},
): Promise<RunRecord | null> {
  loadRuns(repoId);
  const refusal = cannotRun(step);
  if (refusal) {
    toast(refusal, { tone: 'error' });
    return null;
  }
  for (const l of live.values())
    if (l.repoId === repoId && l.step.id === step.id) {
      toast(`${step.name} runs already.`);
      return null;
    }
  if (
    step.command !== null &&
    step.needs.includes('shell') &&
    !(await ensureAccess(repoId, 'shell', `Run this step starts ${step.command}.`))
  )
    return null;
  const at = Date.now();
  const rec: RunRecord = {
    id: `${at.toString(36)}-${step.id}`,
    n,
    stepId: step.id,
    at,
    ms: null,
    state: 'running',
    exit: null,
    tail: '',
    parts: [],
    termId: null,
    ports: [],
  };
  put(repoId, rec);
  if (step.command === null) return readStep(repoId, step, rec);

  const fail = (message: string): RunRecord | null => {
    patch(repoId, rec.id, {
      state: 'fail',
      ms: Math.max(1, Date.now() - at),
      tail: message,
      parts: [{ name: partName(step), from: 0, to: 1, ok: false }],
    });
    save(repoId);
    return find(repoId, rec.id);
  };

  let started: ReturnType<typeof readStarted>;
  starting++;
  try {
    const raw = await kernel.call<unknown>(
      'run.start',
      { repoId, taskId: step.taskId ?? step.id, cols: 120, rows: 30, truecolor: false },
      25_000,
    );
    started = readStarted(raw);
  } catch (error) {
    starting--;
    const scope = neededConsent(error);
    return fail(
      scope
        ? 'Terminals are not allowed in this repo. Allow them, then run the step again.'
        : error instanceof Error
          ? error.message
          : 'The step did not start.',
    );
  }
  starting--;
  if (!started) return fail('The engine started the step but gave no terminal.');
  const term = started;

  return new Promise<RunRecord | null>((resolve) => {
    const l: Live = {
      repoId,
      recId: rec.id,
      step,
      termId: term.terminalId,
      started: at,
      tracker: new PhaseTracker(at),
      seq: term.seq,
      owed: 0,
      lastPaint: 0,
      stopping: false,
      ended: false,
      poll: null,
      resolve,
      untilUp: options.untilUp === true,
    };
    patch(repoId, rec.id, { termId: term.terminalId });
    live.set(l.termId, l);
    if (term.scrollback) take(l, term.scrollback);
    // What came before the answer: the chunks after the first ones, and the end.
    const early = stray.get(l.termId);
    stray.delete(l.termId);
    for (const c of (early?.data ?? []).sort((a, b) => a.seq - b.seq))
      if (c.seq > l.seq) {
        l.seq = c.seq;
        take(l, c.data);
      }
    if (early && 'exit' in early) ended(l, early.exit ?? null);
    // A program that goes on listens on a port: ask the engine every two seconds.
    l.poll = setInterval(() => void pollPorts(l), 2000);
  });
}

async function pollPorts(l: Live): Promise<void> {
  if (l.ended) return;
  try {
    const ports = readPorts(await kernel.call('run.ports', { repoId: l.repoId }, 8000))
      .filter((p) => p.termId === l.termId)
      .map((p) => p.port);
    if (l.ended) return;
    const now = find(l.repoId, l.recId);
    if (!now || now.ports.join() === ports.join()) return;
    patch(l.repoId, l.recId, { ports });
    if (ports.length > 0 && l.untilUp) l.resolve(find(l.repoId, l.recId));
  } catch {
    // The ports are a nicety: a failed ask changes nothing.
  }
}

// ---- a launch run: the steps one after the other -------------------------------------------------

const cancelled = new Set<string>();

/** True while a step of the repo runs or a launch run goes on. */
export function busy(repoId: string): boolean {
  if (useRuns.getState().seq[repoId]) return true;
  for (const l of live.values()) if (l.repoId === repoId) return true;
  return false;
}

/** Run the steps from the step `from` (1 to 6), one after the other, until one does not pass. */
export async function runFrom(repoId: string, from: number): Promise<void> {
  loadRuns(repoId);
  if (useRuns.getState().seq[repoId]) return;
  const first = usePlan.getState().byRepo[repoId]?.plan;
  if (!first) return;
  const n = (useRuns.getState().counter[repoId] ?? 0) + 1;
  useRuns.setState((s) => ({
    counter: { ...s.counter, [repoId]: n },
    seq: { ...s.seq, [repoId]: { n, from } },
  }));
  cancelled.delete(repoId);
  try {
    for (let i = Math.max(0, from - 1); i < first.steps.length; i++) {
      if (cancelled.has(repoId)) break;
      const plan = usePlan.getState().byRepo[repoId]?.plan ?? first;
      const step = plan.steps[i];
      if (!step) break;
      focusStep(repoId, i + 1, 'run');
      if (!step.runnable) {
        toast(`Step ${i + 1}, ${step.name}, needs you: it has nothing to run yet.`);
        break;
      }
      const rec = await runStep(repoId, step, n, { untilUp: true });
      if (!rec || rec.state === 'fail' || rec.state === 'stopped') break;
    }
  } finally {
    useRuns.setState((s) => ({ seq: { ...s.seq, [repoId]: null } }));
    cancelled.delete(repoId);
    save(repoId);
  }
}

/** Run one step by itself: its own launch run. */
export async function runOne(repoId: string, n: number): Promise<void> {
  loadRuns(repoId);
  const step = usePlan.getState().byRepo[repoId]?.plan?.steps[n - 1];
  if (!step || useRuns.getState().seq[repoId]) return;
  const run = (useRuns.getState().counter[repoId] ?? 0) + 1;
  useRuns.setState((s) => ({
    counter: { ...s.counter, [repoId]: run },
    seq: { ...s.seq, [repoId]: { n: run, from: n } },
  }));
  focusStep(repoId, n, 'run');
  try {
    await runStep(repoId, step, run, { untilUp: true });
  } finally {
    useRuns.setState((s) => ({ seq: { ...s.seq, [repoId]: null } }));
    save(repoId);
  }
}

/**
 * Stop what runs: Control-C to each terminal of the repo (or only the terminal of one step), and
 * the end of the launch run that goes on.
 */
export function stopRuns(repoId: string, stepId?: string): void {
  if (!stepId) cancelled.add(repoId);
  for (const l of live.values()) {
    if (l.repoId !== repoId || (stepId && l.step.id !== stepId)) continue;
    l.stopping = true;
    void termCall('term.input', repoId, l.termId, { data: '\u0003' }).catch(() => {});
    // A program that ignores Control-C is closed after a few seconds.
    setTimeout(() => {
      if (l.ended) return;
      void kernel.call('term.close', { repoId, id: l.termId }).catch(() => {});
      settle(l, null);
    }, 5000);
  }
}

/** Forget the runs of a repo and read it again. */
export async function startOver(repoId: string): Promise<void> {
  stopRuns(repoId);
  for (const l of [...live.values()]) if (l.repoId === repoId) settle(l, null);
  useRuns.setState((s) => ({
    runs: { ...s.runs, [repoId]: [] },
    counter: { ...s.counter, [repoId]: 0 },
    seq: { ...s.seq, [repoId]: null },
  }));
  forgetRuns(repoId);
  forgetPlan(repoId);
  focusStep(repoId, 1, 'plan');
  await loadPlan(repoId);
}

/** The views of the steps of a repo now. */
export function viewsOf(repoId: string) {
  const plan = usePlan.getState().byRepo[repoId]?.plan;
  const a = useAccess.getState().repos[repoId];
  return plan
    ? deriveSteps(plan.steps, useRuns.getState().runs[repoId] ?? [], {
        shell: a?.shell === true,
        write: a?.write === true,
      })
    : [];
}
