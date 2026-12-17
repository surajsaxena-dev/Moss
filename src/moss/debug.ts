/**
 * The debugger of Moss in the page. It keeps the runs of each repo (with the
 * debugger, a watch or a profile), their pauses, the breakpoints and the
 * watch.
 *
 * - The kernel starts the program (services/debug.ts) and pushes the events
 *   of a run only to the pages that started or attached it ("debug.event").
 *   Each event has a number, so an event that is in the kept history after an
 *   attach does not show twice.
 * - Each pause stays (the river of pauses), with its stack and the values of
 *   its frame. A pause in the river shows again on a click; two pauses side
 *   by side show the values that changed.
 * - The breakpoints, the watch and the pause on exceptions stay in this
 *   browser, for each repo. A run gets the breakpoints of its repo when it
 *   starts, and each change at once.
 * - A run starts code of the repo, so it needs the consent "shell".
 */
import { KernelCallError, kernel } from '@engine';
import { create } from 'zustand';
import { endTask, putTask } from '../kernel/tasks.ts';
import { toast } from '../ui/toast.ts';

/** "extension": a configuration of launch.json, with the debugger of an extension (launchjson.ts). */
export type DebugLanguage = 'node' | 'python' | 'go' | 'java' | 'extension';
export type RunMode = 'debug' | 'watch' | 'profile';
export type RunState = 'building' | 'starting' | 'running' | 'paused' | 'ended';
export type PauseReason = 'entry' | 'breakpoint' | 'step' | 'exception' | 'pause' | 'deadlock';
export type ThreadState = 'running' | 'paused' | 'waiting' | 'blocked' | 'ended';
export type ExceptionMode = 'none' | 'uncaught' | 'all';
export type StepAction = 'continue' | 'next' | 'stepIn' | 'stepOut' | 'pause';

export interface DebugInfo {
  id: string;
  repoId: string;
  language: DebugLanguage;
  mode: RunMode;
  /** The repo path of the file, the package folder, the module, the main class, or the name of a configuration. */
  program: string;
  /** The type of the debugger of an extension. */
  debugger?: string;
  state: RunState;
  pid: number | null;
  startedAt: string;
  endedAt: string | null;
  exitCode: number | null;
  message: string | null;
  pausedThread: number | null;
}

/** A frame: a repo path, or no file for a place outside the repo. */
export interface PageFrame {
  id: number;
  name: string;
  file: string | null;
  line: number;
  column: number;
  internal: boolean;
}

export interface DebugVariable {
  name: string;
  value: string;
  type: string | null;
  /** 0 when the value has no children. Valid until the program continues. */
  ref: number;
}

export interface DebugScope {
  name: string;
  ref: number;
  expensive: boolean;
}

export interface DebugThread {
  id: number;
  name: string;
  state: ThreadState;
  detail?: string;
}

export interface DeadlockLink {
  threadId: number;
  thread: string;
  waitsFor: string;
  heldBy: number;
  file: string | null;
  line: number;
}

export interface Deadlock {
  cycle: DeadlockLink[];
}

export interface PauseRecord {
  seq: number;
  /** The time of the pause (milliseconds since 1970). */
  at: number;
  reason: PauseReason;
  threadId: number;
  text: string | null;
  file: string | null;
  line: number;
  frames: PageFrame[];
  /** The values of the frame on top. */
  values: DebugVariable[];
  deadlock: Deadlock | null;
}

export interface Stall {
  threadId: number;
  ms: number;
  frames: PageFrame[];
  /** When the page got it (milliseconds since 1970). */
  at: number;
}

export interface FlameNode {
  name: string;
  /** A repo path, or null for a place outside the repo. */
  file: string | null;
  line: number;
  self: number;
  total: number;
  children: FlameNode[];
}

export interface Profile {
  language: DebugLanguage;
  unit: 'ms' | 'samples';
  total: number;
  samples: number;
  durationMs: number | null;
  root: FlameNode;
}

export interface FlameChange {
  name: string;
  file: string | null;
  line: number;
  before: number;
  after: number;
}

export interface RuntimeMetrics {
  loopDelayMs: { p50: number; p99: number; max: number } | null;
  loopUse: number | null;
  gcShare: number | null;
  heapMb: number | null;
  rssMb: number | null;
  threads: number | null;
  requests: number | null;
  cpuMs: number | null;
}

/** A program that Moss can run with the debugger. */
export interface DebugTarget {
  language: DebugLanguage;
  program: string;
  label: string;
  project?: string;
  /** What an extension wants to start itself: its key, and the type of its debugger. */
  wanted?: { key: string; debugger: string };
}

export interface SourceBreakpoint {
  line: number;
  condition?: string;
  logMessage?: string;
}

export interface BreakpointResult {
  /** The line of the breakpoint in the store (the line that you set). */
  line: number;
  verified: boolean;
  message?: string;
  /** The line where the debugger put it, when it moved it to the next line with code. */
  at?: number;
}

type DebugEvent =
  | { type: 'state'; info: DebugInfo }
  | { type: 'output'; stream: 'stdout' | 'stderr' | 'console'; text: string }
  | { type: 'paused'; pause: PauseRecord }
  | { type: 'resumed'; threadId: number | null }
  | { type: 'threads' }
  | { type: 'deadlock'; deadlock: Deadlock }
  | { type: 'stall'; stall: { threadId: number; ms: number; frames: PageFrame[] } }
  | { type: 'profile'; summary: { total: number; unit: Profile['unit']; samples: number } };

export interface WatchValue {
  expression: string;
  value: string | null;
  type: string | null;
  ref: number;
  error: string | null;
}

/** The output of a run that the page keeps: the last part. */
const MAX_OUTPUT = 400_000;
const MAX_STALLS = 50;
const KEY_BREAKPOINTS = 'rumi.moss.breakpoints';
const KEY_WATCH = 'rumi.moss.watch';
const KEY_EXCEPTIONS = 'rumi.moss.exceptions';

interface DebugStore {
  /** The programs of each repo, and the tools of this computer. */
  targets: Record<
    string,
    { targets: DebugTarget[]; tools: Partial<Record<DebugLanguage, boolean>> }
  >;
  runs: Record<string, DebugInfo>;
  /** The run in front for each repo (the newest, or the one that you chose). */
  front: Record<string, string | null>;
  output: Record<string, string>;
  pauses: Record<string, PauseRecord[]>;
  seq: Record<string, number>;
  /** The pause that the page shows (its seq), or null for the newest. */
  shown: Record<string, number | null>;
  /** Two pauses side by side (their seq), or null. */
  compare: Record<string, [number, number] | null>;
  stalls: Record<string, Stall[]>;
  deadlocks: Record<string, Deadlock[]>;
  /** The live stack of the paused thread, and the frame that you chose. */
  stack: Record<string, PageFrame[]>;
  frame: Record<string, number | null>;
  threads: Record<string, DebugThread[]>;
  /** The watch values at the pause in front. */
  watchValues: Record<string, WatchValue[]>;
  /** The flame tree of a run with a profile, once the page loads it. */
  profiles: Record<string, Profile>;
  /** The breakpoints of each repo, by repo path (they stay in this browser). */
  breakpoints: Record<string, Record<string, SourceBreakpoint[]>>;
  /** What the debugger says about each breakpoint of the run in front. */
  verified: Record<string, Record<string, BreakpointResult[]>>;
  /** The expressions of the watch of each repo. */
  watch: Record<string, string[]>;
  exceptions: ExceptionMode;
  /** A run that starts now, for each repo (the button waits). */
  starting: Record<string, boolean>;
  /**
   * The values of the function of the top frame at the live pause: its
   * blocks and its locals, the inner names first. Also the values at the
   * pause before. The record of a pause keeps only its first scope.
   */
  topValues: Record<string, TopValues>;
}

export interface TopValues {
  seq: number;
  values: DebugVariable[];
  before: { seq: number; values: DebugVariable[] } | null;
}

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // A private window: the value stays for this page only.
  }
}

export const useDebug = create<DebugStore>(() => ({
  targets: {},
  runs: {},
  front: {},
  output: {},
  pauses: {},
  seq: {},
  shown: {},
  compare: {},
  stalls: {},
  deadlocks: {},
  stack: {},
  frame: {},
  threads: {},
  watchValues: {},
  profiles: {},
  breakpoints: readJson<Record<string, Record<string, SourceBreakpoint[]>>>(KEY_BREAKPOINTS, {}),
  verified: {},
  watch: readJson<Record<string, string[]>>(KEY_WATCH, {}),
  exceptions: readJson<ExceptionMode>(KEY_EXCEPTIONS, 'uncaught'),
  starting: {},
  topValues: {},
}));

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The words for a state of a run, for the debug capsule. */
export function stateWords(run: DebugInfo, pause: PauseRecord | null): string {
  switch (run.state) {
    case 'building':
      return 'Building…';
    case 'starting':
      return 'Starting…';
    case 'running':
      return run.mode === 'profile'
        ? 'Running with a profile'
        : run.mode === 'watch'
          ? 'Running with a watch'
          : 'Running';
    case 'paused': {
      const at = pause?.file ? ` · ${pause.file.split('/').pop()}:${pause.line}` : '';
      const why: Record<PauseReason, string> = {
        entry: 'Paused at the start',
        breakpoint: 'Paused at a breakpoint',
        step: 'Paused after a step',
        exception: 'Paused at an exception',
        pause: 'Paused',
        deadlock: 'Paused at a deadlock',
      };
      return `${why[pause?.reason ?? 'pause']}${at}`;
    }
    case 'ended':
      return run.message
        ? run.message
        : run.exitCode === null
          ? 'Ended'
          : `Ended with exit code ${run.exitCode}`;
  }
}

/** The run in front of a repo, or null. */
export function frontRun(repoId: string, s = useDebug.getState()): DebugInfo | null {
  const id = s.front[repoId];
  return id ? (s.runs[id] ?? null) : null;
}

/** The pause that the page shows for a run: the one that you chose, or the newest. */
export function shownPause(id: string, s = useDebug.getState()): PauseRecord | null {
  const list = s.pauses[id] ?? [];
  const seq = s.shown[id];
  if (seq !== null && seq !== undefined) return list.find((p) => p.seq === seq) ?? null;
  return list.at(-1) ?? null;
}

/** True when the pause in front is the live pause of the program (not one of the river). */
export function isLivePause(id: string, s = useDebug.getState()): boolean {
  const run = s.runs[id];
  if (run?.state !== 'paused') return false;
  const list = s.pauses[id] ?? [];
  const seq = s.shown[id];
  return seq === null || seq === undefined || seq === list.at(-1)?.seq;
}

// ---------------------------------------------------------------------------
// Targets and runs

export async function loadTargets(repoId: string): Promise<void> {
  try {
    const r = await kernel.call<{
      targets: DebugTarget[];
      tools: Partial<Record<DebugLanguage, boolean>>;
    }>('debug.targets', { repoId }, 45_000);
    useDebug.setState((s) => ({ targets: { ...s.targets, [repoId]: r } }));
  } catch {
    // The targets stay unknown: the page offers the file in front.
  }
}

/** The language of a file for the debugger, or null. */
export function debugLanguageOf(path: string): DebugLanguage | null {
  if (/\.(m|c)?(j|t)sx?$/.test(path)) return 'node';
  if (/\.py$/.test(path)) return 'python';
  if (/\.go$/.test(path)) return 'go';
  if (/\.java$/.test(path)) return 'java';
  return null;
}

function _putRun(info: DebugInfo): void {
  useDebug.setState((s) => ({ runs: { ...s.runs, [info.id]: info } }));
}

function taskTitle(info: DebugInfo): string {
  const name = runName(info);
  return info.mode === 'profile'
    ? `Profile ${name}`
    : info.mode === 'watch'
      ? `Watch ${name}`
      : `Debug ${name}`;
}

export async function startRun(
  repoId: string,
  target: DebugTarget & { module?: boolean },
  mode: RunMode,
  options: { stopOnEntry?: boolean } = {},
): Promise<DebugInfo | null> {
  const s = useDebug.getState();
  useDebug.setState((x) => ({ starting: { ...x.starting, [repoId]: true } }));
  try {
    const breakpoints = mode === 'debug' ? (s.breakpoints[repoId] ?? {}) : {};
    const exceptions = mode === 'debug' ? s.exceptions : 'none';
    const r =
      target.language === 'extension'
        ? // Enigma can ask you first, in a native dialog.
          await kernel.call<{ session: DebugInfo }>(
            'ext.debug.start',
            {
              repoId,
              name: target.program,
              ...(target.wanted
                ? { wanted: target.wanted.key, debugger: target.wanted.debugger }
                : {}),
              breakpoints,
              exceptions,
            },
            10 * 60_000,
          )
        : await kernel.call<{ session: DebugInfo }>(
            'debug.start',
            {
              repoId,
              language: target.language,
              mode,
              program: target.program,
              ...(target.module ? { module: true } : {}),
              ...(target.project !== undefined ? { project: target.project } : {}),
              ...(options.stopOnEntry ? { stopOnEntry: true } : {}),
              watch: mode !== 'profile',
              breakpoints,
              exceptions,
            },
            35_000,
          );
    const info = r.session;
    useDebug.setState((x) => ({
      runs: { ...x.runs, [info.id]: info },
      front: { ...x.front, [repoId]: info.id },
      output: { ...x.output, [info.id]: '' },
      pauses: { ...x.pauses, [info.id]: [] },
      seq: { ...x.seq, [info.id]: 0 },
      shown: { ...x.shown, [info.id]: null },
      compare: { ...x.compare, [info.id]: null },
      verified: { ...x.verified, [repoId]: {} },
    }));
    lastTarget.set(repoId, { target, mode });
    putTask(
      {
        id: `debug:${info.id}`,
        kind: 'run',
        title: taskTitle(info),
        detail: 'Starting…',
        progress: null,
        state: 'running',
        repoId,
        startedAt: Date.now(),
        endedAt: null,
      },
      () => void stopRun(info.id),
    );
    return info;
  } catch (e) {
    // A "No" of yours is not an error to show.
    if (!(e instanceof KernelCallError && e.code === 'E_CONFIRM_DENIED'))
      toast(message(e), { tone: 'error' });
    return null;
  } finally {
    useDebug.setState((x) => ({ starting: { ...x.starting, [repoId]: false } }));
  }
}

/** The target and the mode of the last run of each repo, for Restart and Run Again. */
const lastTarget = new Map<string, { target: DebugTarget; mode: RunMode }>();

export function lastRunOf(repoId: string): { target: DebugTarget; mode: RunMode } | null {
  return lastTarget.get(repoId) ?? null;
}

export async function restartRun(id: string): Promise<void> {
  const run = useDebug.getState().runs[id];
  if (!run) return;
  const last = lastTarget.get(run.repoId);
  await stopRun(id);
  const target: DebugTarget = last?.target ?? {
    language: run.language,
    program: run.program,
    label: '',
  };
  await startRun(run.repoId, target, last?.mode ?? run.mode);
}

export async function stopRun(id: string): Promise<void> {
  const run = useDebug.getState().runs[id];
  if (!run || run.state === 'ended') return;
  await kernel.call('debug.stop', { repoId: run.repoId, id }).catch((e: unknown) => {
    toast(message(e), { tone: 'error' });
  });
}

export async function forgetRun(id: string): Promise<void> {
  const run = useDebug.getState().runs[id];
  if (!run) return;
  if (run.state !== 'ended') await stopRun(id);
  await kernel.call('debug.forget', { repoId: run.repoId, id }).catch(() => {});
  drop(id);
}

function drop(id: string): void {
  useDebug.setState((s) => {
    const omit = <T>(m: Record<string, T>) => {
      const next = { ...m };
      delete next[id];
      return next;
    };
    const run = s.runs[id];
    const front = { ...s.front };
    if (run && front[run.repoId] === id) {
      const other = Object.values(s.runs)
        .filter((r) => r.repoId === run.repoId && r.id !== id)
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
      front[run.repoId] = other?.id ?? null;
    }
    return {
      runs: omit(s.runs),
      front,
      output: omit(s.output),
      pauses: omit(s.pauses),
      seq: omit(s.seq),
      shown: omit(s.shown),
      compare: omit(s.compare),
      stalls: omit(s.stalls),
      deadlocks: omit(s.deadlocks),
      stack: omit(s.stack),
      frame: omit(s.frame),
      threads: omit(s.threads),
      watchValues: omit(s.watchValues),
      topValues: omit(s.topValues),
      profiles: omit(s.profiles),
    };
  });
}

export function setFront(repoId: string, id: string | null): void {
  useDebug.setState((s) => ({ front: { ...s.front, [repoId]: id } }));
}

export async function control(id: string, action: StepAction): Promise<void> {
  const run = useDebug.getState().runs[id];
  if (!run || run.state === 'ended') return;
  // A step from an older pause of the river starts at the live pause.
  useDebug.setState((s) => ({ shown: { ...s.shown, [id]: null } }));
  try {
    await kernel.call('debug.control', { repoId: run.repoId, id, action }, 25_000);
  } catch (e) {
    toast(message(e), { tone: 'error' });
  }
}

export async function sendInput(id: string, text: string): Promise<void> {
  const run = useDebug.getState().runs[id];
  if (!run) return;
  await kernel
    .call('debug.input', { repoId: run.repoId, id, text })
    .catch((e: unknown) => toast(message(e), { tone: 'error' }));
}

// ---------------------------------------------------------------------------
// The pause: stack, scopes, values, watch, threads

export function showPause(id: string, seq: number | null): void {
  useDebug.setState((s) => ({ shown: { ...s.shown, [id]: seq } }));
}

/** Two pauses side by side; null ends the comparison. */
export function comparePauses(id: string, pair: [number, number] | null): void {
  useDebug.setState((s) => ({ compare: { ...s.compare, [id]: pair } }));
}

export async function loadStack(id: string): Promise<void> {
  const s = useDebug.getState();
  const run = s.runs[id];
  if (run?.state !== 'paused' || run.pausedThread === null) return;
  try {
    const { frames } = await kernel.call<{ frames: PageFrame[] }>('debug.stack', {
      repoId: run.repoId,
      id,
      threadId: run.pausedThread,
    });
    useDebug.setState((x) => ({
      stack: { ...x.stack, [id]: frames },
      frame: { ...x.frame, [id]: frames.find((f) => !f.internal)?.id ?? frames[0]?.id ?? null },
    }));
  } catch {
    // The program continued.
  }
}

export function chooseFrame(id: string, frameId: number): void {
  useDebug.setState((s) => ({ frame: { ...s.frame, [id]: frameId } }));
  void evalWatch(id);
}

export async function loadScopes(id: string, frameId: number): Promise<DebugScope[]> {
  const run = useDebug.getState().runs[id];
  if (!run) return [];
  try {
    const { scopes } = await kernel.call<{ scopes: DebugScope[] }>('debug.scopes', {
      repoId: run.repoId,
      id,
      frameId,
    });
    return scopes;
  } catch {
    return [];
  }
}

export async function loadVariables(id: string, ref: number): Promise<DebugVariable[]> {
  const run = useDebug.getState().runs[id];
  if (!run || ref <= 0) return [];
  try {
    const { variables } = await kernel.call<{ variables: DebugVariable[] }>('debug.variables', {
      repoId: run.repoId,
      id,
      ref,
    });
    return variables;
  } catch {
    return [];
  }
}

export async function loadThreads(id: string): Promise<void> {
  const run = useDebug.getState().runs[id];
  if (!run || run.state === 'ended') return;
  try {
    const { threads } = await kernel.call<{ threads: DebugThread[] }>('debug.threads', {
      repoId: run.repoId,
      id,
    });
    useDebug.setState((s) => ({ threads: { ...s.threads, [id]: threads } }));
  } catch {
    // The program ended or continued.
  }
}

export async function findDeadlocks(id: string): Promise<Deadlock[]> {
  const run = useDebug.getState().runs[id];
  if (!run || run.state === 'ended') return [];
  try {
    const { deadlocks } = await kernel.call<{ deadlocks: Deadlock[] }>(
      'debug.deadlocks',
      { repoId: run.repoId, id },
      45_000,
    );
    useDebug.setState((s) => ({ deadlocks: { ...s.deadlocks, [id]: deadlocks } }));
    return deadlocks;
  } catch (e) {
    toast(message(e), { tone: 'error' });
    return [];
  }
}

export async function loadMetrics(id: string): Promise<RuntimeMetrics | null> {
  const run = useDebug.getState().runs[id];
  if (!run || run.state === 'ended') return null;
  try {
    const { metrics } = await kernel.call<{ metrics: RuntimeMetrics | null }>('debug.metrics', {
      repoId: run.repoId,
      id,
    });
    return metrics;
  } catch {
    return null;
  }
}

export function addWatch(repoId: string, expression: string): void {
  const expr = expression.trim();
  if (!expr) return;
  useDebug.setState((s) => {
    const list = s.watch[repoId] ?? [];
    if (list.includes(expr)) return s;
    const watch = { ...s.watch, [repoId]: [...list, expr].slice(-30) };
    writeJson(KEY_WATCH, watch);
    return { watch };
  });
  const id = useDebug.getState().front[repoId];
  if (id) void evalWatch(id);
}

export function removeWatch(repoId: string, expression: string): void {
  useDebug.setState((s) => {
    const watch = { ...s.watch, [repoId]: (s.watch[repoId] ?? []).filter((e) => e !== expression) };
    writeJson(KEY_WATCH, watch);
    return { watch };
  });
  const id = useDebug.getState().front[repoId];
  if (id) void evalWatch(id);
}

/** The values of the watch at the pause in front (live pauses only). */
export async function evalWatch(id: string): Promise<void> {
  const s = useDebug.getState();
  const run = s.runs[id];
  if (!run) return;
  const list = s.watch[run.repoId] ?? [];
  if (run.state !== 'paused' || list.length === 0) {
    useDebug.setState((x) => ({ watchValues: { ...x.watchValues, [id]: [] } }));
    return;
  }
  const frameId = s.frame[id] ?? null;
  const values = await Promise.all(
    list.map(async (expression): Promise<WatchValue> => {
      try {
        const { variable } = await kernel.call<{ variable: DebugVariable }>('debug.evaluate', {
          repoId: run.repoId,
          id,
          frameId,
          expression,
        });
        return {
          expression,
          value: variable.value,
          type: variable.type,
          ref: variable.ref,
          error: null,
        };
      } catch (e) {
        return { expression, value: null, type: null, ref: 0, error: message(e) };
      }
    }),
  );
  useDebug.setState((x) => ({ watchValues: { ...x.watchValues, [id]: values } }));
}

export async function evaluate(id: string, expression: string): Promise<DebugVariable | null> {
  const s = useDebug.getState();
  const run = s.runs[id];
  if (run?.state !== 'paused') return null;
  try {
    const { variable } = await kernel.call<{ variable: DebugVariable }>('debug.evaluate', {
      repoId: run.repoId,
      id,
      frameId: s.frame[id] ?? null,
      expression,
    });
    return variable;
  } catch (e) {
    toast(message(e), { tone: 'error' });
    return null;
  }
}

/**
 * The scopes that the views show open. These are the scopes of the function
 * of a frame: its blocks and its locals, or the module. The closures and the
 * globals stay closed.
 */
export function openScopes(scopes: readonly DebugScope[]): DebugScope[] {
  const out: DebugScope[] = [];
  for (const sc of scopes) {
    if (sc.expensive || /^(closure|global|globals)$/i.test(sc.name)) break;
    out.push(sc);
    if (/^(local|locals|module|script)$/i.test(sc.name)) break;
  }
  return out.length > 0 ? out : scopes.filter((sc) => !sc.expensive).slice(0, 1);
}

/** The values of a few scopes as one list: a name of an inner scope hides the same name further out. */
export function mergeScopeValues(lists: readonly DebugVariable[][]): DebugVariable[] {
  const seen = new Set<string>();
  const out: DebugVariable[] = [];
  for (const list of lists)
    for (const v of list) {
      if (seen.has(v.name)) continue;
      seen.add(v.name);
      out.push(v);
    }
  return out;
}

/** Read the values of the function of the top frame at a live pause (for the views and the code). */
async function loadTopValues(id: string, seq: number): Promise<void> {
  const top = useDebug.getState().stack[id]?.[0];
  if (!top) return;
  const scopes = openScopes(await loadScopes(id, top.id));
  const values = mergeScopeValues(await Promise.all(scopes.map((sc) => loadVariables(id, sc.ref))));
  if (useDebug.getState().pauses[id]?.at(-1)?.seq !== seq) return;
  useDebug.setState((x) => {
    const was = x.topValues[id];
    return {
      topValues: {
        ...x.topValues,
        [id]: { seq, values, before: was ? { seq: was.seq, values: was.values } : null },
      },
    };
  });
}

// ---------------------------------------------------------------------------
// Breakpoints and the pause on exceptions

export function breakpointsOf(
  repoId: string,
  path: string,
  s = useDebug.getState(),
): SourceBreakpoint[] {
  return s.breakpoints[repoId]?.[path] ?? [];
}

function writeBreakpoints(repoId: string, path: string, list: SourceBreakpoint[]): void {
  useDebug.setState((s) => {
    const repo = { ...(s.breakpoints[repoId] ?? {}) };
    if (list.length === 0) delete repo[path];
    else repo[path] = [...list].sort((a, b) => a.line - b.line);
    const breakpoints = { ...s.breakpoints, [repoId]: repo };
    writeJson(KEY_BREAKPOINTS, breakpoints);
    return { breakpoints };
  });
  void syncBreakpoints(repoId, path);
}

/** A breakpoint on a line: on, or off when the line has one. */
export function toggleBreakpoint(repoId: string, path: string, line: number): void {
  const list = breakpointsOf(repoId, path);
  writeBreakpoints(
    repoId,
    path,
    list.some((b) => b.line === line) ? list.filter((b) => b.line !== line) : [...list, { line }],
  );
}

/** Set or change the breakpoint of a line: a condition, or a log point (a text with {expressions}). */
export function setBreakpoint(repoId: string, path: string, bp: SourceBreakpoint): void {
  const clean: SourceBreakpoint = { line: bp.line };
  if (bp.condition?.trim()) clean.condition = bp.condition.trim();
  if (bp.logMessage?.trim()) clean.logMessage = bp.logMessage.trim();
  writeBreakpoints(repoId, path, [
    ...breakpointsOf(repoId, path).filter((b) => b.line !== bp.line),
    clean,
  ]);
}

export function removeBreakpoint(repoId: string, path: string, line: number): void {
  writeBreakpoints(
    repoId,
    path,
    breakpointsOf(repoId, path).filter((b) => b.line !== line),
  );
}

export function clearBreakpoints(repoId: string): void {
  const paths = Object.keys(useDebug.getState().breakpoints[repoId] ?? {});
  for (const p of paths) writeBreakpoints(repoId, p, []);
}

/** The lines of breakpoints move with an edit of the file (from the editor). */
export function moveBreakpoints(repoId: string, path: string, lines: Map<number, number>): void {
  const list = breakpointsOf(repoId, path);
  let changed = false;
  const next: SourceBreakpoint[] = [];
  for (const b of list) {
    const to = lines.get(b.line);
    if (to === undefined) next.push(b);
    else if (to > 0) {
      next.push({ ...b, line: to });
      changed ||= to !== b.line;
    } else changed = true;
  }
  if (!changed) return;
  // Two breakpoints on one line after the edit: the first stays.
  const byLine = new Map<number, SourceBreakpoint>();
  for (const b of next) if (!byLine.has(b.line)) byLine.set(b.line, b);
  writeBreakpoints(repoId, path, [...byLine.values()]);
}

/** Send the breakpoints of a file to the live runs of the repo with the debugger. */
async function syncBreakpoints(repoId: string, path: string): Promise<void> {
  const s = useDebug.getState();
  const list = breakpointsOf(repoId, path, s);
  const live = Object.values(s.runs).filter(
    (r) =>
      r.repoId === repoId && r.mode === 'debug' && r.state !== 'ended' && r.state !== 'building',
  );
  for (const run of live) {
    try {
      const { breakpoints } = await kernel.call<{ breakpoints: BreakpointResult[] }>(
        'debug.breakpoints',
        { repoId, id: run.id, path, breakpoints: list },
      );
      const results = resultsByLine(list, breakpoints);
      useDebug.setState((x) => ({
        verified: {
          ...x.verified,
          [repoId]: { ...(x.verified[repoId] ?? {}), [path]: results },
        },
      }));
    } catch {
      // The run ended.
    }
  }
}

/**
 * The answers of the debugger for a list of breakpoints, by the lines of the
 * list. The debugger answers in the order of the list; it can put a
 * breakpoint on the next line with code ("at").
 */
export function resultsByLine(
  list: SourceBreakpoint[],
  answers: BreakpointResult[],
): BreakpointResult[] {
  return list.map((b, i) => {
    const r = answers[i];
    if (!r) return { line: b.line, verified: false };
    return {
      line: b.line,
      verified: r.verified,
      ...(r.message ? { message: r.message } : {}),
      ...(r.verified && r.line !== b.line ? { at: r.line } : {}),
    };
  });
}

/** The runs that got all their breakpoints again at a pause, for the answers of the debugger. */
const checked = new Set<string>();

/**
 * Send the breakpoints of a repo to a run again at a pause, to get the
 * answers of the debugger. A breakpoint that is not bound gets a hollow
 * mark. The start sends them too, but it gives no answers. At the first
 * pause, all files go again. At the next pauses, only the files with a
 * breakpoint that is not bound yet go again. An example is a file that the
 * program loads later.
 */
function checkBreakpoints(info: DebugInfo): void {
  if (info.mode !== 'debug') return;
  const s = useDebug.getState();
  const first = !checked.has(info.id);
  checked.add(info.id);
  const answers = s.verified[info.repoId] ?? {};
  for (const [path, list] of Object.entries(s.breakpoints[info.repoId] ?? {})) {
    const a = answers[path];
    if (first || !a || a.length !== list.length || a.some((r) => !r.verified))
      void syncBreakpoints(info.repoId, path);
  }
}

export async function setExceptions(mode: ExceptionMode): Promise<void> {
  useDebug.setState({ exceptions: mode });
  writeJson(KEY_EXCEPTIONS, mode);
  const s = useDebug.getState();
  for (const run of Object.values(s.runs)) {
    if (run.mode !== 'debug' || run.state === 'ended' || run.state === 'building') continue;
    await kernel.call('debug.exceptions', { repoId: run.repoId, id: run.id, mode }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Profiles

export async function loadProfile(id: string): Promise<Profile | null> {
  const s = useDebug.getState();
  if (s.profiles[id]) return s.profiles[id] ?? null;
  const run = s.runs[id];
  if (!run) return null;
  try {
    const { profile } = await kernel.call<{ profile: Profile }>('debug.profile', {
      repoId: run.repoId,
      id,
    });
    useDebug.setState((x) => ({ profiles: { ...x.profiles, [id]: profile } }));
    return profile;
  } catch (e) {
    toast(message(e), { tone: 'error' });
    return null;
  }
}

export async function diffProfiles(repoId: string, a: string, b: string): Promise<FlameChange[]> {
  try {
    const { diff } = await kernel.call<{ diff: { changes: FlameChange[] } }>('debug.profile.diff', {
      repoId,
      a,
      b,
    });
    return diff.changes;
  } catch (e) {
    toast(message(e), { tone: 'error' });
    return [];
  }
}

// ---------------------------------------------------------------------------
// Events

/** Called with each new pause, so the IDE in front can show its file and line. */
const pauseListeners = new Set<(run: DebugInfo, pause: PauseRecord) => void>();

export function onPause(fn: (run: DebugInfo, pause: PauseRecord) => void): () => void {
  pauseListeners.add(fn);
  return () => pauseListeners.delete(fn);
}

function apply(id: string, seq: number, event: DebugEvent): void {
  const s = useDebug.getState();
  if (seq <= (s.seq[id] ?? 0)) return;
  const seqs = { ...s.seq, [id]: seq };
  switch (event.type) {
    case 'state': {
      const info = event.info;
      const was = s.runs[id];
      useDebug.setState((x) => ({ seq: seqs, runs: { ...x.runs, [id]: info } }));
      if (info.state === 'ended' && was?.state !== 'ended') {
        endTask(
          `debug:${id}`,
          info.exitCode === 0 || info.exitCode === null ? 'done' : 'failed',
          stateWords(info, null),
        );
        useDebug.setState((x) => ({
          stack: { ...x.stack, [id]: [] },
          threads: { ...x.threads, [id]: [] },
          watchValues: { ...x.watchValues, [id]: [] },
        }));
      } else if (info.state === 'running' || info.state === 'building') {
        putTaskDetail(id, info);
      }
      break;
    }
    case 'output': {
      const text = ((s.output[id] ?? '') + event.text).slice(-MAX_OUTPUT);
      useDebug.setState((x) => ({ seq: seqs, output: { ...x.output, [id]: text } }));
      break;
    }
    case 'paused': {
      const list = [...(s.pauses[id] ?? []), event.pause].slice(-100);
      useDebug.setState((x) => ({
        seq: seqs,
        pauses: { ...x.pauses, [id]: list },
        shown: { ...x.shown, [id]: null },
      }));
      const run = useDebug.getState().runs[id];
      if (run) {
        const at = event.pause.seq;
        void loadStack(id).then(() => {
          void evalWatch(id);
          void loadTopValues(id, at);
        });
        void loadThreads(id);
        checkBreakpoints(run);
        for (const fn of pauseListeners) fn(run, event.pause);
      }
      break;
    }
    case 'resumed':
      useDebug.setState((x) => ({
        seq: seqs,
        stack: { ...x.stack, [id]: [] },
        watchValues: { ...x.watchValues, [id]: [] },
      }));
      break;
    case 'threads': {
      useDebug.setState({ seq: seqs });
      // The threads of a pause, and of a run with the watch (their states matter there).
      const r = s.runs[id];
      if (r?.state === 'paused' || (r?.state === 'running' && r.mode === 'watch'))
        void loadThreads(id);
      break;
    }
    case 'deadlock':
      useDebug.setState((x) => ({
        seq: seqs,
        deadlocks: {
          ...x.deadlocks,
          [id]: [...(x.deadlocks[id] ?? []), event.deadlock].slice(-10),
        },
      }));
      toast('Moss found threads that wait for each other (a deadlock).', { tone: 'error' });
      void loadThreads(id);
      break;
    case 'stall':
      useDebug.setState((x) => ({
        seq: seqs,
        stalls: {
          ...x.stalls,
          [id]: [...(x.stalls[id] ?? []), { ...event.stall, at: Date.now() }].slice(-MAX_STALLS),
        },
      }));
      break;
    case 'profile':
      useDebug.setState({ seq: seqs });
      void loadProfile(id);
      break;
  }
}

function putTaskDetail(id: string, info: DebugInfo): void {
  putTask(
    {
      id: `debug:${id}`,
      kind: 'run',
      title: taskTitle(info),
      detail: stateWords(info, null),
      progress: null,
      state: 'running',
      repoId: info.repoId,
      startedAt: Date.parse(info.startedAt) || Date.now(),
      endedAt: null,
    },
    () => void stopRun(id),
  );
}

/** Show the runs of a repo again after a reload or a lock: the kernel keeps them. */
export async function attachRuns(repoId: string): Promise<void> {
  try {
    const { sessions } = await kernel.call<{ sessions: DebugInfo[] }>('debug.list', { repoId });
    for (const info of sessions) {
      // An ended run that the page still shows needs no attach (after a lock, its output is gone: attach it).
      const now = useDebug.getState();
      if (now.runs[info.id]?.state === 'ended' && now.output[info.id] !== undefined) continue;
      try {
        const r = await kernel.call<{
          session: DebugInfo;
          events: Array<{ seq: number; event: DebugEvent }>;
          seq: number;
          pauses: PauseRecord[];
        }>('debug.attach', { repoId, id: info.id });
        useDebug.setState((s) => ({
          runs: { ...s.runs, [info.id]: r.session },
          pauses: { ...s.pauses, [info.id]: r.pauses },
          seq: { ...s.seq, [info.id]: 0 },
          output: { ...s.output, [info.id]: '' },
          front: { ...s.front, [repoId]: s.front[repoId] ?? info.id },
        }));
        for (const e of r.events) if (e.event.type === 'output') apply(info.id, e.seq, e.event);
        useDebug.setState((s) => ({ seq: { ...s.seq, [info.id]: r.seq } }));
        if (r.session.state === 'paused') {
          void loadStack(info.id).then(() => evalWatch(info.id));
          void loadThreads(info.id);
        }
        if (r.session.mode === 'profile' && r.session.state === 'ended') void loadProfile(info.id);
      } catch {
        // Another page keeps it, or it ended.
      }
    }
  } catch {
    // No consent "shell" now: no runs to show.
  }
}

kernel.onEvent((e) => {
  if (e.event !== 'debug.event') return;
  const d = e.data as { id?: string; seq?: number; event?: DebugEvent };
  if (!d.id || typeof d.seq !== 'number' || !d.event) return;
  if (!useDebug.getState().runs[d.id] && d.event.type !== 'state') return;
  apply(d.id, d.seq, d.event);
});

kernel.onState((st) => {
  if (st === 'online') {
    const repos = new Set(Object.values(useDebug.getState().runs).map((r) => r.repoId));
    for (const repoId of repos) void attachRuns(repoId);
  } else if (st === 'closed') {
    useDebug.setState({
      runs: {},
      front: {},
      output: {},
      pauses: {},
      seq: {},
      shown: {},
      compare: {},
      stalls: {},
      deadlocks: {},
      stack: {},
      frame: {},
      threads: {},
      watchValues: {},
      profiles: {},
      verified: {},
      starting: {},
      topValues: {},
    });
  }
});

/** The values that changed between two pauses: [name, before, after]. */
export function changedValues(
  a: PauseRecord,
  b: PauseRecord,
): Array<[string, string | null, string | null]> {
  const before = new Map(a.values.map((v) => [v.name, v.value]));
  const after = new Map(b.values.map((v) => [v.name, v.value]));
  const out: Array<[string, string | null, string | null]> = [];
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    const x = before.get(name) ?? null;
    const y = after.get(name) ?? null;
    if (x !== y) out.push([name, x, y]);
  }
  return out;
}

/** "A-17": a short name of a pause for the river (the n-th pause of the run). */
export function pauseName(id: string, seq: number, s = useDebug.getState()): string {
  const list = s.pauses[id] ?? [];
  const i = list.findIndex((p) => p.seq === seq);
  return `#${i < 0 ? '?' : i + 1}`;
}

export { MAX_OUTPUT };

// ---------------------------------------------------------------------------
// The choices of the debug views (they stay for this page only)

export const useDebugUi = create<{
  /** The mode of the start area of each repo. */
  mode: Record<string, RunMode>;
  /** The program of the start area of each repo ("language:program"), or none for the file in front. */
  program: Record<string, string>;
  /** What the Debug panel shows: the output of the run, or the flame view of its profile. */
  panelView: 'output' | 'flame';
}>(() => ({ mode: {}, program: {}, panelView: 'output' }));

export function setStartMode(repoId: string, mode: RunMode): void {
  useDebugUi.setState((s) => ({ mode: { ...s.mode, [repoId]: mode } }));
}

/** A line that you sent to the program shows in its output too, after "› ". */
export function echoInput(id: string, text: string): void {
  useDebug.setState((s) => {
    const before = s.output[id] ?? '';
    const gap = before && !before.endsWith('\n') ? '\n' : '';
    return { output: { ...s.output, [id]: `${before}${gap}› ${text}\n`.slice(-MAX_OUTPUT) } };
  });
}

// ---------------------------------------------------------------------------
// Pure parts of the views (test/debug.test.ts checks them)

/** A frame of the stack, or a group of frames of the runtime that the view folds into one row. */
export type StackItem =
  | { kind: 'frame'; frame: PageFrame; index: number }
  | { kind: 'fold'; frames: PageFrame[]; index: number };

/**
 * The frames of a stack for the view: two or more internal frames in a row
 * fold into one row. The top frame never folds: it is where the program waits.
 */
export function foldFrames(frames: PageFrame[]): StackItem[] {
  const out: StackItem[] = [];
  let run: PageFrame[] = [];
  let start = 0;
  const flush = () => {
    if (run.length === 1) out.push({ kind: 'frame', frame: run[0] as PageFrame, index: start });
    else if (run.length > 1) out.push({ kind: 'fold', frames: run, index: start });
    run = [];
  };
  frames.forEach((f, i) => {
    if (f.internal && i > 0) {
      if (run.length === 0) start = i;
      run.push(f);
      return;
    }
    flush();
    out.push({ kind: 'frame', frame: f, index: i });
  });
  flush();
  return out;
}

export type ValueKind = 'string' | 'number' | 'boolean' | 'empty' | 'function' | 'object' | 'other';

/** What a value text is (a string, a number, …), for its color in the views. */
export function valueKind(value: string, type: string | null = null): ValueKind {
  const v = value.trim();
  const t = (type ?? '').toLowerCase();
  if (/^(undefined|null|none|nil|<nil>|uninitialized|<uninitialized>)$/i.test(v)) return 'empty';
  if (/^(true|false)$/i.test(v) || t === 'boolean' || t === 'bool') return 'boolean';
  if (/^-?(\d[\d_]*\.?\d*(e[+-]?\d+)?|\.\d+|0x[\da-f]+|NaN|-?Infinity)n?$/i.test(v))
    return 'number';
  if (/^(['"`]).*\1$/s.test(v) || /^[rbuf]?['"]/.test(v)) return 'string';
  if (/^(ƒ|function\b|async\b|class\b|<function|<bound method|<built-in|func\()/.test(v))
    return 'function';
  if (/^[[{(<]/.test(v) || /^[A-Z][\w$.]*\s*[({[]/.test(v)) return 'object';
  return 'other';
}

/**
 * The values of a pause that changed since the pause before it: name to the
 * value before. Only when both pauses are in the same function (its name and
 * its file), so a name of another function does not count.
 */
export function changedSince(
  list: PauseRecord[],
  seq: number,
  top: TopValues | null = null,
): Map<string, string> {
  const out = new Map<string, string>();
  const i = list.findIndex((p) => p.seq === seq);
  const now = list[i];
  const before = i > 0 ? list[i - 1] : undefined;
  if (!now || !before) return out;
  const a = now.frames[0];
  const b = before.frames[0];
  if (!a || !b || a.name !== b.name || a.file !== b.file) return out;
  const compare = (was: DebugVariable[], is: DebugVariable[]) => {
    const old = new Map(was.map((v) => [v.name, v.value]));
    for (const v of is) {
      const value = old.get(v.name);
      if (value !== undefined && value !== v.value) out.set(v.name, value);
    }
  };
  compare(before.values, now.values);
  // The values of the whole function, when the store has them for both pauses.
  if (top && top.seq === seq && top.before?.seq === before.seq)
    compare(top.before.values, top.values);
  return out;
}

/** The label of a pause on the river: "line 14", or "error" and "deadlock" for a problem. */
export function pauseLabel(p: PauseRecord): string {
  if (p.reason === 'exception') return 'error';
  if (p.reason === 'deadlock') return 'deadlock';
  return p.line > 0 ? `line ${p.line}` : 'paused';
}

/** True for a pause that is a problem: an exception or a deadlock. */
export function isProblem(p: PauseRecord): boolean {
  return p.reason === 'exception' || p.reason === 'deadlock';
}

/** What a breakpoint does, in a few words: "always", "if x > 3", "log: order {id}". */
export function breakpointText(b: SourceBreakpoint): string {
  if (b.logMessage) return `log: ${b.logMessage}`;
  if (b.condition) return `if ${b.condition}`;
  return 'always';
}

/** The name of a file in a path: "api/server.ts" gives "server.ts". */
export function baseName(path: string): string {
  return path.split('/').pop() ?? path;
}

/** The name of a run: its file, or the name of its configuration. */
export const runName = (run: Pick<DebugInfo, 'language' | 'program'>): string =>
  run.language === 'extension' ? run.program : baseName(run.program);

/** "server.ts:14" for a place in a file, or the name of the runtime for a place outside the repo. */
export function placeText(
  file: string | null,
  line: number,
  language: DebugLanguage | null = null,
): string {
  if (!file) return language === 'node' ? 'node:internal' : 'outside the repo';
  return line > 0 ? `${baseName(file)}:${line}` : baseName(file);
}

/** A deadlock as words: "worker-1 waits for lock a, held by worker-2; …". */
export function deadlockText(d: Deadlock): string {
  const names = new Map(d.cycle.map((l) => [l.threadId, l.thread]));
  return d.cycle
    .map(
      (l) =>
        `${l.thread} waits for ${l.waitsFor}, held by ${names.get(l.heldBy) ?? `thread ${l.heldBy}`}`,
    )
    .join('; ');
}

/** "1.2 s" or "840 ms". */
export function msText(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(ms >= 10_000 ? 0 : 1)} s`;
  return `${Math.round(ms)} ms`;
}

/**
 * Items with a key that is unique in the list. The key is the key of the
 * item, with a count when two items have the same key (for example, two
 * scopes "Block").
 */
export function keyedBy<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
): Array<{ item: T; key: string }> {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const k = keyOf(item);
    const n = (seen.get(k) ?? 0) + 1;
    seen.set(k, n);
    return { item, key: n === 1 ? k : `${k}#${n}` };
  });
}

/** The runs of a repo, the newest first. */
export function runsOfRepo(runs: Record<string, DebugInfo>, repoId: string): DebugInfo[] {
  return Object.values(runs)
    .filter((r) => r.repoId === repoId)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}
