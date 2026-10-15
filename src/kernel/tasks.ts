/**
 * The live tasks of Moss: long cells of a kernel, debug runs, test runs and
 * long commands of the terminals. Each task has a title, a detail line and a
 * progress from 0 to 1, or null when the end is not known. A task that ends
 * stays for a few seconds, so a view can show that it is done.
 *
 * Each running task shows in the Halo of the Rumi desktop too (the SDK sends
 * it to the window). A Stop in the Halo comes back here.
 */
import { endTask as endHaloTask, kernel, onTaskStop, putTask as putHaloTask } from '@rumi/app-sdk';
import { create } from 'zustand';

export type TaskKind = 'upload' | 'download' | 'job' | 'command' | 'run' | 'git' | 'kernel';
export type TaskState = 'waiting' | 'running' | 'done' | 'failed';

export interface Task {
  id: string;
  kind: TaskKind;
  title: string;
  detail: string;
  /** From 0 to 1, or null when the end is not known. */
  progress: number | null;
  state: TaskState;
  repoId: string | null;
  startedAt: number;
  endedAt: number | null;
  /** The id of the kernel job. */
  jobId?: string;
  /** What a click on a done task does, for example "Open". */
  action?: { label: string; run(): void } | undefined;
  /** True when the task has a Stop action now. */
  stoppable?: boolean;
}

/** How long a task that ended stays in the list. */
export const KEEP_MS = 12_000;

interface TaskStore {
  tasks: Task[];
}

export const useTasks = create<TaskStore>(() => ({ tasks: [] }));

const stops = new Map<string, () => void>();

/** The kinds that the Halo shows. Uploads and downloads stay in Moss. */
const HALO_KINDS = new Set(['run', 'kernel', 'command', 'job', 'git']);

/** The Halo shows a running task of Moss, and its Stop when it has one. */
function toHalo(t: Task): void {
  if (!HALO_KINDS.has(t.kind) || t.endedAt !== null) return;
  if (t.state !== 'waiting' && t.state !== 'running') return;
  putHaloTask({
    id: t.id.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 64),
    kind: t.kind as 'run',
    title: t.title,
    detail: t.detail,
    progress: t.progress,
    state: t.state,
    ...(t.repoId ? { repoId: t.repoId } : {}),
    stoppable: stops.has(t.id),
  });
}

export function putTask(task: Task, stop?: () => void): void {
  if (stop) stops.set(task.id, stop);
  const next = { ...task, stoppable: stops.has(task.id) };
  useTasks.setState((s) => ({
    tasks: s.tasks.some((t) => t.id === task.id)
      ? s.tasks.map((t) => (t.id === task.id ? next : t))
      : [...s.tasks, next],
  }));
  toHalo(next);
}

export function patchTask(id: string, patch: Partial<Task>): void {
  useTasks.setState((s) => ({
    tasks: s.tasks.map((t) => (t.id === id ? { ...t, ...patch } : t)),
  }));
  const t = useTasks.getState().tasks.find((x) => x.id === id);
  if (t && t.endedAt === null) toHalo(t);
}

export function endTask(
  id: string,
  state: 'done' | 'failed',
  detail: string,
  action?: Task['action'],
): void {
  stops.delete(id);
  patchTask(id, {
    state,
    detail,
    endedAt: Date.now(),
    progress: state === 'done' ? 1 : null,
    action,
    stoppable: false,
  });
  endHaloTask(id.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 64), state, detail);
  window.setTimeout(() => {
    useTasks.setState((s) => ({ tasks: s.tasks.filter((t) => t.id !== id || t.endedAt === null) }));
  }, KEEP_MS);
}

/** Stop a task, for example a long command of a terminal (Control-C). */
export function stopTask(id: string): void {
  stops.get(id)?.();
}

// A Stop in the Halo of the desktop: the same Stop as in Moss.
onTaskStop((haloId) => {
  for (const [id, stop] of stops)
    if (id.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 64) === haloId) stop();
});

kernel.onState((s) => {
  if (s !== 'online') {
    stops.clear();
    useTasks.setState({ tasks: [] });
  }
});
