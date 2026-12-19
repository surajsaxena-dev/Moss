/**
 * The verdict of a proof run. The native runner decides how a run ended (done, failed,
 * cancelled); the counts that it reads in the output are a detail, and a part of the story when
 * the run did not end well. Each run below is the payload that the native runner gives for that
 * case (see `the_state_of_a_run_comes_first_and_its_counts_are_a_detail` and
 * `stopping_a_browser_run_stops_chrome_and_the_dev_server` in proof/tests.rs).
 */
import { describe, expect, it, vi } from 'vitest';
import type { ProofInfo } from '../src/moss/ai/kernel.ts';
import { boundVerdict, type ProofBinding, proofVerdict } from '../src/moss/ai/model.ts';

type Event = { event: string; seq: number; data: unknown };
const calls: Array<[string, Record<string, unknown>]> = [];
const answers = new Map<string, (args: Record<string, unknown>) => unknown>();
const listeners = new Set<(e: Event) => void>();
const emit = (event: string, data: unknown) => {
  for (const fn of [...listeners]) fn({ event, seq: 1, data });
};

vi.mock('@engine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@engine')>()),
  kernel: {
    state: 'online',
    call: async (name: string, args: Record<string, unknown> = {}) => {
      calls.push([name, args]);
      const answer = answers.get(name);
      if (!answer) throw new Error(`no answer for ${name}`);
      return answer(args);
    },
    onEvent: (fn: (e: Event) => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    onState: () => () => {},
  },
}));

const store = await import('../src/moss/ai/store.ts');
const { useCode } = await import('../src/moss/store.ts');
const { answerAsk, useAsk } = await import('../src/kernel/access.ts');
(globalThis as { window?: unknown }).window ??= globalThis;

type Step = ProofInfo['steps'][number];
const step = (
  name: Step['step'],
  state: Step['state'] = 'done',
  message: string | null = null,
) => ({
  step: name,
  state,
  message,
});
const STOPPED = 'You stopped the proof run.';

const proof = (over: Partial<ProofInfo> = {}): ProofInfo => ({
  id: 'pf_ab12cd34ef56',
  repoId: 'r_ab12cd34ef',
  state: 'done',
  command: 'pnpm test',
  files: 1,
  steps: [step('copy'), step('apply'), step('run'), step('clean', 'running')],
  startedAt: '2026-12-20T10:00:00Z',
  endedAt: '2026-12-20T10:00:05Z',
  exitCode: 0,
  durationMs: 5000,
  summary: { passed: 3, failed: 0, skipped: 1 },
  message: null,
  output: ' Tests  3 passed | 1 skipped (4)\n',
  browser: null,
  ...over,
});

const page = {
  path: '/',
  name: null,
  width: 1280,
  height: 800,
  console: [],
  errors: [],
  requests: [],
};

describe('01A: a run that did not pass never shows passed', () => {
  it('a stop before the first result', () => {
    const v = proofVerdict(
      proof({
        state: 'cancelled',
        steps: [step('copy'), step('apply'), step('run', 'failed', STOPPED), step('clean')],
        exitCode: null,
        summary: null,
        message: STOPPED,
        output: '',
      }),
    );
    expect(v.kind).toBe('stopped');
    expect(v.title).not.toMatch(/pass/i);
  });

  it('a stop after three passing tests', () => {
    const v = proofVerdict(
      proof({
        state: 'cancelled',
        steps: [step('copy'), step('apply'), step('run', 'failed', STOPPED), step('clean')],
        exitCode: null,
        summary: { passed: 3, failed: 0, skipped: 0 },
        message: STOPPED,
        output:
          '--- PASS: TestOne (0.00s)\n--- PASS: TestTwo (0.00s)\n--- PASS: TestThree (0.00s)\n',
      }),
    );
    expect(v.kind).toBe('stopped');
    expect(v.title).not.toMatch(/pass/i);
  });

  it('a stop during the browser check, after the tests passed', () => {
    const v = proofVerdict(
      proof({
        state: 'cancelled',
        steps: [
          step('copy'),
          step('apply'),
          step('run'),
          step('serve'),
          step('browse', 'failed', STOPPED),
          step('clean'),
        ],
        exitCode: 0,
        summary: { passed: 4, failed: 0, skipped: 0 },
        message: STOPPED,
        output: ' Tests  4 passed (4)\n',
        browser: { url: 'http://127.0.0.1:5173/', pages: [] },
      }),
    );
    expect(v.kind).toBe('stopped');
    expect(v.title).not.toMatch(/pass/i);
  });

  it('a process that fails with zero failed tests', () => {
    const v = proofVerdict(
      proof({
        state: 'failed',
        steps: [
          step('copy'),
          step('apply'),
          step('run', 'failed', 'The command ended with code 1.'),
          step('clean'),
        ],
        exitCode: 1,
        summary: { passed: 5, failed: 0, skipped: 0 },
        message: 'The command ended with code 1.',
        output: ' Tests  5 passed (5)\nError: an unhandled rejection\n',
      }),
    );
    expect(v.kind).toBe('failed');
    expect(v.title).not.toMatch(/pass/i);
  });

  it('a browser check that fails after the tests passed', () => {
    const message = 'The dev server did not answer: it ended with code 4.';
    const v = proofVerdict(
      proof({
        state: 'failed',
        steps: [
          step('copy'),
          step('apply'),
          step('run'),
          step('serve', 'failed', message),
          step('clean'),
        ],
        summary: { passed: 4, failed: 0, skipped: 0 },
        message,
        browser: { url: 'http://127.0.0.1:5173/', pages: [] },
      }),
    );
    expect(v.kind).toBe('failed');
    expect(v.title).not.toMatch(/pass/i);
  });

  it('control: a run that ended well with passing tests passes', () => {
    expect(proofVerdict(proof())).toMatchObject({ kind: 'passed', title: '3 passed' });
    const browser = proof({
      steps: [
        step('copy'),
        step('apply'),
        step('run'),
        step('serve'),
        step('browse'),
        step('clean'),
      ],
      browser: { url: 'http://127.0.0.1:5173/', pages: [page] },
    });
    expect(proofVerdict(browser).kind).toBe('passed');
  });
});

describe('01B: the native state first, the counts as a detail', () => {
  const stopped = (over: Partial<ProofInfo> = {}) =>
    proof({
      state: 'cancelled',
      steps: [step('copy'), step('apply'), step('run', 'failed', STOPPED), step('clean')],
      exitCode: null,
      summary: { passed: 3, failed: 0, skipped: 0 },
      message: STOPPED,
      ...over,
    });

  it('names a stop, and keeps its counts as a detail', () => {
    const v = proofVerdict(stopped());
    expect(v).toMatchObject({ kind: 'stopped', title: 'The run stopped' });
    expect(v.detail).toContain(STOPPED);
    expect(v.detail).toContain('3 passed and 0 failed before the stop');
    // A stop by Moss says why.
    const gone = proofVerdict(stopped({ message: 'The screen of this run went away.' }));
    expect(gone.detail).toContain('The screen of this run went away.');
  });

  it('names a failure by its failed tests, or by the reason of the runner', () => {
    const failing = proof({
      state: 'failed',
      steps: [step('copy'), step('apply'), step('run', 'failed', 'The command ended with code 3.')],
      exitCode: 3,
      summary: { passed: 1, failed: 2, skipped: 0 },
      message: 'The command ended with code 3.',
    });
    expect(proofVerdict(failing)).toMatchObject({ kind: 'failed', title: '2 tests failed' });
    const quiet = { ...failing, summary: { passed: 5, failed: 0, skipped: 0 } };
    expect(proofVerdict(quiet)).toMatchObject({
      kind: 'failed',
      title: 'The run failed',
      detail: 'The command ended with code 3.',
    });
    const timeout = { ...failing, summary: null, exitCode: null, message: null };
    expect(proofVerdict(timeout)).toMatchObject({ kind: 'failed', title: 'The run failed' });
  });

  it('tells a command with no test results from passed tests', () => {
    const built = proof({ summary: null, command: 'pnpm build', output: 'built in 2.1s\n' });
    expect(proofVerdict(built)).toMatchObject({
      kind: 'no-tests',
      title: 'The command succeeded',
      detail: 'Moss found no test results in its output.',
    });
    // Skipped tests only: nothing passed.
    const skipped = proof({ summary: { passed: 0, failed: 0, skipped: 4 } });
    expect(proofVerdict(skipped)).toMatchObject({ kind: 'no-tests' });
    expect(proofVerdict(skipped).detail).toContain('4 skipped');
  });

  it('never passes a run that ended well but reports failed tests', () => {
    const v = proofVerdict(proof({ summary: { passed: 4, failed: 1, skipped: 0 } }));
    expect(v).toMatchObject({ kind: 'failed', title: '1 test failed' });
  });

  it('gives no verdict for an unknown state or a run whose checks did not all end well', () => {
    const odd = proofVerdict(proof({ state: 'paused' as ProofInfo['state'] }));
    expect(odd.kind).toBe('unknown');
    expect(odd.title).not.toMatch(/pass/i);
    const cases: Array<Partial<ProofInfo>> = [
      // No run step.
      { steps: [step('copy'), step('apply')] },
      // A step that did not end.
      { steps: [step('copy'), step('apply'), step('run', 'running')] },
      // A browser run with no browser check.
      { steps: [step('copy'), step('apply'), step('run')], browser: { url: 'x', pages: [] } },
      // A code that is not 0.
      { exitCode: 2 },
      { exitCode: null },
    ];
    for (const over of cases) expect(proofVerdict(proof(over)).kind).toBe('unknown');
  });
});

describe('01B: a late snapshot never changes how a run ended', () => {
  const ID = 'pf_ab12cd34ef56';
  const tick = () => new Promise<void>((r) => setTimeout(r, 0));
  const shown = () => store.useAi.getState().proofs[ID] as ProofInfo;
  const cancelled = proof({
    state: 'cancelled',
    steps: [step('copy'), step('apply'), step('run', 'failed', STOPPED), step('clean')],
    exitCode: null,
    summary: { passed: 3, failed: 0, skipped: 0 },
    message: STOPPED,
  });

  function start(): void {
    answers.clear();
    answers.set('bus.subscribe', () => ({}));
    store.useAi.setState({
      proof: ID,
      proofs: { [ID]: proof({ state: 'running', exitCode: null, summary: null, endedAt: null }) },
    });
    store.listen();
  }

  it('a success that comes after the stop is ignored', async () => {
    start();
    answers.set('proof.get', () => ({ proof: cancelled }));
    emit('proof.event', { id: ID, kind: 'result' });
    await tick();
    expect(shown().state).toBe('cancelled');
    answers.set('proof.get', () => ({ proof: proof() }));
    emit('proof.event', { id: ID, kind: 'step' });
    await tick();
    expect(shown().state).toBe('cancelled');
    expect(proofVerdict(shown()).kind).toBe('stopped');
  });

  it('a slow answer from before the end does not bring the run back', async () => {
    start();
    let late: (v: unknown) => void = () => {};
    answers.set('proof.get', () => new Promise((r) => (late = r)));
    emit('proof.event', { id: ID, kind: 'output' });
    answers.set('proof.get', () => ({ proof: cancelled }));
    emit('proof.event', { id: ID, kind: 'result' });
    await tick();
    expect(shown().state).toBe('cancelled');
    late({ proof: proof({ state: 'running', summary: { passed: 3, failed: 0, skipped: 0 } }) });
    await tick();
    expect(shown().state).toBe('cancelled');
  });

  it('the steps that come after the end still arrive', async () => {
    start();
    answers.set('proof.get', () => ({ proof: cancelled }));
    emit('proof.event', { id: ID, kind: 'result' });
    await tick();
    const clean = { ...cancelled, steps: [...cancelled.steps.slice(0, 3), step('clean')] };
    answers.set('proof.get', () => ({ proof: clean }));
    emit('proof.event', { id: ID, kind: 'step' });
    await tick();
    expect(shown().steps.at(-1)).toEqual(step('clean'));
  });
});

describe('01C: a result counts only for the change that it tested', () => {
  const REPO = 'r_ab12cd34ef';
  const RECEIPT = {
    patch: 'p'.repeat(64),
    checks: 'c'.repeat(64),
    base: 'b'.repeat(64),
    toolchain: 't'.repeat(64),
  };
  const passed = proof({ repoId: REPO, receipt: RECEIPT });
  const loose = {
    id: 'sg_one111',
    repoId: REPO,
    from: 'security' as const,
    path: 'src/a.ts',
    summary: '',
    isNew: false,
    baseSha: 's1',
    edits: [
      { old: 'a()', new: 'b()' },
      { old: 'c()', new: 'd()' },
    ],
    diff: '',
    added: 2,
    removed: 2,
    createdAt: '2026-12-20T10:00:00Z',
    state: 'waiting' as const,
  };
  /** The changes that the run tested: both hunks on the file as it is on disk. */
  const tested = [{ path: 'src/a.ts', content: 'b()\nd()\n' }];

  function setup(): void {
    calls.length = 0;
    answers.clear();
    answers.set('fs.read', () => ({ content: 'a()\nc()\n', encoding: 'utf8', sha: 's1' }));
    // The native check compares the prints of the changes; here, the changes themselves.
    answers.set('proof.check', (a) => ({
      bound: true,
      stale: JSON.stringify(a.changes) === JSON.stringify(tested) ? [] : ['patch'],
    }));
    store.useAi.setState({
      threads: {},
      loose: [loose],
      skipped: {},
      proof: passed.id,
      proofs: {},
    });
    useCode.setState({ tabs: [] });
  }

  it('shows a pass only while the run matches the change of now', () => {
    const v = proofVerdict(passed);
    expect(boundVerdict(v, { state: 'fresh' })).toEqual(v);
    const unconfirmed: ProofBinding[] = [
      { state: 'checking' },
      { state: 'stale', stale: ['patch'] },
      { state: 'unbound' },
    ];
    for (const b of unconfirmed) {
      const shown = boundVerdict(v, b);
      expect(shown.kind).not.toBe('passed');
      expect(shown.title).not.toMatch(/pass/i);
    }
    expect(boundVerdict(v, { state: 'stale', stale: ['patch', 'base', 'toolchain'] })).toEqual({
      kind: 'stale',
      title: 'Out of date',
      detail:
        '3 passed for an earlier version: the kept hunks changed, the project changed and a program of the toolchain changed. Run the proof again.',
    });
    expect(boundVerdict(v, { state: 'unbound' }).title).toBe('Historical result');
    // A command that succeeded with no tests is bound the same way.
    const built = proofVerdict(proof({ summary: null }));
    expect(boundVerdict(built, { state: 'stale', stale: ['unsaved'] }).kind).toBe('stale');
    // A failure or a stop makes no claim: nothing to withdraw.
    const failing = proofVerdict(proof({ state: 'failed', exitCode: 1 }));
    expect(boundVerdict(failing, { state: 'unbound' })).toEqual(failing);
  });

  it('a run of the waiting change is fresh; skipping a hunk makes it out of date', async () => {
    setup();
    expect(await store.proofBinding(REPO, passed)).toEqual({ state: 'fresh' });
    const sent = calls.filter(([n]) => n === 'proof.check').map(([, a]) => a);
    expect(sent).toEqual([{ proofId: passed.id, changes: tested }]);
    store.toggleHunk(loose.id, 1);
    const b = await store.proofBinding(REPO, passed);
    expect(b).toEqual({ state: 'stale', stale: ['patch'] });
    expect(boundVerdict(proofVerdict(passed), b).kind).toBe('stale');
    store.toggleHunk(loose.id, 1);
    expect(await store.proofBinding(REPO, passed)).toEqual({ state: 'fresh' });
  });

  it('an unsaved edit in the editor makes it out of date', async () => {
    setup();
    useCode.setState({
      tabs: [{ id: `${REPO}:src/b.ts`, repoId: REPO, path: 'src/b.ts', dirty: true }] as never,
    });
    expect(await store.proofBinding(REPO, passed)).toEqual({ state: 'stale', stale: ['unsaved'] });
  });

  it('passes on what the kernel says changed: the project and the toolchain', async () => {
    setup();
    answers.set('proof.check', () => ({ bound: true, stale: ['base', 'toolchain'] }));
    expect(await store.proofBinding(REPO, passed)).toEqual({
      state: 'stale',
      stale: ['base', 'toolchain'],
    });
  });

  it('keeps a run that the kernel cannot match as history', async () => {
    setup();
    // No receipt (an older engine, or a run that ended before its copy): no call at all.
    expect(await store.proofBinding(REPO, proof({ receipt: null }))).toEqual({ state: 'unbound' });
    expect(await store.proofBinding(REPO, proof({ receipt: undefined }))).toEqual({
      state: 'unbound',
    });
    expect(calls.filter(([n]) => n === 'proof.check')).toHaveLength(0);
    answers.set('proof.check', () => ({ bound: false, stale: [] }));
    expect(await store.proofBinding(REPO, passed)).toEqual({ state: 'unbound' });
    // The kernel forgot the run (it keeps the last ten).
    answers.set('proof.check', () => {
      throw new Error('No proof run has this id.');
    });
    expect(await store.proofBinding(REPO, passed)).toEqual({ state: 'unbound' });
  });

  it('no result authorizes a write: the write still asks for its consent', async () => {
    setup();
    store.useAi.setState({ proofs: { [passed.id]: passed } });
    expect(await store.proofBinding(REPO, passed)).toEqual({ state: 'fresh' });
    const writing = store.writeChange(REPO, { change: loose, sessionId: null, provider: null });
    await new Promise<void>((r) => setTimeout(r, 0));
    expect(useAsk.getState().queue).toContainEqual(
      expect.objectContaining({ repoId: REPO, scope: 'write' }),
    );
    answerAsk(REPO, 'write', false);
    expect(await writing).toBe(false);
    expect(calls.map(([n]) => n)).not.toContain('fs.write');
    expect(store.useAi.getState().loose[0]?.state).toBe('waiting');
  });
});
