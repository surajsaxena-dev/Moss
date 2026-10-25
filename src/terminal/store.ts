/**
 * The terminals of this desktop session, from the kernel. A command that runs
 * for more than 1.5 s becomes a task of Moss (kernel/tasks.ts), with a Stop
 * action (Control-C) and its exit code at the end.
 */
import { kernel, openApp } from '@rumi/app-sdk';
import { create } from 'zustand';
import { endTask, putTask, useTasks } from '../kernel/tasks.ts';
import { useWorld } from '../kernel/world.ts';

export interface TermRow {
  id: string;
  repoId: string;
  title: string;
  shell: string;
  cwd: string | null;
  pid: number | null;
  state: 'running' | 'exited';
  exitCode: number | null;
  startedAt: string;
  command: { line: string; startedAt: string } | null;
  marks: boolean;
  /** A shell for you, or a task of the Run app (one command). The Run app shows the tasks. */
  kind?: 'shell' | 'task';
  task?: { id: string; name: string; command: string } | null;
}

interface TermStore {
  terms: Record<string, TermRow>;
  /** The terminal in front, for each repo. */
  active: Record<string, string>;
}

export const useTerms = create<TermStore>(() => ({ terms: {}, active: {} }));

export async function loadTerms(): Promise<void> {
  if (kernel.state !== 'online') return;
  try {
    const r = await kernel.call<{ terminals: TermRow[] }>('term.list', {});
    useTerms.setState({ terms: Object.fromEntries(r.terminals.map((t) => [t.id, t])) });
  } catch {
    // The next event tries again.
  }
}

export function putTerm(row: TermRow): void {
  useTerms.setState((s) => ({ terms: { ...s.terms, [row.id]: row } }));
}

export function setActiveTerm(repoId: string, id: string): void {
  useTerms.setState((s) => ({ active: { ...s.active, [repoId]: id } }));
}

function patch(id: string, p: Partial<TermRow>): void {
  useTerms.setState((s) => {
    const t = s.terms[id];
    return t ? { terms: { ...s.terms, [id]: { ...t, ...p } } } : s;
  });
}

const SHOW_AFTER_MS = 1500;
const waiting = new Map<string, number>();

function duration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`;
}

interface CommandEvent {
  id: string;
  repoId: string;
  phase: 'start' | 'end';
  line: string;
  exitCode?: number | null;
  durationMs?: number;
}

function onCommand(e: CommandEvent): void {
  // Only the terminals of this desktop session make tasks here.
  if (!useTerms.getState().terms[e.id]) return;
  const taskId = `cmd:${e.id}`;
  const repo = useWorld.getState().islands.find((i) => i.repoId === e.repoId);
  if (e.phase === 'start') {
    patch(e.id, {
      command: { line: e.line, startedAt: new Date().toISOString() },
      title: e.line || 'Command',
    });
    window.clearTimeout(waiting.get(e.id));
    waiting.set(
      e.id,
      window.setTimeout(() => {
        waiting.delete(e.id);
        putTask(
          {
            id: taskId,
            kind: 'command',
            title: e.line || 'Command',
            detail: `Runs in ${repo?.name ?? 'a terminal'}`,
            progress: null,
            state: 'running',
            repoId: e.repoId,
            startedAt: Date.now(),
            endedAt: null,
          },
          // Stop: Control-C to the shell, as a person at the terminal does.
          () =>
            void kernel
              .call('term.input', { repoId: e.repoId, id: e.id, data: '\u0003' })
              .catch(() => {}),
        );
      }, SHOW_AFTER_MS),
    );
    return;
  }
  window.clearTimeout(waiting.get(e.id));
  waiting.delete(e.id);
  patch(e.id, { command: null });
  const live = useTasks.getState().tasks.find((t) => t.id === taskId && t.endedAt === null);
  if (!live) return;
  const ok = e.exitCode === 0;
  endTask(
    taskId,
    ok ? 'done' : 'failed',
    ok
      ? `Done in ${duration(e.durationMs ?? 0)}`
      : e.exitCode === null || e.exitCode === undefined
        ? 'Stopped'
        : `Failed with exit code ${e.exitCode}`,
    // Assistant panels: a failed command asks why, from anywhere.
    !ok && typeof e.exitCode === 'number'
      ? {
          label: 'Ask why',
          run: () =>
            void import('../moss/ai/store.ts').then((m) =>
              m.askAbout(e.repoId, 'terminal', e.line || 'the command', `Exit code ${e.exitCode}`),
            ),
        }
      : // The desktop opens another app with a repo, a path or a line only (no terminal id).
        { label: 'Show', run: () => openApp('terminal', { repoId: e.repoId }) },
  );
}

kernel.onEvent((e) => {
  switch (e.event) {
    case 'term.opened':
      void loadTerms();
      break;
    case 'term.exit': {
      const d = e.data as { id: string; exitCode: number | null };
      patch(d.id, { state: 'exited', exitCode: d.exitCode, command: null });
      break;
    }
    case 'term.closed': {
      const d = e.data as { id: string };
      useTerms.setState((s) => {
        const terms = { ...s.terms };
        delete terms[d.id];
        return { terms };
      });
      break;
    }
    case 'term.command':
      onCommand(e.data as CommandEvent);
      break;
    case 'term.updated': {
      // The folder of the shell: the status line shows it, and paths in the output resolve in it.
      const d = e.data as { id: string; cwd: string | null; marks: boolean };
      patch(d.id, { cwd: d.cwd, marks: d.marks });
      break;
    }
  }
});

kernel.onState((s) => {
  if (s === 'online') void loadTerms();
  else if (s === 'closed') useTerms.setState({ terms: {}, active: {} });
});
