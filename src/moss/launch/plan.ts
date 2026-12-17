/**
 * The plan of the launch path for each repo: the six steps that Enigma
 * reads from the repo (`launch.plan`). The page asks again when the files
 * of the repo change, after a step that only reads, and after Start over.
 */
import { KernelCallError, kernel } from '@engine';
import { create } from 'zustand';
import { type LaunchPlan, readPlan } from './contract.ts';

export interface PlanEntry {
  phase: 'loading' | 'ready' | 'error';
  plan: LaunchPlan | null;
  /** In plain words, when the plan did not come. */
  error: string | null;
  /** True when the engine of this Moss has no `launch.plan` yet. */
  old: boolean;
  /** How long the last read took, in milliseconds. */
  ms: number | null;
}

export const usePlan = create<{ byRepo: Record<string, PlanEntry> }>(() => ({ byRepo: {} }));

const IDLE: PlanEntry = { phase: 'loading', plan: null, error: null, old: false, ms: null };

function put(repoId: string, entry: Partial<PlanEntry>): void {
  usePlan.setState((s) => ({
    byRepo: { ...s.byRepo, [repoId]: { ...(s.byRepo[repoId] ?? IDLE), ...entry } },
  }));
}

/** The words for a failed read of the plan. */
export function planProblem(error: unknown): { message: string; old: boolean } {
  if (error instanceof KernelCallError) {
    if (/is not in this build/i.test(error.message))
      return {
        message: 'This version of Moss cannot read the launch path of a repo yet. Update Moss.',
        old: true,
      };
    if (error.code === 'E_UNAVAILABLE')
      return { message: 'Moss is not connected to its engine. It tries again.', old: false };
    return { message: error.message, old: false };
  }
  return {
    message: error instanceof Error ? error.message : 'Moss could not read this repo.',
    old: false,
  };
}

/** The reads that wait, so two asks at once make one call. */
const waiting = new Map<string, Promise<LaunchPlan | null>>();

/**
 * Read the plan. With `quiet` the page keeps showing the plan it has while the new one comes (no
 * loading state), so a step does not flash.
 */
export function loadPlan(repoId: string, quiet = false): Promise<LaunchPlan | null> {
  const now = waiting.get(repoId);
  if (now) return now;
  const had = usePlan.getState().byRepo[repoId]?.plan ?? null;
  if (!quiet || !had) put(repoId, { phase: 'loading', error: null, old: false });
  const t0 = Date.now();
  const run = kernel
    .call<unknown>('launch.plan', { repoId }, 60_000)
    .then((raw) => {
      const plan = readPlan(raw);
      if (!plan) {
        put(repoId, {
          phase: 'error',
          plan: had,
          error: 'Moss read this repo and found no steps to show.',
          old: false,
        });
        return had;
      }
      put(repoId, { phase: 'ready', plan, error: null, old: false, ms: Date.now() - t0 });
      return plan;
    })
    .catch((error: unknown) => {
      const p = planProblem(error);
      put(repoId, { phase: had && quiet ? 'ready' : 'error', error: p.message, old: p.old });
      return had;
    })
    .finally(() => waiting.delete(repoId));
  waiting.set(repoId, run);
  return run;
}

/** Forget the plan of a repo (Start over). */
export function forgetPlan(repoId: string): void {
  usePlan.setState((s) => {
    const byRepo = { ...s.byRepo };
    delete byRepo[repoId];
    return { byRepo };
  });
}

/**
 * Read the plan again when files of the repo change: after a pause, never while a step runs, and
 * never for the folders that a build fills.
 */
const NOISE =
  /(^|\/)(node_modules|target|build|dist|out|\.git|\.gradle|\.next|__pycache__|\.venv)(\/|$)/;

export function planFollowsFiles(isBusy: (repoId: string) => boolean): () => void {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const off = kernel.onEvent((e) => {
    if (e.event !== 'fs.changed') return;
    const d = e.data as { repoId?: string; paths?: unknown };
    const repoId = d.repoId;
    if (!repoId || !usePlan.getState().byRepo[repoId]) return;
    const paths = Array.isArray(d.paths)
      ? d.paths.filter((p): p is string => typeof p === 'string')
      : [];
    if (paths.length > 0 && paths.every((p) => NOISE.test(p))) return;
    clearTimeout(timers.get(repoId));
    timers.set(
      repoId,
      setTimeout(() => {
        timers.delete(repoId);
        if (!isBusy(repoId)) void loadPlan(repoId, true);
      }, 1500),
    );
  });
  return () => {
    off();
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
  };
}
