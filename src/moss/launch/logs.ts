/**
 * The runs of the launch path, kept for each repo in this browser (the Logs
 * tab). A run keeps its state, its time, its exit code and the tail of its
 * output, with secrets taken out (phases.ts redact). The key is
 * "rumi.moss.launch.runs.<repoId>", as the other settings of Moss.
 */

import type { RunRecord } from './model.ts';
import { redact } from './phases.ts';

export const RUNS_KEY = 'rumi.moss.launch.runs.';

/** The runs that stay for each step, and in all. */
export const KEEP_PER_STEP = 12;
export const KEEP_ALL = 120;

interface Saved {
  counter: number;
  runs: RunRecord[];
}

function num(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function readRun(v: unknown): RunRecord | null {
  if (!v || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  if (typeof r.id !== 'string' || typeof r.stepId !== 'string') return null;
  const state = r.state === 'pass' || r.state === 'fail' || r.state === 'stopped' ? r.state : null;
  // A run that was running when the page closed did not end: it stopped.
  const at = num(r.at, 0);
  return {
    id: r.id.slice(0, 120),
    n: Math.max(1, Math.floor(num(r.n, 1))),
    stepId: r.stepId.slice(0, 80),
    at,
    ms: typeof r.ms === 'number' ? r.ms : 0,
    state: state ?? 'stopped',
    exit: typeof r.exit === 'number' ? r.exit : null,
    tail: typeof r.tail === 'string' ? r.tail.slice(0, 4000) : '',
    parts: Array.isArray(r.parts)
      ? r.parts.slice(0, 12).flatMap((p) => {
          const q = p as Record<string, unknown>;
          return typeof q.name === 'string' &&
            typeof q.from === 'number' &&
            typeof q.to === 'number'
            ? [{ name: q.name.slice(0, 80), from: q.from, to: q.to, ok: q.ok !== false }]
            : [];
        })
      : [],
    termId: typeof r.termId === 'string' ? r.termId : null,
    ports: [],
  };
}

/** Read the runs of a repo. Anything odd in the storage gives an empty list. */
export function readRuns(repoId: string): Saved {
  try {
    const raw = localStorage.getItem(RUNS_KEY + repoId);
    if (!raw) return { counter: 0, runs: [] };
    const v = JSON.parse(raw) as { counter?: unknown; runs?: unknown };
    const runs = (Array.isArray(v.runs) ? v.runs : [])
      .map(readRun)
      .filter((r): r is RunRecord => r !== null);
    const counter = Math.max(
      Math.floor(num(v.counter, 0)),
      runs.reduce((m, r) => Math.max(m, r.n), 0),
    );
    return { counter, runs };
  } catch {
    return { counter: 0, runs: [] };
  }
}

/** Keep the newest runs of each step, and the newest in all. The list has the newest first. */
export function trim(runs: readonly RunRecord[]): RunRecord[] {
  const seen = new Map<string, number>();
  const out: RunRecord[] = [];
  for (const r of runs) {
    const n = (seen.get(r.stepId) ?? 0) + 1;
    seen.set(r.stepId, n);
    if (n <= KEEP_PER_STEP) out.push(r);
    if (out.length >= KEEP_ALL) break;
  }
  return out;
}

/** Save the runs of a repo. A full or blocked storage keeps them for this page only. */
export function writeRuns(repoId: string, counter: number, runs: readonly RunRecord[]): void {
  try {
    const kept = trim(runs).map((r) => ({ ...r, tail: redact(r.tail), ports: [] }));
    localStorage.setItem(RUNS_KEY + repoId, JSON.stringify({ counter, runs: kept }));
  } catch {
    // The runs stay in the page.
  }
}

export function forgetRuns(repoId: string): void {
  try {
    localStorage.removeItem(RUNS_KEY + repoId);
  } catch {
    // Nothing to remove.
  }
}
