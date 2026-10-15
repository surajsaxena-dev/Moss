/**
 * The dev checks of Moss in the page: the test lanes (the runners, the test
 * runs and each test over the last runs), the test impact of your change, the
 * commit guard, the env doctor and the Java model of Gusto.
 *
 * - The kernel runs the tests (services/dev.ts) and pushes their output and
 *   their result only to the page that started them ("dev.tests.event").
 * - The lanes keep the last 8 results of each test in this browser, so a
 *   flaky test shows at once.
 * - A test run starts code of the repo, so it needs the consent "shell".
 */
import { kernel } from '@rumi/app-sdk';
import { create } from 'zustand';
import { endTask, putTask } from '../kernel/tasks.ts';
import { toast } from '../ui/toast.ts';

export type TestRunner =
  | 'vitest'
  | 'jest'
  | 'node-test'
  | 'pytest'
  | 'go-test'
  | 'gradle'
  | 'maven';
export type TestState = 'passed' | 'failed' | 'skipped' | 'error';

export interface DetectedRunner {
  runner: TestRunner;
  dir: string;
  wrapper?: boolean;
  packageManager?: string;
}

/** A runner and the test files that it runs. */
export type RunnerGroup = DetectedRunner & { tests: string[] };

export interface TestCase {
  name: string;
  suite: string;
  file: string | null;
  line: number;
  state: TestState;
  ms: number;
  message: string | null;
}

export interface TestResult {
  runner: TestRunner;
  cases: TestCase[];
  passed: number;
  failed: number;
  skipped: number;
  ms: number;
}

export interface TestRunInfo {
  id: string;
  repoId: string;
  runner: TestRunner;
  dir: string;
  tests: number | 'all';
  state: 'running' | 'ended';
  startedAt: string;
  endedAt: string | null;
  exitCode: number | null;
  message: string | null;
  passed: number;
  failed: number;
  skipped: number;
}

export interface Impact {
  changed: string[];
  tests: string[];
  why: Record<string, string[]>;
  total: number;
}

export interface GuardFinding {
  kind:
    | 'secret'
    | 'secret-file'
    | 'large-file'
    | 'debug-print'
    | 'conflict-marker'
    | 'focused-test'
    | 'failing-test';
  severity: 'block' | 'warn';
  file: string;
  line: number;
  detail: string;
}

export interface GuardReport {
  findings: GuardFinding[];
  ok: boolean;
}

export interface EnvCheck {
  requirement: { tool: string; range: string | null; file: string; line: number; why: string };
  found: { tool: string; version: string | null; program: string } | null;
  state: 'ok' | 'missing' | 'wrong-version' | 'unknown';
  detail: string;
  fix: string | null;
}

export interface EnvNote {
  kind: 'venv' | 'dependencies' | 'env-file' | 'database' | 'docker';
  state: 'ok' | 'missing';
  title: string;
  detail: string;
  fix: string | null;
}

export interface EnvReport {
  checks: EnvCheck[];
  notes: EnvNote[];
}

export interface JavaMain {
  className: string;
  file: string;
  line: number;
  spring: boolean;
}

export interface JavaTestClass {
  className: string;
  file: string;
  methods: Array<{ name: string; line: number }>;
}

export interface JavaProject {
  dir: string;
  build: 'gradle' | 'maven' | 'none';
  wrapper: boolean;
  sourceRoots: string[];
  testRoots: string[];
  mains: JavaMain[];
  testClasses: JavaTestClass[];
  javaRelease: string | null;
  tasks: Array<{ id: string; label: string; mainClass?: string }>;
}

/** One test over the last runs: the newest last. */
export interface Lane {
  key: string;
  name: string;
  suite: string;
  file: string | null;
  line: number;
  runs: Array<{ state: TestState; ms: number; at: number }>;
  message: string | null;
  /** The runner and its folder of the last run. Lanes of older pages do not have them. */
  runner?: TestRunner;
  dir?: string;
}

type TestEvent =
  | { type: 'state'; info: TestRunInfo }
  | { type: 'output'; text: string }
  | { type: 'result'; run: TestResult };

const MAX_OUTPUT = 400_000;
/** The runs that a lane keeps. */
export const LANE_RUNS = 8;
const MAX_LANES = 2000;
const KEY_LANES = 'rumi.moss.lanes';

interface DevStore {
  runners: Record<
    string,
    {
      runners: DetectedRunner[];
      groups: Array<DetectedRunner & { tests: string[] }>;
      total: number;
    }
  >;
  runs: Record<string, TestRunInfo>;
  /** The test run in front for each repo. */
  front: Record<string, string | null>;
  output: Record<string, string>;
  seq: Record<string, number>;
  results: Record<string, TestResult>;
  /** The lanes of each repo, by key ("suite > name"). */
  lanes: Record<string, Record<string, Lane>>;
  impact: Record<string, Impact | null>;
  impactLoading: Record<string, boolean>;
  env: Record<string, EnvReport | null>;
  envLoading: Record<string, boolean>;
  java: Record<string, JavaProject[] | null>;
  /** The runner that the test lanes show for each repo (groupKey), when you chose one. */
  picked: Record<string, string>;
}

function readLanes(): Record<string, Record<string, Lane>> {
  try {
    const raw = localStorage.getItem(KEY_LANES);
    const lanes = raw ? (JSON.parse(raw) as Record<string, Record<string, Lane>>) : {};
    // An older page kept the failure texts: they go away.
    for (const repo of Object.values(lanes))
      for (const lane of Object.values(repo)) lane.message = null;
    return lanes;
  } catch {
    return {};
  }
}

/**
 * The lanes stay in this browser with the states and the times of the runs
 * only. A failure text can hold a value of the program (for example a key
 * from a .env file), so it stays in the memory of the page and never goes to
 * the storage of the browser.
 */
function writeLanes(lanes: Record<string, Record<string, Lane>>): void {
  try {
    const kept: Record<string, Record<string, Lane>> = {};
    for (const [repoId, repo] of Object.entries(lanes)) {
      kept[repoId] = {};
      for (const [key, lane] of Object.entries(repo))
        kept[repoId][key] = { ...lane, message: null };
    }
    localStorage.setItem(KEY_LANES, JSON.stringify(kept));
  } catch {
    // A private window or a full store: the lanes stay for this page.
  }
}

export const useDev = create<DevStore>(() => ({
  runners: {},
  runs: {},
  front: {},
  output: {},
  seq: {},
  results: {},
  lanes: readLanes(),
  impact: {},
  impactLoading: {},
  env: {},
  envLoading: {},
  java: {},
  picked: {},
}));

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The key of a test in its lanes. */
export const laneKey = (c: { suite: string; name: string }) => `${c.suite} > ${c.name}`;

/** True when a lane both passed and failed in its last runs. */
export function isFlaky(lane: Lane): boolean {
  const states = new Set(lane.runs.map((r) => (r.state === 'error' ? 'failed' : r.state)));
  return states.has('passed') && states.has('failed');
}

export const RUNNER_NAMES: Record<TestRunner, string> = {
  vitest: 'Vitest',
  jest: 'Jest',
  'node-test': 'node --test',
  pytest: 'pytest',
  'go-test': 'go test',
  gradle: 'Gradle',
  maven: 'Maven',
};

// ---------------------------------------------------------------------------
// The test lanes in the panel. These functions are pure.

/** The key of a runner and its folder: "node-test:" or "maven:server". */
export const groupKey = (g: { runner: TestRunner; dir: string }) => `${g.runner}:${g.dir}`;

/** The name of a runner and its folder: "Maven · server", or only the runner for the root folder. */
export const groupName = (g: { runner: TestRunner; dir: string }) =>
  g.dir ? `${RUNNER_NAMES[g.runner]} · ${g.dir}` : RUNNER_NAMES[g.runner];

const isFailure = (state: TestState) => state === 'failed' || state === 'error';

/** The runner group of a lane: the runner of its last run, or the group that runs its file. */
export function groupOfLane<G extends RunnerGroup>(lane: Lane, groups: readonly G[]): G | null {
  if (lane.runner !== undefined) {
    const g = groups.find((x) => x.runner === lane.runner && x.dir === (lane.dir ?? ''));
    if (g) return g;
  }
  const file = lane.file;
  return file === null ? null : (groups.find((x) => x.tests.includes(file)) ?? null);
}

/** The lanes of one runner group. A lane of no known group shows with the first group. */
export function lanesOfGroup<G extends RunnerGroup>(
  lanes: Readonly<Record<string, Lane>> | undefined,
  group: G | null,
  groups: readonly G[],
): Lane[] {
  if (!lanes || !group) return [];
  const want = groupKey(group);
  const first = groups[0] ? groupKey(groups[0]) : null;
  // One map from a file to its group, so many lanes stay fast.
  const byFile = new Map<string, string>();
  for (const g of groups) for (const t of g.tests) if (!byFile.has(t)) byFile.set(t, groupKey(g));
  return Object.values(lanes).filter((l) => {
    let key: string | null = null;
    if (l.runner !== undefined) {
      const g = groups.find((x) => x.runner === l.runner && x.dir === (l.dir ?? ''));
      if (g) key = groupKey(g);
    }
    if (key === null && l.file !== null) key = byFile.get(l.file) ?? null;
    return (key ?? first) === want;
  });
}

/** What a lane shows first: it failed in its last run, it is flaky, it was skipped, or it passed. */
export type LaneTone = 'failed' | 'flaky' | 'skipped' | 'passed';

export function laneTone(lane: Lane): LaneTone {
  const last = lane.runs.at(-1);
  if (last && isFailure(last.state)) return 'failed';
  if (isFlaky(lane)) return 'flaky';
  return last?.state === 'skipped' ? 'skipped' : 'passed';
}

const TONE_RANK: Record<LaneTone, number> = { failed: 0, flaky: 1, skipped: 2, passed: 2 };

/** The lanes in the order of the panel: failed first, then flaky, then the others, by name. */
export function orderLanes(lanes: readonly Lane[]): Lane[] {
  const rank = new Map(lanes.map((l) => [l, TONE_RANK[laneTone(l)]]));
  return [...lanes].sort(
    (a, b) =>
      (rank.get(a) ?? 2) - (rank.get(b) ?? 2) ||
      a.name.localeCompare(b.name) ||
      a.suite.localeCompare(b.suite),
  );
}

export interface LaneCounts {
  tests: number;
  failed: number;
  flaky: number;
  skipped: number;
  /** The time of the last run of each test, added up. */
  ms: number;
  /** The most runs that one lane has (8 at most). */
  runs: number;
}

export function laneCounts(lanes: readonly Lane[]): LaneCounts {
  const c: LaneCounts = { tests: lanes.length, failed: 0, flaky: 0, skipped: 0, ms: 0, runs: 0 };
  for (const l of lanes) {
    const tone = laneTone(l);
    if (tone === 'failed') c.failed++;
    else if (tone === 'flaky') c.flaky++;
    else if (tone === 'skipped') c.skipped++;
    c.ms += l.runs.at(-1)?.ms ?? 0;
    c.runs = Math.max(c.runs, l.runs.length);
  }
  return c;
}

/** A time for people: "0.4 ms" is "<1 ms", then "12 ms", "2.4 s", "14 s", "2 min 5 s". */
export function formatMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0 ms';
  if (ms < 1) return '<1 ms';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)} s`;
  if (ms < 60_000) return `${Math.round(ms / 1000)} s`;
  const min = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return s ? `${min} min ${s} s` : `${min} min`;
}

/** The words of the head of the test lanes: "Gradle · 22 tests · 1 failed · 2.4 s · the last 8 runs". */
export function headWords(runner: string, c: LaneCounts): string {
  const parts = runner ? [runner] : [];
  parts.push(`${c.tests} ${c.tests === 1 ? 'test' : 'tests'}`);
  if (c.tests > 0) {
    parts.push(c.failed ? `${c.failed} failed` : 'all passed');
    if (c.flaky) parts.push(`${c.flaky} flaky`);
    if (c.skipped) parts.push(`${c.skipped} skipped`);
    parts.push(formatMs(c.ms), c.runs <= 1 ? 'one run' : `the last ${c.runs} runs`);
  }
  return parts.join(' · ');
}

/** The badge of a flaky lane: "flaky · 2 of 8" (the failed runs of the runs). */
export function flakyWords(lane: Lane): string {
  const failed = lane.runs.filter((r) => isFailure(r.state)).length;
  return `flaky · ${failed} of ${lane.runs.length}`;
}

/** Names of errors that tell nothing more than "the test failed". */
const PLAIN_ERROR =
  /^\[?(?:[\w$]+\.)*(?:Error|AssertionError|AssertionFailedError|ComparisonFailure|AssertionFailure)(?: \[[A-Z_]+\])?:\s*/;

/**
 * The line of a failure for the row of its lane: "Expected values to be
 * strictly equal: 1099 !== 1098". It skips the names of plain errors, the
 * lines of the runners, and it joins a line that ends with ":" to the next
 * line. pytest marks its error lines with "E".
 */
export function failureLine(message: string | null, max = 160): string {
  if (!message) return '';
  const lines = message.split('\n').map((l) => l.trim());
  let at = lines.findIndex((l) => /^E\s+\S/.test(l));
  if (at < 0) at = lines.findIndex((l) => l !== '' && !/^(?:===|---) /.test(l) && !/^at /.test(l));
  if (at < 0) return '';
  let line = (lines[at] as string).replace(/^E\s+/, '');
  for (let i = 0; i < 3 && PLAIN_ERROR.test(line); i++) line = line.replace(PLAIN_ERROR, '');
  line = line
    .replace(/^[\w./\\-]+\.go:\d+:\s*/, '')
    .replace(/\]?\s*\{$/, '')
    .trim();
  if (line.endsWith(':')) {
    const next = lines.slice(at + 1).find((l) => l !== '');
    if (next && !/^at /.test(next) && !/^E\s/.test(next)) line = `${line} ${next}`;
  }
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** The progress line of a run: "Running · node --test · 3 files". */
export function runningWords(run: Pick<TestRunInfo, 'runner' | 'dir' | 'tests'>): string {
  const what =
    run.tests === 'all' ? 'all tests' : `${run.tests} ${run.tests === 1 ? 'file' : 'files'}`;
  return `Running · ${groupName(run)} · ${what}`;
}

/**
 * The words of the impact chip: "Your change reaches 5 tests" (the tests of
 * the lanes in the files that it reaches), or "… 2 test files" before the
 * first run. Null when nothing changed.
 */
export function reachWords(impact: Impact | null, lanes: readonly Lane[]): string | null {
  if (!impact || impact.changed.length === 0) return null;
  const files = new Set(impact.tests);
  if (files.size === 0) return 'Your change reaches no test';
  const tests = lanes.filter((l) => l.file !== null && files.has(l.file)).length;
  if (tests > 0) return `Your change reaches ${tests} ${tests === 1 ? 'test' : 'tests'}`;
  return `Your change reaches ${files.size} test ${files.size === 1 ? 'file' : 'files'}`;
}

/** The words of the dots of a lane, for a screen reader: "The last 8 runs: 6 passed, 2 failed. The newest failed." */
export function laneDotsWords(runs: Lane['runs']): string {
  if (runs.length === 0) return 'No runs yet.';
  const passed = runs.filter((r) => r.state === 'passed').length;
  const failed = runs.filter((r) => isFailure(r.state)).length;
  const skipped = runs.length - passed - failed;
  const parts = [`${passed} passed`];
  if (failed) parts.push(`${failed} failed`);
  if (skipped) parts.push(`${skipped} skipped`);
  const last = runs[runs.length - 1]?.state;
  const now = last === 'passed' ? 'passed' : last === 'skipped' ? 'was skipped' : 'failed';
  const head = runs.length === 1 ? 'One run' : `The last ${runs.length} runs`;
  return `${head}: ${parts.join(', ')}. The newest ${now}.`;
}

// ---------------------------------------------------------------------------
// Runners and runs

export async function loadRunners(repoId: string): Promise<void> {
  try {
    const r = await kernel.call<DevStore['runners'][string]>('dev.tests', { repoId }, 65_000);
    useDev.setState((s) => ({ runners: { ...s.runners, [repoId]: r } }));
  } catch {
    // The runners stay unknown.
  }
}

export async function loadImpact(repoId: string): Promise<Impact | null> {
  useDev.setState((s) => ({ impactLoading: { ...s.impactLoading, [repoId]: true } }));
  try {
    const { impact } = await kernel.call<{ impact: Impact }>('dev.impact', { repoId }, 95_000);
    useDev.setState((s) => ({ impact: { ...s.impact, [repoId]: impact } }));
    return impact;
  } catch {
    return null;
  } finally {
    useDev.setState((s) => ({ impactLoading: { ...s.impactLoading, [repoId]: false } }));
  }
}

/** The runner that runs a test file: the deepest folder that holds it (as the kernel groups them). */
export function runnerOf(repoId: string, file: string): DetectedRunner | null {
  const groups = useDev.getState().runners[repoId]?.groups ?? [];
  return groups.find((g) => g.tests.includes(file)) ?? null;
}

/**
 * Run tests. `tests` are repo paths of test files, or "all" for a runner.
 * Files of more runners start one run for each runner, one after the other.
 */
export async function runTests(
  repoId: string,
  runner: DetectedRunner,
  tests: string[] | 'all',
): Promise<TestRunInfo | null> {
  try {
    const { run } = await kernel.call<{ run: TestRunInfo }>(
      'dev.tests.run',
      { repoId, runner: runner.runner, dir: runner.dir, tests },
      65_000,
    );
    useDev.setState((s) => ({
      runs: { ...s.runs, [run.id]: run },
      front: { ...s.front, [repoId]: run.id },
      output: { ...s.output, [run.id]: '' },
      seq: { ...s.seq, [run.id]: 0 },
    }));
    putTask(
      {
        id: `tests:${run.id}`,
        kind: 'run',
        title: `Tests · ${RUNNER_NAMES[run.runner]}`,
        detail:
          run.tests === 'all' ? 'All tests' : `${run.tests} test file${run.tests === 1 ? '' : 's'}`,
        progress: null,
        state: 'running',
        repoId,
        startedAt: Date.now(),
        endedAt: null,
      },
      () => void stopTests(run.id),
    );
    return run;
  } catch (e) {
    toast(message(e), { tone: 'error' });
    return null;
  }
}

/** Run test files of any runners: one run for each runner. */
export async function runTestFiles(repoId: string, files: string[]): Promise<void> {
  if (!useDev.getState().runners[repoId]) await loadRunners(repoId);
  const byRunner = new Map<DetectedRunner, string[]>();
  for (const f of files) {
    const r = runnerOf(repoId, f);
    if (!r) continue;
    byRunner.set(r, [...(byRunner.get(r) ?? []), f]);
  }
  if (byRunner.size === 0) {
    toast('Moss found no test runner for these files.', { tone: 'error' });
    return;
  }
  for (const [runner, list] of byRunner) {
    const run = await runTests(repoId, runner, list);
    if (!run) return;
    await untilEnded(run.id);
  }
}

/** Run the tests that failed in the last run of the repo. */
export async function runFailed(repoId: string): Promise<void> {
  const lanes = Object.values(useDev.getState().lanes[repoId] ?? {});
  const files = [
    ...new Set(
      lanes
        .filter((l) => {
          const last = l.runs.at(-1);
          return last && (last.state === 'failed' || last.state === 'error') && l.file;
        })
        .map((l) => l.file as string),
    ),
  ];
  if (files.length === 0) {
    toast('No test failed in the last run.');
    return;
  }
  await runTestFiles(repoId, files);
}

function untilEnded(id: string): Promise<void> {
  return new Promise((resolve) => {
    const check = () => useDev.getState().runs[id]?.state !== 'running';
    if (check()) {
      resolve();
      return;
    }
    const off = useDev.subscribe(() => {
      if (check()) {
        off();
        resolve();
      }
    });
  });
}

export async function stopTests(id: string): Promise<void> {
  const run = useDev.getState().runs[id];
  if (!run || run.state === 'ended') return;
  await kernel.call('dev.tests.stop', { repoId: run.repoId, id }).catch((e: unknown) => {
    toast(message(e), { tone: 'error' });
  });
}

/** Clear the lanes of a repo (the results that this browser keeps). */
export function clearLanes(repoId: string): void {
  useDev.setState((s) => {
    const lanes = { ...s.lanes, [repoId]: {} };
    writeLanes(lanes);
    return { lanes };
  });
}

/** Show the lanes of this runner for the repo. */
export function pickRunner(repoId: string, key: string): void {
  useDev.setState((s) => ({ picked: { ...s.picked, [repoId]: key } }));
}

/** The runner group that the lanes show: the one that you chose, or the first one. */
export function pickedGroup(repoId: string): RunnerGroup | null {
  const s = useDev.getState();
  const groups = s.runners[repoId]?.groups ?? [];
  const key = s.picked[repoId];
  return groups.find((g) => groupKey(g) === key) ?? groups[0] ?? null;
}

/** Run all the tests of the runner that the lanes show. */
export async function runAll(repoId: string): Promise<void> {
  if (!useDev.getState().runners[repoId]) await loadRunners(repoId);
  const group = pickedGroup(repoId);
  if (!group) {
    toast('Moss found no test runner in this repo.', { tone: 'error' });
    return;
  }
  pickRunner(repoId, groupKey(group));
  await runTests(repoId, group, 'all');
}

/**
 * Run the tests of one runner that failed in their last run. A failed test
 * with no file runs all the tests of the runner.
 */
export async function runFailedOf(repoId: string, group: RunnerGroup): Promise<void> {
  const groups = useDev.getState().runners[repoId]?.groups ?? [group];
  const failed = lanesOfGroup(useDev.getState().lanes[repoId], group, groups).filter(
    (l) => laneTone(l) === 'failed',
  );
  if (failed.length === 0) {
    toast('No test failed in the last run.');
    return;
  }
  const files = failed.map((l) => l.file);
  const known = [...new Set(files.filter((f): f is string => f !== null))];
  pickRunner(repoId, groupKey(group));
  await runTests(repoId, group, files.includes(null) || known.length === 0 ? 'all' : known);
}

/**
 * Show the test runs of a repo again after the page loads: the runs that go
 * on, and the last run. The lanes do not change: they have the results.
 */
export async function attachTests(repoId: string): Promise<void> {
  let runs: TestRunInfo[];
  try {
    ({ runs } = await kernel.call<{ runs: TestRunInfo[] }>('dev.tests.list', { repoId }));
  } catch {
    return;
  }
  const sorted = [...runs].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const last = sorted.at(-1);
  for (const info of sorted) {
    if (info.state !== 'running' && info.id !== last?.id) continue;
    if (useDev.getState().runs[info.id]) continue;
    try {
      const r = await kernel.call<{
        run: TestRunInfo;
        events: Array<{ seq: number; event: TestEvent }>;
        seq: number;
        result: TestResult | null;
      }>('dev.tests.attach', { repoId, id: info.id });
      useDev.setState((s) => {
        const now = s.front[repoId] ? s.runs[s.front[repoId] as string] : undefined;
        const newer = !now || now.startedAt <= r.run.startedAt;
        return {
          runs: { ...s.runs, [info.id]: r.run },
          output: { ...s.output, [info.id]: '' },
          seq: { ...s.seq, [info.id]: 0 },
          ...(newer ? { front: { ...s.front, [repoId]: info.id } } : {}),
          ...(r.result ? { results: { ...s.results, [info.id]: r.result } } : {}),
        };
      });
      for (const e of r.events) if (e.event.type === 'output') apply(info.id, e.seq, e.event);
      useDev.setState((s) => ({ seq: { ...s.seq, [info.id]: r.seq } }));
    } catch {
      // Another page keeps it, or the consent ended.
    }
  }
}

function addResult(repoId: string, result: TestResult, dir: string): void {
  useDev.setState((s) => {
    const repo = { ...(s.lanes[repoId] ?? {}) };
    const at = Date.now();
    for (const c of result.cases) {
      const key = laneKey(c);
      const old = repo[key];
      repo[key] = {
        key,
        name: c.name,
        suite: c.suite,
        file: c.file ?? old?.file ?? null,
        line: c.line || old?.line || 0,
        runs: [...(old?.runs ?? []), { state: c.state, ms: c.ms, at }].slice(-LANE_RUNS),
        message: c.state === 'failed' || c.state === 'error' ? c.message : null,
        runner: result.runner,
        dir,
      };
    }
    // Keep the newest lanes when there are too many.
    const keys = Object.keys(repo);
    if (keys.length > MAX_LANES) {
      const sorted = keys.sort(
        (a, b) => (repo[b]?.runs.at(-1)?.at ?? 0) - (repo[a]?.runs.at(-1)?.at ?? 0),
      );
      for (const k of sorted.slice(MAX_LANES)) delete repo[k];
    }
    const lanes = { ...s.lanes, [repoId]: repo };
    writeLanes(lanes);
    return { lanes };
  });
}

function apply(id: string, seq: number, event: TestEvent): void {
  const s = useDev.getState();
  if (seq <= (s.seq[id] ?? 0)) return;
  const seqs = { ...s.seq, [id]: seq };
  switch (event.type) {
    case 'state': {
      const info = event.info;
      const was = s.runs[id];
      useDev.setState((x) => ({ seq: seqs, runs: { ...x.runs, [id]: info } }));
      if (info.state === 'ended' && was?.state !== 'ended') {
        const failed = info.failed > 0 || (info.exitCode !== 0 && info.exitCode !== null);
        const words = info.message
          ? info.message
          : `${info.passed} passed${info.failed ? ` · ${info.failed} failed` : ''}${info.skipped ? ` · ${info.skipped} skipped` : ''}`;
        endTask(`tests:${id}`, failed ? 'failed' : 'done', words);
      }
      break;
    }
    case 'output': {
      const text = ((s.output[id] ?? '') + event.text).slice(-MAX_OUTPUT);
      useDev.setState((x) => ({ seq: seqs, output: { ...x.output, [id]: text } }));
      break;
    }
    case 'result': {
      useDev.setState((x) => ({ seq: seqs, results: { ...x.results, [id]: event.run } }));
      const run = s.runs[id];
      if (run) addResult(run.repoId, event.run, run.dir);
      break;
    }
  }
}

kernel.onEvent((e) => {
  if (e.event !== 'dev.tests.event') return;
  const d = e.data as { id?: string; seq?: number; event?: TestEvent };
  if (!d.id || typeof d.seq !== 'number' || !d.event) return;
  if (!useDev.getState().runs[d.id] && d.event.type !== 'state') return;
  apply(d.id, d.seq, d.event);
});

kernel.onState((st) => {
  // A locked desktop holds no output and no failure text: the runs come back after the unlock.
  if (st === 'locked') {
    useDev.setState((x) => ({
      output: {},
      results: {},
      lanes: Object.fromEntries(
        Object.entries(x.lanes).map(([repoId, repo]) => [
          repoId,
          Object.fromEntries(
            Object.entries(repo).map(([key, lane]) => [key, { ...lane, message: null }]),
          ),
        ]),
      ),
    }));
  }
  if (st === 'closed') {
    useDev.setState({ runs: {}, front: {}, output: {}, seq: {}, results: {} });
  }
});

// ---------------------------------------------------------------------------
// The commit guard, the env doctor and the Java model

export async function checkCommit(
  repoId: string,
): Promise<{ report: GuardReport; files: number } | null> {
  try {
    return await kernel.call<{ report: GuardReport; files: number }>(
      'dev.guard',
      { repoId },
      95_000,
    );
  } catch (e) {
    toast(`The commit guard could not check the change: ${message(e)}`, { tone: 'error' });
    return null;
  }
}

/** The order of the findings in the sheet: the blocks first, then the warnings. */
const BLOCK_ORDER: readonly GuardFinding['kind'][] = [
  'secret',
  'secret-file',
  'large-file',
  'conflict-marker',
];
const WARN_ORDER: readonly GuardFinding['kind'][] = [
  'debug-print',
  'focused-test',
  'large-file',
  'failing-test',
];

/** The findings in the order of the sheet: blocks, then warnings; by kind, file and line. */
export function sortFindings(findings: readonly GuardFinding[]): GuardFinding[] {
  const rank = (f: GuardFinding) =>
    f.severity === 'block'
      ? BLOCK_ORDER.indexOf(f.kind)
      : BLOCK_ORDER.length + WARN_ORDER.indexOf(f.kind);
  return [...findings].sort(
    (a, b) =>
      rank(a) - rank(b) || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) || a.line - b.line,
  );
}

/** What the guard says: nothing found, only warnings, or a block (no commit). */
export function guardVerdict(report: GuardReport | null): 'clean' | 'warn' | 'block' {
  if (!report) return 'clean';
  if (!report.ok || report.findings.some((f) => f.severity === 'block')) return 'block';
  return report.findings.length > 0 ? 'warn' : 'clean';
}

/**
 * True for a finding that the "Unstage" button fixes: a large file. The
 * kernel never touches a secret file (git.unstage refuses its path), so a
 * secret file gets a command for you instead (unstageCommand).
 */
/** A large file and a secret file can come out of the commit with one click (the file stays). */
export const canUnstage = (f: { kind: GuardFinding['kind']; file: string }) =>
  f.file !== '' && (f.kind === 'large-file' || f.kind === 'secret-file');

/** A path as one word for a shell: as it is, or in single quotes. */
export function shellWord(path: string): string {
  return /^[\w./@%+=:,-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`;
}

/** The command that takes a secret file out of the commit. You run it; Rumi never does. */
export function unstageCommand(f: { kind: GuardFinding['kind']; file: string }): string | null {
  if (f.kind !== 'secret-file' || f.file === '') return null;
  return `git restore --staged -- ${shellWord(f.file)}`;
}

/** The findings of one kind in one file, as one row of the sheet. */
export interface FindingGroup {
  kind: GuardFinding['kind'];
  severity: GuardFinding['severity'];
  file: string;
  /** The lines of the findings in order (0: the whole file). */
  lines: number[];
  /** The detail of the first finding. */
  detail: string;
}

/**
 * Join the findings of one kind in one file: three conflict markers of a
 * file are one row with three lines. A failing test (no file) stays alone.
 * Give the findings in the order of sortFindings.
 */
export function groupFindings(sorted: readonly GuardFinding[]): FindingGroup[] {
  const out: FindingGroup[] = [];
  for (const f of sorted) {
    const last = out[out.length - 1];
    if (
      last &&
      f.file !== '' &&
      last.kind === f.kind &&
      last.severity === f.severity &&
      last.file === f.file
    ) {
      if (!last.lines.includes(f.line)) last.lines.push(f.line);
      continue;
    }
    out.push({
      kind: f.kind,
      severity: f.severity,
      file: f.file,
      lines: [f.line],
      detail: f.detail,
    });
  }
  return out;
}

/** The title of the sheet: "The commit guard found 3 things". */
export function guardTitle(findings: readonly GuardFinding[]): string {
  const n = findings.length;
  if (n === 0) return 'The commit guard found nothing';
  return `The commit guard found ${n === 1 ? 'one thing' : `${n} things`}`;
}

/** The line under the title: "2 block the commit · 1 warning · 4 staged files". */
export function guardWords(findings: readonly GuardFinding[], files: number): string {
  const blocks = findings.filter((f) => f.severity === 'block').length;
  const warns = findings.length - blocks;
  const parts: string[] = [];
  if (blocks) parts.push(`${blocks} ${blocks === 1 ? 'blocks' : 'block'} the commit`);
  if (warns) parts.push(`${warns} ${warns === 1 ? 'warning' : 'warnings'}`);
  parts.push(files === 0 ? 'nothing staged' : `${files} staged ${files === 1 ? 'file' : 'files'}`);
  return parts.join(' · ');
}

/** The names of the tools of the env doctor. */
export const TOOL_NAMES: Record<string, string> = {
  node: 'Node',
  pnpm: 'pnpm',
  npm: 'npm',
  yarn: 'Yarn',
  bun: 'Bun',
  deno: 'Deno',
  python: 'Python',
  uv: 'uv',
  poetry: 'Poetry',
  java: 'Java',
  gradle: 'Gradle',
  maven: 'Maven',
  go: 'Go',
  dlv: 'Delve',
  rust: 'Rust',
  docker: 'Docker',
  git: 'Git',
};

/** The words of the state of a check. */
export const CHECK_WORDS: Record<EnvCheck['state'], string> = {
  ok: 'Ready',
  missing: 'Missing',
  'wrong-version': 'Wrong version',
  unknown: 'Unknown',
};

/** The line under the title of the env doctor: "4 tools · 2 ready · 1 missing · 1 wrong version". */
export function envWords(report: EnvReport): string {
  const n = report.checks.length;
  if (n === 0) return 'The repo asks for no tool that Moss knows.';
  const count = (state: EnvCheck['state']) => report.checks.filter((c) => c.state === state).length;
  const parts = [`${n} ${n === 1 ? 'tool' : 'tools'}`];
  for (const state of ['ok', 'missing', 'wrong-version', 'unknown'] as const) {
    const k = count(state);
    if (k) parts.push(`${k} ${CHECK_WORDS[state].toLowerCase()}`);
  }
  return parts.join(' · ');
}

export async function loadEnv(repoId: string): Promise<EnvReport | null> {
  useDev.setState((s) => ({ envLoading: { ...s.envLoading, [repoId]: true } }));
  try {
    const { report } = await kernel.call<{ report: EnvReport }>('dev.env', { repoId }, 65_000);
    useDev.setState((s) => ({ env: { ...s.env, [repoId]: report } }));
    return report;
  } catch (e) {
    toast(message(e), { tone: 'error' });
    return null;
  } finally {
    useDev.setState((s) => ({ envLoading: { ...s.envLoading, [repoId]: false } }));
  }
}

export async function loadJava(repoId: string): Promise<JavaProject[] | null> {
  try {
    const { projects } = await kernel.call<{ projects: JavaProject[] }>(
      'dev.java',
      { repoId },
      95_000,
    );
    useDev.setState((s) => ({ java: { ...s.java, [repoId]: projects } }));
    return projects;
  } catch {
    return null;
  }
}

/** The test methods of a Java class, from the Java model: the file of the test class and its methods. */
export function javaTestsOf(repoId: string, className: string): JavaTestClass[] {
  const projects = useDev.getState().java[repoId] ?? [];
  const simple = className.split('.').pop() ?? className;
  const out: JavaTestClass[] = [];
  for (const p of projects)
    for (const t of p.testClasses) {
      const name = t.className.split('.').pop() ?? t.className;
      if (name === `${simple}Test` || name === `${simple}Tests` || name === `${simple}IT`)
        out.push(t);
    }
  return out;
}

export { MAX_OUTPUT as TEST_OUTPUT_MAX };
