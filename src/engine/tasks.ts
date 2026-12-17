/**
 * The live tasks that Moss shows in one place: a debug run, a test run, a
 * long command of a terminal. A status bar can read this store.
 *
 * `putTask` shows or changes a task, `endTask` ends it (it stays a few
 * seconds as "done" or "failed"), and `onTaskStop` gets the Stop of a task,
 * for example from a button of the status bar (`requestStop`).
 */
import { create } from 'zustand';

export interface EngineTask {
  /** Letters, digits and "._:-", at most 64. */
  id: string;
  kind: 'run' | 'kernel' | 'command' | 'job' | 'git';
  title: string;
  detail: string;
  /** From 0 to 1, or null when the end is not known. */
  progress: number | null;
  state: 'waiting' | 'running' | 'done' | 'failed';
  repoId?: string;
  /** True when a Stop works for the task. */
  stoppable?: boolean;
}

/** What a task needs to start: it begins as waiting or running. */
export type TaskInput = Omit<EngineTask, 'state'> & { state: 'waiting' | 'running' };

/** How long a task that ended stays in the list. */
export const ENDED_KEEP_MS = 6000;

interface TaskStore {
  tasks: EngineTask[];
}

export const useEngineTasks = create<TaskStore>(() => ({ tasks: [] }));

const stopListeners = new Set<(id: string) => void>();
const removals = new Map<string, ReturnType<typeof setTimeout>>();

/** Show a task, or change the one with the same id. */
export function putTask(task: TaskInput): void {
  const timer = removals.get(task.id);
  if (timer) clearTimeout(timer);
  removals.delete(task.id);
  useEngineTasks.setState((s) => ({
    tasks: s.tasks.some((t) => t.id === task.id)
      ? s.tasks.map((t) => (t.id === task.id ? { ...task } : t))
      : [...s.tasks, { ...task }],
  }));
}

/** End a task: it shows "done" or the failure for a few seconds. */
export function endTask(id: string, state: 'done' | 'failed', detail: string): void {
  useEngineTasks.setState((s) => ({
    tasks: s.tasks.map((t) =>
      t.id === id
        ? {
            ...t,
            state,
            detail: detail.slice(0, 160),
            progress: state === 'done' ? 1 : null,
            stoppable: false,
          }
        : t,
    ),
  }));
  const old = removals.get(id);
  if (old) clearTimeout(old);
  removals.set(
    id,
    setTimeout(() => {
      removals.delete(id);
      useEngineTasks.setState((s) => ({ tasks: s.tasks.filter((t) => t.id !== id) }));
    }, ENDED_KEEP_MS),
  );
}

/** Get the Stop of a task. Gives back a function that stops the listening. */
export function onTaskStop(fn: (id: string) => void): () => void {
  stopListeners.add(fn);
  return () => stopListeners.delete(fn);
}

/** The Stop of a task, for example a click on its button in a status bar. */
export function requestStop(id: string): void {
  for (const fn of stopListeners) fn(id);
}
