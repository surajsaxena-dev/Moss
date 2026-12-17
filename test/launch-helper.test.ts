/**
 * The assistant beside each step (src/moss/launch/helper.ts and actions.ts), against a fake of the
 * store of the assistant panels. The launch path reaches the assistant only through `ask`,
 * `loadProviders`, `openAi` and `useAi`: here they are fakes, so no assistant runs.
 *
 * - A question carries the command, the tail of the output and the files that the step names.
 * - Explain and Fix ask; "Write the launch files" and "Write the deploy script" start from the
 *   proposal of Enigma, and with no assistant they show that proposal in the preview as it is.
 * - A script for a real cloud is written in the preview and never run.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { answers, argsOf, KernelCallError, memoryStorage, names, resetKit } from './launch-kit.ts';

vi.mock('@engine', async () => (await import('./launch-kit.ts')).engineMock);

const ai = vi.hoisted(() => ({
  ask: vi.fn(),
  loadProviders: vi.fn(async () => {}),
  openAi: vi.fn(),
  state: null as null | { setState(p: unknown): void; getState(): unknown },
}));

vi.mock('../src/moss/ai/store.ts', async () => {
  const { create } = await import('zustand');
  const useAi = create(() => ({
    providers: null as unknown,
    problem: null as null | { message: string },
    provider: 'claude',
    threads: {} as Record<string, unknown>,
    current: {} as Record<string, string>,
  }));
  ai.state = useAi as never;
  return { useAi, ask: ai.ask, loadProviders: ai.loadProviders, openAi: ai.openAi };
});

(globalThis as { window?: unknown }).window ??= globalThis;
Object.defineProperty(globalThis, 'localStorage', { value: memoryStorage(), configurable: true });

const { useAccess } = await import('../src/kernel/access.ts');
const helper = await import('../src/moss/launch/helper.ts');
const actions = await import('../src/moss/launch/actions.ts');
const preview = await import('../src/moss/launch/preview.ts');
const { deriveSteps } = await import('../src/moss/launch/model.ts');
const { readPlan } = await import('../src/moss/launch/contract.ts');

const REPO = 'r_abcdefgh';

const PLAN = readPlan({
  steps: [
    {
      id: 'build',
      name: 'Build',
      does: 'Builds.',
      command: './mvnw -q package',
      cwd: '',
      needs: ['shell'],
      facts: [{ text: 'Makes the jar', source: 'pom.xml', level: 'ok' }],
      why: 'Why.',
      runnable: true,
      taskId: 'maven::build',
    },
    {
      id: 'run',
      name: 'Run locally',
      does: 'Starts it.',
      command: null,
      cwd: '',
      needs: ['shell'],
      facts: [{ text: 'No way to start it here yet', source: '', level: 'warn' }],
      why: 'Why.',
      runnable: false,
      taskId: null,
    },
    {
      id: 'ship',
      name: 'Ship',
      does: 'Rehearses.',
      command: 'sh scripts/deploy.sh --target local',
      cwd: '',
      needs: ['shell'],
      facts: [],
      why: 'Why.',
      runnable: false,
      taskId: null,
    },
  ],
});

const RUN = {
  id: 'r1',
  n: 1,
  stepId: 'build',
  at: 1,
  ms: 9000,
  state: 'fail' as const,
  exit: 1,
  tail: 'cannot find symbol\n  Payment.amount()',
  parts: [],
  termId: null,
  ports: [],
};

function ask(ready: boolean, n = 1): import('../src/moss/launch/actions.ts').StepAsk {
  const views = deriveSteps(PLAN?.steps ?? [], [RUN], { shell: true, write: true });
  return {
    repoId: REPO,
    repoName: 'orders-service',
    views,
    n,
    files: ['pom.xml', 'src/App.java'],
    ready,
  };
}

const key = (where: string) => helper.askedKey(REPO, where);
const asked = (where: string) => helper.useAsked.getState().byKey[key(where)];

beforeEach(() => {
  resetKit();
  ai.ask.mockReset();
  ai.ask.mockResolvedValue('turn-1');
  helper.useAsked.setState({ byKey: {} });
  preview.cancelPreview();
  useAccess.setState({
    repos: { [REPO]: { repoId: REPO, agent: false, write: true, shell: true } },
    asking: {},
  });
  answers.set('cloud.detect', () => ({
    providers: [
      { provider: 'aws', services: [{ name: 'S3', file: 'src/App.java' }], sdks: [], files: [] },
    ],
  }));
  answers.set('cloud.files', () => ({
    files: [
      {
        path: 'compose.local.yml',
        text: 'services:\n  aws: {}\n',
        why: 'The emulators',
        explain: [],
      },
    ],
    gitignore: { file: '.gitignore', line: '.env.local', needed: false, why: 'Git ignores it.' },
  }));
  answers.set('ship.files', () => ({
    files: [{ path: 'scripts/deploy.sh', text: '#!/bin/sh\n', why: 'Two targets', explain: [] }],
    app: 'orders-service',
    port: 8080,
  }));
  answers.set('fs.read', () => {
    throw new KernelCallError('E_NOT_FOUND', 'No such file.');
  });
  ai.state?.setState({ providers: null, problem: null, threads: {}, current: {} });
});

describe('a question to the assistant', () => {
  it('Explain carries the command, the tail of the output and the files of the step', async () => {
    await actions.actOnStep(ask(true), 'explain');
    expect(ai.ask).toHaveBeenCalledTimes(1);
    const [repoId, prompt, files] = ai.ask.mock.calls[0] as [string, string, string[]];
    expect(repoId).toBe(REPO);
    expect(prompt).toContain('Command: ./mvnw -q package (in the repo folder)');
    expect(prompt).toContain('cannot find symbol');
    expect(prompt).toContain('Do not change any file and do not run anything.');
    expect(files).toEqual(['pom.xml']);
    expect(asked('step-build')).toMatchObject({
      kind: 'explain',
      label: 'Explain',
      turnId: 'turn-1',
    });
  });

  it('Fix asks for the cause and for the files of the change, in the form that the preview reads', async () => {
    await actions.actOnStep(ask(true), 'fix');
    const prompt = (ai.ask.mock.calls[0] as [string, string])[1];
    expect(prompt).toContain('Find the cause');
    expect(prompt).toContain('File: <path from the repo root>');
    expect(prompt).toContain('Do not change any file yourself');
    expect(asked('step-build')?.kind).toBe('fix');
  });

  it('your own question goes with the step', async () => {
    await actions.askStep(ask(true), 'why does it not compile?');
    expect((ai.ask.mock.calls[0] as [string, string])[1]).toContain('why does it not compile?');
    expect(asked('step-build')?.label).toBe('Your question');
  });

  it('says so when the assistant could not take the question, and when it waits in line', async () => {
    ai.ask.mockResolvedValue(null);
    ai.state?.setState({ problem: { message: 'No assistant is signed in.' } });
    await actions.actOnStep(ask(true), 'explain');
    expect(asked('step-build')).toMatchObject({
      problem: 'No assistant is signed in.',
      queued: false,
    });
    ai.state?.setState({ problem: null });
    await actions.actOnStep(ask(true), 'explain');
    expect(asked('step-build')).toMatchObject({ problem: null, queued: true });
  });
});

describe('the files that the assistant writes', () => {
  it('"Write the launch files" starts from the proposal of Enigma for the clouds that the code calls', async () => {
    await actions.actOnStep(ask(true, 2), 'launch');
    expect(argsOf('cloud.files')[0]).toEqual({ repoId: REPO, providers: ['aws'], heavy: false });
    const prompt = (ai.ask.mock.calls[0] as [string, string])[1];
    expect(prompt).toContain('compose.local.yml');
    expect(prompt).toContain('scripts/run-local.sh');
    expect(prompt).toContain('File: compose.local.yml');
    expect(prompt).toContain('aws: S3 (src/App.java)');
    expect(preview.usePreview.getState().request).toBeNull();
    expect(asked('step-run')?.kind).toBe('write');
  });

  it('with no assistant, the proposal of Enigma shows in the preview as it is, and nothing is written', async () => {
    await actions.actOnStep(ask(false, 2), 'launch');
    expect(ai.ask).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(preview.usePreview.getState().request?.who).toBe('cloud'));
    expect(preview.usePreview.getState().items.map((f) => f.path)).toEqual(['compose.local.yml']);
    expect(names()).not.toContain('fs.write');
  });

  it('"Write the deploy script" does the same with ship.files', async () => {
    await actions.actOnStep(ask(false, 3), 'deploy');
    await vi.waitFor(() => expect(preview.usePreview.getState().request?.who).toBe('ship'));
    expect(preview.usePreview.getState().items.map((f) => f.path)).toEqual(['scripts/deploy.sh']);
    preview.cancelPreview();
    await actions.actOnStep(ask(true, 3), 'deploy');
    expect((ai.ask.mock.calls[0] as [string, string])[1]).toContain('Moss never runs it');
  });

  it('a script for a real cloud is written in the preview and never run', async () => {
    await actions.writeShipScript(REPO);
    await vi.waitFor(() => expect(preview.usePreview.getState().request?.who).toBe('ship'));
    expect(names()).not.toContain('run.start');
    expect(names()).not.toContain('containers.compose.run');
  });

  it('with no cloud service in the code and no assistant, Moss says what to do and shows nothing', async () => {
    answers.set('cloud.detect', () => ({ providers: [] }));
    await actions.actOnStep(ask(false, 2), 'launch');
    expect(names()).not.toContain('cloud.files');
    expect(preview.usePreview.getState().request).toBeNull();
  });
});

describe('the answer in the card', () => {
  const turn = (over: Record<string, unknown> = {}) =>
    ({
      id: 't',
      prompt: 'p',
      at: '',
      text: 'The build fails on one line.\n\nFile: src/App.java\n```java\nclass App {}\n```\n\nThe class had no body.',
      thinking: '',
      steps: [],
      changes: [],
      usage: {},
      state: 'done',
      error: null,
      waiting: null,
      limit: null,
      resetsAt: null,
      finishedAt: null,
      seq: 0,
      ...over,
    }) as never;

  it('splits the words from the files, which wait for the preview', () => {
    expect(helper.answerOf(turn())).toMatchObject({
      words: 'The build fails on one line.\n\nThe class had no body.',
      files: [{ path: 'src/App.java', text: 'class App {}\n' }],
      running: false,
      waiting: false,
      changes: 0,
      error: null,
    });
    expect(helper.answerOf(null)).toBeNull();
  });

  it('says that the assistant is answering, waits for a permission, or failed', () => {
    expect(helper.answerOf(turn({ state: 'running' }))?.running).toBe(true);
    expect(helper.answerOf(turn({ waiting: { kind: 'approval' } }))?.waiting).toBe(true);
    expect(
      helper.answerOf(turn({ state: 'failed', error: { code: 'auth', message: 'Sign in again.' } }))
        ?.error,
    ).toBe('Sign in again.');
    expect(helper.answerOf(turn({ state: 'cancelled' }))?.error).toBe('The question was stopped.');
    // Changes that the assistant made with its own tools wait in its panel.
    expect(
      helper.answerOf(turn({ changes: [{ state: 'waiting' }, { state: 'kept' }] }))?.changes,
    ).toBe(1);
  });
});
