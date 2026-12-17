/**
 * The live tasks of the engine module (src/engine/tasks.ts): a task shows,
 * changes, ends and goes away after a few seconds, and a Stop reaches its
 * listeners.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ENDED_KEEP_MS,
  endTask,
  onTaskStop,
  putTask,
  requestStop,
  type TaskInput,
  useEngineTasks,
} from '../src/engine/tasks.ts';

const task = (over: Partial<TaskInput> = {}): TaskInput => ({
  id: 'run:1',
  kind: 'run',
  title: 'Run',
  detail: 'Starting',
  progress: null,
  state: 'running',
  ...over,
});

describe('the live tasks', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useEngineTasks.setState({ tasks: [] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows a task, and changes the one with the same id', () => {
    putTask(task());
    putTask(task({ id: 'job:2', kind: 'job', title: 'Scan' }));
    putTask(task({ detail: 'Running', progress: 0.5 }));
    const tasks = useEngineTasks.getState().tasks;
    expect(tasks.map((t) => t.id)).toEqual(['run:1', 'job:2']);
    expect(tasks[0]).toMatchObject({ detail: 'Running', progress: 0.5, state: 'running' });
  });

  it('ends a task as done or failed, and removes it after a few seconds', () => {
    putTask(task());
    endTask('run:1', 'done', 'Done in 2 s');
    expect(useEngineTasks.getState().tasks[0]).toMatchObject({
      state: 'done',
      detail: 'Done in 2 s',
      progress: 1,
      stoppable: false,
    });
    vi.advanceTimersByTime(ENDED_KEEP_MS - 1);
    expect(useEngineTasks.getState().tasks).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(useEngineTasks.getState().tasks).toHaveLength(0);
  });

  it('keeps a failure with no progress, and cuts its detail to 160 characters', () => {
    putTask(task());
    endTask('run:1', 'failed', 'x'.repeat(300));
    const t = useEngineTasks.getState().tasks[0];
    expect(t?.state).toBe('failed');
    expect(t?.progress).toBeNull();
    expect(t?.detail).toHaveLength(160);
  });

  it('keeps a task that starts again under the same id', () => {
    putTask(task());
    endTask('run:1', 'failed', 'Stopped');
    putTask(task({ detail: 'Again' }));
    vi.advanceTimersByTime(ENDED_KEEP_MS * 2);
    expect(useEngineTasks.getState().tasks).toMatchObject([{ id: 'run:1', state: 'running' }]);
  });

  it('ends nothing for an id that is not there', () => {
    endTask('nope', 'done', 'x');
    vi.advanceTimersByTime(ENDED_KEEP_MS);
    expect(useEngineTasks.getState().tasks).toEqual([]);
  });

  it('gives a Stop to the listeners until they stop listening', () => {
    const stops: string[] = [];
    const off = onTaskStop((id) => stops.push(id));
    requestStop('run:1');
    off();
    requestStop('run:2');
    expect(stops).toEqual(['run:1']);
  });
});
