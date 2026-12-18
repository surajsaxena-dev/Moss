/**
 * The model of the launch path: what each step shows from the plan of Enigma,
 * the runs that Moss kept, and the consents of the repo. It is pure, so the
 * tests check it with no browser.
 *
 * A step has one of five states:
 * - pass: it ran with exit code 0, or (a step that only reads) it found nothing bad.
 * - fail: it ran and failed, or it found something bad.
 * - needs: it needs you: it has nothing to run yet, or it needs a consent.
 * - wait: it has not run, or it waits for the step before it.
 * - running: it runs now, and no port listens yet.
 */
import type { Fact, PlanStep } from './contract.ts';
import { type Part, secs } from './phases.ts';

export type StepState = 'pass' | 'fail' | 'needs' | 'wait' | 'running';
export type RunState = 'running' | 'pass' | 'fail' | 'stopped';

/** One run of one step, as the Logs show it. */
export interface RunRecord {
  id: string;
  /** The number of the launch run: all steps of one "Run from step N" share it. */
  n: number;
  stepId: string;
  /** When it began (ms since 1970). */
  at: number;
  /** How long it ran, or null while it runs. */
  ms: number | null;
  state: RunState;
  exit: number | null;
  /** The last lines of its output (cleaned, with secrets taken out). */
  tail: string;
  parts: Part[];
  termId: string | null;
  /** The ports that a running step listens on. */
  ports: number[];
}

export interface StepView {
  step: PlanStep;
  /** The number of the step: 1 to 6. */
  n: number;
  state: StepState;
  /** A short status under the name of the step. */
  status: string;
  /** The last run of the step, or null. */
  run: RunRecord | null;
  /** True while a program that the step started goes on (the app runs). */
  up: boolean;
  /** What the step needs from you, when its state is "needs". */
  reason: 'nothing' | 'consent' | null;
}

export interface Access {
  shell: boolean;
  write: boolean;
}

/** The newest run of a step, from a list with the newest first. */
export function lastRunOf(runs: readonly RunRecord[], stepId: string): RunRecord | null {
  return runs.find((r) => r.stepId === stepId) ?? null;
}

function shortFact(f: Fact | undefined): string {
  if (!f) return '';
  const t = f.text.replace(/^(?:Needs|Uses|Found):\s*/i, '');
  return t.length > 26 ? `${t.slice(0, 25)}…` : t;
}

/** The status of a step that only reads (it has no command). */
function readStatus(step: PlanStep, bad: Fact[]): string {
  if (bad.length > 0) return bad.length === 1 ? shortFact(bad[0]) : `${bad.length} to fix`;
  const ok = step.facts.filter((f) => f.level === 'ok');
  if (step.id === 'prepare') return 'Tools ready';
  const first = shortFact(ok[0]);
  const second = shortFact(ok[1]);
  if (first && second && first.length + second.length < 28) return `${first} · ${second}`;
  return first || 'Read';
}

/** "3 failed", "1 failed": a count of failures in the tail of an output, or null. */
export function failedCount(tail: string): number | null {
  const m =
    /(\d+)\s+(?:tests?\s+)?(?:failed|failing|failures?)\b/i.exec(tail) ??
    /\bFailed:\s*(\d+)/i.exec(tail) ??
    /\bTests run:.*Failures:\s*(\d+)/.exec(tail);
  const n = m ? Number(m[1]) : 0;
  return n > 0 ? n : null;
}

function failStatus(run: RunRecord): string {
  const n = failedCount(run.tail);
  if (n !== null) return `${n} failed`;
  return run.exit === null ? 'Failed' : `Failed · exit ${run.exit}`;
}

/** Derive the six views of the steps. `runs` has the newest first. */
export function deriveSteps(
  steps: readonly PlanStep[],
  runs: readonly RunRecord[],
  access: Access,
): StepView[] {
  const out: StepView[] = [];
  steps.forEach((step, i) => {
    const run = lastRunOf(runs, step.id);
    const prev = out[i - 1];
    const base = { step, n: i + 1, run, up: false, reason: null as StepView['reason'] };
    // A run that goes on: running, or up when a port listens.
    if (run?.state === 'running') {
      const up = run.ports.length > 0;
      out.push({
        ...base,
        up,
        state: up ? 'pass' : 'running',
        status: up ? `Running on :${run.ports[0]}` : 'Running',
      });
      return;
    }
    if (run && run.state === 'pass') {
      out.push({ ...base, state: 'pass', status: `Passed in ${secs(run.ms ?? 0)}` });
      return;
    }
    if (run && run.state === 'fail') {
      out.push({ ...base, state: 'fail', status: failStatus(run) });
      return;
    }
    // Nothing to run: the repo cannot do this step yet.
    if (!step.runnable) {
      out.push({ ...base, state: 'needs', status: 'Not set up yet', reason: 'nothing' });
      return;
    }
    // A step that only reads: its facts say how it went.
    if (step.command === null) {
      const bad = step.facts.filter((f) => f.level === 'bad');
      out.push({
        ...base,
        state: bad.length > 0 ? 'fail' : 'pass',
        status: readStatus(step, bad),
      });
      return;
    }
    if (prev && prev.state !== 'pass') {
      out.push({ ...base, state: 'wait', status: `Waits for step ${prev.n}` });
      return;
    }
    if (step.needs.includes('shell') && !access.shell) {
      out.push({ ...base, state: 'needs', status: 'Needs terminals', reason: 'consent' });
      return;
    }
    out.push({
      ...base,
      state: 'wait',
      status: run?.state === 'stopped' ? 'Stopped' : 'Not run yet',
    });
  });
  return out;
}

/** How many steps pass. */
export function passed(views: readonly StepView[]): number {
  return views.filter((v) => v.state === 'pass').length;
}

/** The first step that does not pass, or null when all pass. */
export function firstOpen(views: readonly StepView[]): StepView | null {
  return views.find((v) => v.state !== 'pass') ?? null;
}

/** The words of the main button: "Run from step 4" or "Run all steps". */
export function runLabel(views: readonly StepView[]): { label: string; from: number } {
  const open = firstOpen(views);
  if (!open || open.n === 1) return { label: 'Run all steps', from: 1 };
  return { label: `Run from step ${open.n}`, from: open.n };
}

/** When the last run of any step ended, or began when it goes on. */
export function lastRunAt(runs: readonly RunRecord[]): number | null {
  let at: number | null = null;
  for (const r of runs) {
    const t = r.at + (r.ms ?? 0);
    if (at === null || t > at) at = t;
  }
  return at;
}

/** "Just now", "2 min ago", "3 h ago", "5 days ago". */
export function ago(now: number, then: number): string {
  const s = Math.max(0, Math.round((now - then) / 1000));
  if (s < 45) return 'Just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  return `${d} ${d === 1 ? 'day' : 'days'} ago`;
}

const two = (n: number) => String(n).padStart(2, '0');

/** "Today 09:41", "Yesterday 18:02", "12 Dec 09:41". */
export function when(now: number, then: number): string {
  const a = new Date(now);
  const b = new Date(then);
  const time = `${two(b.getHours())}:${two(b.getMinutes())}`;
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diff = Math.round((day(a) - day(b)) / 86_400_000);
  if (diff === 0) return `Today ${time}`;
  if (diff === 1) return `Yesterday ${time}`;
  const month = b.toLocaleString('en', { month: 'short' });
  return `${b.getDate()} ${month} ${time}`;
}

/** The line between two steps: solid when the step before it passes, dashed when not. */
export interface Link {
  left: 'none' | 'solid' | 'dashed';
  right: 'none' | 'solid' | 'dashed';
}

export function links(views: readonly StepView[]): Link[] {
  return views.map((v, i) => {
    const prev = views[i - 1];
    return {
      left: i === 0 ? 'none' : prev?.state === 'pass' ? 'solid' : 'dashed',
      right: i === views.length - 1 ? 'none' : v.state === 'pass' ? 'solid' : 'dashed',
    };
  });
}

const STATE_WORDS: Record<StepState, string> = {
  pass: 'passed',
  fail: 'failed',
  needs: 'needs you',
  wait: 'waiting',
  running: 'running',
};

/** The state of a step in words: a color on the screen never says it alone. */
export function stateWords(state: StepState): string {
  return STATE_WORDS[state];
}

/**
 * The line between two steps: it carries light into a step that runs, turns red
 * after a step that failed, is solid after a step that passed, and dashed while it waits.
 */
export type Wire = 'pass' | 'run' | 'fail' | 'wait';

export function wireOf(from: StepView, to: StepView): Wire {
  if (to.state === 'running') return 'run';
  if (from.state === 'fail') return 'fail';
  return from.state === 'pass' ? 'pass' : 'wait';
}

/** The run strip at the foot: the last launch run in a few words, and a segment for each step. */
export interface Strip {
  n: number;
  text: string;
  segments: Array<'pass' | 'fail' | 'run' | 'none'>;
  /** The step that the log of the strip opens: the one that stopped, or the last one that ran. */
  open: number;
}

export function stripOf(views: readonly StepView[], runs: readonly RunRecord[]): Strip | null {
  const n = runs.reduce((m, r) => Math.max(m, r.n), 0);
  if (n === 0) return null;
  const mine = runs.filter((r) => r.n === n);
  const total = views.length;
  const segments = views.map((v): Strip['segments'][number] => {
    const r = mine.find((x) => x.stepId === v.step.id);
    return !r ? 'none' : r.state === 'pass' ? 'pass' : r.state === 'running' ? 'run' : 'fail';
  });
  const started = Math.min(...mine.map((r) => r.at));
  const ended = Math.max(...mine.map((r) => r.at + (r.ms ?? 0)));
  const long = secs(Math.max(0, ended - started));
  const running = mine.find((r) => r.state === 'running');
  const failed = mine.find((r) => r.state === 'fail');
  const stopped = mine.find((r) => r.state === 'stopped');
  const stepOf = (r: RunRecord) => views.findIndex((v) => v.step.id === r.stepId) + 1;
  let text: string;
  let open: number;
  if (running) {
    open = stepOf(running);
    text = `Running step ${open} of ${total}`;
  } else if (failed) {
    open = stepOf(failed);
    text = `Stopped at step ${open} of ${total} · ${long}`;
  } else if (stopped) {
    open = stepOf(stopped);
    text = `Stopped by you at step ${open} of ${total} · ${long}`;
  } else {
    const done = segments.filter((s) => s === 'pass').length;
    open = Math.max(1, segments.lastIndexOf('pass') + 1);
    text =
      done === total
        ? `All ${total} steps passed · ${long}`
        : `${done} of ${total} passed · ${long}`;
  }
  return { n, text, segments, open };
}

/** Where a step runs, in words: the repo folder, or a folder of it. */
export function whereOf(step: PlanStep): string {
  const c = step.cwd.replace(/^\.\/?/, '').replace(/\/$/, '');
  return c === '' ? 'the repo folder' : c;
}

/**
 * Ship rehearses on the local cloud only. A step "ship" that has a command runs it only when the
 * command aims at the local cloud: Moss never runs a deploy to a real cloud.
 */
export function localOnly(step: PlanStep): boolean {
  if (step.id !== 'ship') return true;
  if (step.command === null) return true;
  const c = step.command.toLowerCase();
  if (/--target[= ]+(?!local\b)\S+/.test(c)) return false;
  if (/\b(prod|production|staging|live)\b/.test(c)) return false;
  return /--target[= ]+local\b|\blocal\b/.test(c);
}

/** A place that a source names: a path, and a line when it has one ("src/App.java:42"). */
export interface Place {
  path: string;
  line: number | null;
}

/** A place that a source names: a path, and a line when it has one ("src/App.java:42"). */
export interface Place {
  path: string;
  line: number | null;
}

/** The parts of a source: "application.yml, pom.xml" and "node --version · package.json" have two each. */
export function sourceParts(source: string): string[] {
  return source
    .split(/\s*[,·]\s*/)
    .map((p) => p.trim())
    .filter(Boolean);
}

/**
 * The place that a part of a source names: a path, and a line when it has one ("src/App.java:42").
 * A command or a word with spaces has none. Whether a path is a file of the repo is for `resolvePath`.
 */
export function placeOf(part: string): Place | null {
  const m = /^([\w@+./-]+?)(?::(\d+))?$/.exec(part.trim());
  const path = m?.[1] ?? '';
  if (!m || !path || path.startsWith('/') || path.split('/').includes('..')) return null;
  return { path, line: m[2] ? Number(m[2]) : null };
}

/** The places of a source. */
export function sourcePlaces(source: string): Place[] {
  return sourceParts(source)
    .map(placeOf)
    .filter((p): p is Place => p !== null);
}

/** Find the file of a source in the files of the repo: the exact path, or the one file that ends with it. */
export function resolvePath(files: readonly string[], path: string): string | null {
  if (files.includes(path)) return path;
  const tail = `/${path}`;
  const hits = files.filter((f) => f.endsWith(tail));
  return hits.length === 1 ? (hits[0] ?? null) : null;
}
