/**
 * The runs of Gusto's launch path (src/moss/launch/runs.ts), against a fake
 * engine: a step runs in a task terminal, its output and its exit code come
 * as terminal events, and each run is kept for the Logs, in the storage of the
 * browser, with secrets taken out.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  answers,
  argsOf,
  emit,
  KernelCallError,
  memoryStorage,
  names,
  pause,
  resetKit,
} from './launch-kit.ts';

vi.mock('@engine', async () => (await import('./launch-kit.ts')).engineMock);

// The modules use the timers and the storage of the page.
(globalThis as { window?: unknown }).window ??= globalThis;
Object.defineProperty(globalThis, 'localStorage', { value: memoryStorage(), configurable: true });

const { answerAsk, useAccess, useAsk } = await import('../src/kernel/access.ts');
const { RUNS_KEY } = await import('../src/moss/launch/logs.ts');
const { loadPlan, usePlan } = await import('../src/moss/launch/plan.ts');
const runs = await import('../src/moss/launch/runs.ts');

const REPO = 'r_abcdefgh';

const STEPS = [
  {
    id: 'read',
    name: 'Read',
    does: 'Reads.',
    command: null,
    cwd: '',
    needs: [],
    facts: [{ text: 'Node 22', source: 'package.json', level: 'ok' }],
    why: 'Why.',
    runnable: true,
  },
  {
    id: 'build',
    name: 'Build',
    does: 'Builds.',
    command: 'npm run build',
    cwd: '',
    needs: ['shell'],
    facts: [],
    why: 'Why.',
    runnable: true,
  },
  {
    id: 'test',
    name: 'Test',
    does: 'Tests.',
    command: 'npm test',
    cwd: '',
    needs: ['shell'],
    facts: [],
    why: 'Why.',
    runnable: true,
  },
  {
    id: 'ship',
    name: 'Ship',
    does: 'Rehearses.',
    command: 'scripts/deploy.sh --target real',
    cwd: '',
    needs: ['shell'],
    facts: [],
    why: 'Why.',
    runnable: true,
  },
];

let term = 0;

/** What the terminal of a step prints, and its exit code. */
function script(plan: Record<string, { out: string[]; exit: number }>) {
  answers.set('run.start', (a) => {
    const id = `t_${(++term).toString().padStart(8, '0')}`;
    const s = plan[String(a.taskId)] ?? { out: [], exit: 0 };
    setTimeout(() => {
      for (const [i, line] of s.out.entries()) emit('term.data', { id, seq: i + 1, data: line });
      emit('term.exit', { id, repoId: REPO, exitCode: s.exit, kind: 'task' });
    }, 5);
    return { terminal: { id }, scrollback: '', seq: 0 };
  });
}

function fresh(): void {
  resetKit();
  localStorage.clear();
  runs.useRuns.setState({ runs: {}, counter: {}, loaded: {}, seq: {} });
  runs.useLaunchUi.setState({ sel: {}, tab: {} });
  usePlan.setState({ byRepo: {} });
  useAccess.setState({
    repos: { [REPO]: { repoId: REPO, agent: false, write: true, shell: true } },
    asking: {},
  });
  answers.set('launch.plan', () => ({ steps: STEPS }));
  answers.set('term.close', () => ({}));
  answers.set('term.ack', () => ({}));
}

const stepOf = (id: string) => {
  const s = usePlan.getState().byRepo[REPO]?.plan?.steps.find((x) => x.id === id);
  if (!s) throw new Error(`no step ${id}`);
  return s;
};
const recs = () => runs.useRuns.getState().runs[REPO] ?? [];

beforeEach(async () => {
  fresh();
  await loadPlan(REPO);
});

describe('a step with a command', () => {
  it('runs in a task terminal and keeps its state, its time, its exit code and its output', async () => {
    script({
      build: {
        out: [
          '[INFO] --- maven-compiler-plugin:3.11.0:compile (default-compile) @ app ---\r\n',
          '\u001b[32m[INFO] BUILD SUCCESS\u001b[0m\r\n',
        ],
        exit: 0,
      },
    });
    const rec = await runs.runStep(REPO, stepOf('build'), 1);
    expect(rec).toMatchObject({ state: 'pass', exit: 0, stepId: 'build', n: 1 });
    expect(rec?.ms).toBeGreaterThan(0);
    expect(rec?.tail).toContain('BUILD SUCCESS');
    expect(rec?.tail).not.toContain('\u001b');
    expect(rec?.parts[0]?.name).toBe('Compile');
    expect(rec?.termId).toMatch(/^t_/);
    expect(argsOf('run.start')[0]).toEqual({
      repoId: REPO,
      taskId: 'build',
      cols: 120,
      rows: 30,
      truecolor: false,
    });
    // The terminal is closed at the end, so it does not use one of the terminals of the person.
    expect(argsOf('term.close')[0]).toEqual({ repoId: REPO, id: rec?.termId });
  });

  it('is a failure with the exit code when the terminal exits with a code', async () => {
    script({ test: { out: ['FAIL RefundServiceTest\r\n', '1 failed, 38 passed\r\n'], exit: 1 } });
    const rec = await runs.runStep(REPO, stepOf('test'), 1);
    expect(rec).toMatchObject({ state: 'fail', exit: 1 });
    expect(rec?.parts.every((p) => p.ok)).toBe(false);
    const view = runs.viewsOf(REPO).find((v) => v.step.id === 'test');
    expect(view).toMatchObject({ state: 'fail', status: '1 failed' });
  });

  it('keeps output that comes before the engine answers the start', async () => {
    answers.set('run.start', async () => {
      const id = 't_eeeeeeee';
      emit('term.data', { id, seq: 1, data: 'early line\r\n' });
      emit('term.exit', { id, repoId: REPO, exitCode: 0, kind: 'task' });
      await pause(5);
      return { terminal: { id }, scrollback: '', seq: 0 };
    });
    const rec = await runs.runStep(REPO, stepOf('build'), 1);
    expect(rec?.state).toBe('pass');
    expect(rec?.tail).toContain('early line');
  });

  it('drops the chunks that the first answer holds already, and tells the terminal what it showed', async () => {
    answers.set('run.start', () => {
      const id = 't_ffffffff';
      setTimeout(() => {
        emit('term.data', { id, seq: 5, data: 'old\r\n' });
        emit('term.data', { id, seq: 6, data: 'x'.repeat(250_000) });
        emit('term.exit', { id, repoId: REPO, exitCode: 0, kind: 'task' });
      }, 5);
      return { terminal: { id }, scrollback: 'from the answer\r\n', seq: 5 };
    });
    const rec = await runs.runStep(REPO, stepOf('build'), 1);
    expect(rec?.tail).not.toContain('old');
    expect(argsOf('term.ack')[0]).toMatchObject({ repoId: REPO, id: 't_ffffffff' });
    expect((argsOf('term.ack')[0]?.chars as number) >= 200_000).toBe(true);
  });

  it('says so when the engine refuses to start it', async () => {
    answers.set('run.start', () => {
      throw new KernelCallError('E_DENIED', 'The repo has no task with this id now.');
    });
    const rec = await runs.runStep(REPO, stepOf('build'), 1);
    expect(rec).toMatchObject({ state: 'fail', tail: 'The repo has no task with this id now.' });
  });

  it('asks for the consent for terminals first, and does not start when you say no', async () => {
    useAccess.setState({ repos: {}, asking: {} });
    const done = runs.runStep(REPO, stepOf('build'), 1);
    await pause(10);
    // The question of the sheet says what starts.
    expect(useAsk.getState().queue[0]).toMatchObject({
      repoId: REPO,
      scope: 'shell',
      why: 'Run this step starts npm run build.',
    });
    answerAsk(REPO, 'shell', false);
    expect(await done).toBeNull();
    expect(names()).not.toContain('run.start');
    expect(recs()).toEqual([]);
  });

  it('starts after the consent is given', async () => {
    useAccess.setState({ repos: {}, asking: {} });
    script({ build: { out: ['ok\r\n'], exit: 0 } });
    answers.set('repo.allow', () => ({
      access: { repoId: REPO, agent: false, write: false, shell: true },
    }));
    const done = runs.runStep(REPO, stepOf('build'), 1);
    await pause(10);
    answerAsk(REPO, 'shell', true);
    expect((await done)?.state).toBe('pass');
    expect(argsOf('repo.allow')[0]).toEqual({ repoId: REPO, scope: 'shell' });
  });
});

describe('a step that only reads', () => {
  it('reads the plan again and passes when no fact is bad', async () => {
    const rec = await runs.runStep(REPO, stepOf('read'), 1);
    expect(rec).toMatchObject({ state: 'pass', exit: 0 });
    expect(rec?.tail).toContain('✓ Node 22  (package.json)');
    expect(argsOf('launch.plan').length).toBe(2);
    expect(names()).not.toContain('run.start');
  });

  it('fails when a fact is bad now', async () => {
    answers.set('launch.plan', () => ({
      steps: [
        { ...STEPS[0], facts: [{ text: 'No build file', source: '', level: 'bad' }] },
        ...STEPS.slice(1),
      ],
    }));
    const rec = await runs.runStep(REPO, stepOf('read'), 1);
    expect(rec?.state).toBe('fail');
    expect(rec?.tail).toContain('✕ No build file');
  });
});

describe('Ship', () => {
  it('never runs a command that aims at a real cloud', async () => {
    script({});
    const rec = await runs.runStep(REPO, stepOf('ship'), 1);
    expect(rec).toBeNull();
    expect(names()).not.toContain('run.start');
    expect(runs.cannotRun(stepOf('ship'))).toBe('Moss runs Ship on the local cloud only.');
  });
});

describe('a launch run: the steps one after the other', () => {
  it('runs from a step and stops at the first one that fails', async () => {
    script({ build: { out: ['ok\r\n'], exit: 0 }, test: { out: ['boom\r\n'], exit: 2 } });
    await runs.runFrom(REPO, 2);
    expect(argsOf('run.start').map((a) => a.taskId)).toEqual(['build', 'test']);
    expect(recs().map((r) => [r.stepId, r.state, r.n])).toEqual([
      ['test', 'fail', 1],
      ['build', 'pass', 1],
    ]);
    expect(runs.useRuns.getState().seq[REPO]).toBeNull();
    expect(runs.useRuns.getState().counter[REPO]).toBe(1);
    // The next run has the next number.
    script({ build: { out: [], exit: 0 }, test: { out: [], exit: 0 } });
    await runs.runFrom(REPO, 2);
    expect(Math.max(...recs().map((r) => r.n))).toBe(2);
    // The run in front follows the step that ran last.
    expect(runs.useLaunchUi.getState().sel[REPO]).toBe(4);
  });

  it('runs only one launch run at a time', async () => {
    script({ build: { out: [], exit: 0 }, test: { out: [], exit: 0 } });
    const a = runs.runFrom(REPO, 2);
    await runs.runFrom(REPO, 2);
    await a;
    expect(argsOf('run.start').length).toBe(2);
  });

  it('stops at a step that has nothing to run yet', async () => {
    answers.set('launch.plan', () => ({
      steps: [STEPS[0], STEPS[1], { ...STEPS[2], runnable: false, command: null }],
    }));
    await loadPlan(REPO, true);
    script({ build: { out: [], exit: 0 } });
    await runs.runFrom(REPO, 2);
    expect(argsOf('run.start').map((a) => a.taskId)).toEqual(['build']);
  });
});

describe('a program that goes on', () => {
  it('is up when a port listens: the run is given back, and Stop ends it', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'setInterval', 'clearInterval', 'clearTimeout', 'Date'],
    });
    try {
      let id = '';
      answers.set('run.start', () => {
        id = 't_gggggggg';
        return { terminal: { id }, scrollback: '', seq: 0 };
      });
      answers.set('run.ports', () => ({
        ports: [{ termId: id, repoId: REPO, pid: 1, port: 8080, address: '127.0.0.1' }],
      }));
      const step = stepOf('build');
      const done = runs.runStep(REPO, step, 1, { untilUp: true });
      await vi.advanceTimersByTimeAsync(2100);
      const rec = await done;
      expect(rec).toMatchObject({ state: 'running', ports: [8080] });
      expect(runs.viewsOf(REPO).find((v) => v.step.id === 'build')).toMatchObject({
        state: 'pass',
        status: 'Running on :8080',
        up: true,
      });
      // Stop: Control-C to the terminal; the exit then ends the run as stopped.
      runs.stopRuns(REPO);
      expect(argsOf('term.input')[0]).toEqual({ repoId: REPO, id, data: '\u0003' });
      emit('term.exit', { id, repoId: REPO, exitCode: 130, kind: 'task' });
      await vi.advanceTimersByTimeAsync(200);
      expect(recs()[0]).toMatchObject({ state: 'stopped', ports: [] });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the logs of a repo', () => {
  it('stay in the storage of the browser, with secrets taken out, and come back', async () => {
    script({ build: { out: ['DB_PASSWORD=hunter2\r\n', 'done\r\n'], exit: 0 } });
    await runs.runStep(REPO, stepOf('build'), 1);
    const raw = localStorage.getItem(RUNS_KEY + REPO) ?? '';
    expect(raw).toContain('done');
    expect(raw).not.toContain('hunter2');
    // A new page reads them again.
    runs.useRuns.setState({ runs: {}, counter: {}, loaded: {}, seq: {} });
    runs.loadRuns(REPO);
    expect(recs()[0]).toMatchObject({ stepId: 'build', state: 'pass' });
    expect(runs.useRuns.getState().counter[REPO]).toBe(1);
  });

  it('turn a run that was running when the page closed into a stopped run', () => {
    localStorage.setItem(
      RUNS_KEY + REPO,
      JSON.stringify({
        counter: 4,
        runs: [
          {
            id: 'a',
            n: 4,
            stepId: 'build',
            at: 1,
            ms: null,
            state: 'running',
            exit: null,
            tail: '',
            parts: [],
          },
        ],
      }),
    );
    runs.loadRuns(REPO);
    expect(recs()[0]?.state).toBe('stopped');
    expect(runs.useRuns.getState().counter[REPO]).toBe(4);
  });

  it('keep the newest runs of each step only', async () => {
    script({ build: { out: [], exit: 0 } });
    for (let i = 0; i < 15; i++) await runs.runStep(REPO, stepOf('build'), i + 1);
    const saved = JSON.parse(localStorage.getItem(RUNS_KEY + REPO) ?? '{}') as { runs: unknown[] };
    expect(saved.runs.length).toBe(12);
  });

  it('start over: forget the runs and read the repo again', async () => {
    script({ build: { out: [], exit: 0 } });
    await runs.runStep(REPO, stepOf('build'), 1);
    await runs.startOver(REPO);
    expect(recs()).toEqual([]);
    expect(localStorage.getItem(RUNS_KEY + REPO)).toBeNull();
    expect(usePlan.getState().byRepo[REPO]?.phase).toBe('ready');
    expect(runs.useLaunchUi.getState().sel[REPO]).toBe(1);
  });
});

describe('the plan', () => {
  it('says plainly when the engine has no launch path yet', async () => {
    answers.delete('launch.plan');
    usePlan.setState({ byRepo: {} });
    await loadPlan(REPO);
    const e = usePlan.getState().byRepo[REPO];
    expect(e).toMatchObject({ phase: 'error', old: true, plan: null });
    expect(e?.error).toBe(
      'This version of Moss cannot read the launch path of a repo yet. Update Moss.',
    );
  });

  it('keeps the plan on the screen while it is read again', async () => {
    const before = usePlan.getState().byRepo[REPO]?.plan;
    answers.set('launch.plan', () => {
      throw new KernelCallError('E_INTERNAL', 'It stopped.');
    });
    await loadPlan(REPO, true);
    const e = usePlan.getState().byRepo[REPO];
    expect(e?.plan).toBe(before);
    expect(e?.phase).toBe('ready');
  });
});
