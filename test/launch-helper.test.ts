/**
 * The assistant of the launch path (src/moss/launch/helper.ts and actions.ts), against a fake of
 * the store of the assistant panels. The launch path reaches the assistant only through the store
 * (`askIn`, `startSide`, `fetchThread`, `patchSession`, `setFocus`, `openSession`, `openAi`,
 * `useAi`, ...): here they are fakes, so no assistant runs.
 *
 * - Gusto keeps one launch session for each repo and assistant: the questions of every step go
 *   there, never into the chat in front of the panel, and the session is kept across restarts.
 * - A question opens the assistant pane on that session with its place attached ("Step 1 ·
 *   Build"): the plate shows the short words, and a follow-up carries the context of the place.
 * - A question carries the command, the tail of the output and the files that the step names.
 * - Each step keeps its questions as a list; one that comes while another runs waits in line.
 * - A setup lets the assistant run commands, each one asked first.
 * - "Write the launch files" and "Write the deploy script" start from the proposal of Enigma, and
 *   with no assistant they show that proposal in the preview as it is.
 * - A script for a real cloud is written in the preview and never run.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { answers, argsOf, KernelCallError, memoryStorage, names, resetKit } from './launch-kit.ts';

vi.mock('@engine', async () => (await import('./launch-kit.ts')).engineMock);

type FakeThread = {
  session: { id: string; repoId: string; provider: string; commands: boolean; model: null };
  turns: unknown[];
};

const ai = vi.hoisted(() => ({
  askIn: vi.fn(),
  startSide: vi.fn(),
  fetchThread: vi.fn(),
  patchSession: vi.fn(async () => ({ ok: true })),
  setFocus: vi.fn(),
  openSession: vi.fn(async () => {}),
  loadProviders: vi.fn(async () => {}),
  openAi: vi.fn(),
  state: null as null | { setState(p: unknown): void; getState(): Record<string, unknown> },
}));

vi.mock('../src/moss/ai/store.ts', async () => {
  const { create } = await import('zustand');
  const useAi = create(() => ({
    providers: null as unknown,
    problem: null as null | { message: string },
    provider: 'claude',
    profileOf: {} as Record<string, string>,
    threads: {} as Record<string, unknown>,
    current: {} as Record<string, string>,
    queue: {} as Record<string, unknown[]>,
    sent: {} as Record<string, unknown>,
  }));
  ai.state = useAi as never;
  return {
    useAi,
    askIn: ai.askIn,
    startSide: ai.startSide,
    fetchThread: ai.fetchThread,
    patchSession: ai.patchSession,
    setFocus: ai.setFocus,
    openSession: ai.openSession,
    loadProviders: ai.loadProviders,
    openAi: ai.openAi,
  };
});

(globalThis as { window?: unknown }).window ??= globalThis;
Object.defineProperty(globalThis, 'localStorage', { value: memoryStorage(), configurable: true });

const CLAUDE = {
  id: 'claude',
  installed: true,
  profiles: [{ id: 'default', auth: { signedIn: true }, hasKey: false }],
};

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
const askedAll = (where: string) => helper.useAsked.getState().byKey[key(where)] ?? [];
const asked = (where: string) => askedAll(where).at(-1);
const promptOf = (n = 0) => (ai.askIn.mock.calls[n] as [string, string])[1];

let started = 0;
const threads = new Map<string, FakeThread>();
function fakeThread(repoId: string): FakeThread {
  started += 1;
  const t: FakeThread = {
    session: { id: `s${started}`, repoId, provider: 'claude', commands: false, model: null },
    turns: [],
  };
  threads.set(t.session.id, t);
  return t;
}

beforeEach(() => {
  resetKit();
  localStorage.clear();
  started = 0;
  threads.clear();
  for (const f of [
    ai.askIn,
    ai.startSide,
    ai.fetchThread,
    ai.patchSession,
    ai.setFocus,
    ai.openSession,
    ai.openAi,
  ])
    f.mockClear();
  ai.askIn.mockReset();
  ai.askIn.mockResolvedValue('turn-1');
  ai.startSide.mockReset();
  ai.startSide.mockImplementation(async (repoId: string) => fakeThread(repoId));
  ai.fetchThread.mockReset();
  ai.fetchThread.mockImplementation(async (id: string) => threads.get(id) ?? null);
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
  ai.state?.setState({
    providers: [CLAUDE],
    problem: null,
    threads: {},
    current: {},
    queue: {},
    sent: {},
  });
});

describe('a question to the assistant', () => {
  it('Explain carries the command, the tail of the output and the files of the step', async () => {
    await actions.actOnStep(ask(true), 'explain');
    expect(ai.askIn).toHaveBeenCalledTimes(1);
    const [sessionId, prompt, files, tag, shown] = ai.askIn.mock.calls[0] as [
      string,
      string,
      string[],
      string,
      string,
    ];
    expect(sessionId).toBe('s1');
    // The plate in the pane shows the short words; "What was sent" folds out the prompt.
    expect(shown).toBe('Explain · Step 1 · Build');
    expect(prompt).toContain('Command: ./mvnw -q package (in the repo folder)');
    expect(prompt).toContain('cannot find symbol');
    expect(prompt).toContain('Do not change any file and do not run anything.');
    expect(files).toEqual(['pom.xml']);
    expect(asked('step-build')).toMatchObject({
      tag,
      kind: 'explain',
      label: 'Explain',
      sessionId: 's1',
      turnId: 'turn-1',
      problem: null,
    });
  });

  it('Fix finds the cause and makes the change with the tools of the assistant, each change for review', async () => {
    await actions.actOnStep(ask(true), 'fix');
    const prompt = promptOf();
    expect(prompt).toContain('Find the cause');
    expect(prompt).toContain('make the change');
    // With no tool for files, the files come in the form that the preview reads.
    expect(prompt).toContain('File: <path from the repo root>');
    expect(prompt).not.toContain('Do not change any file yourself');
    expect(asked('step-build')?.kind).toBe('fix');
  });

  it('asks for answers in Markdown', async () => {
    await actions.actOnStep(ask(true), 'explain');
    expect(promptOf()).toMatch(/Markdown/);
  });

  it('opens the pane on the launch session with the step attached', async () => {
    await actions.actOnStep(ask(true), 'explain');
    expect(ai.openSession).toHaveBeenCalledWith(threads.get('s1')?.session);
    expect(ai.openAi).toHaveBeenCalledWith('chat');
    const [sid, focus] = ai.setFocus.mock.calls[0] as [
      string,
      { label: string; wrap: (q: string) => { text: string; files: string[] } },
    ];
    expect(sid).toBe('s1');
    expect(focus.label).toBe('Step 1 · Build');
    // A follow-up in the pane carries the context of the step around your own words.
    const w = focus.wrap('why does it not compile?');
    expect(w.text).toContain('why does it not compile?');
    expect(w.text).toContain('Command: ./mvnw -q package');
    expect(w.text).toContain('cannot find symbol');
    expect(w.files).toEqual(['pom.xml']);
  });

  it('Ask opens the pane with the step attached and sends nothing', async () => {
    actions.askAboutStep(ask(true), null);
    await vi.waitFor(() => expect(ai.setFocus).toHaveBeenCalled());
    expect(ai.askIn).not.toHaveBeenCalled();
    expect(ai.openAi).toHaveBeenCalledWith('chat');
    expect((ai.setFocus.mock.calls[0] as [string, { label: string }])[1].label).toBe(
      'Step 1 · Build',
    );
  });

  it('the local cloud is attached with its emulator and port', async () => {
    actions.askAboutCloud(ask(true, 2), 'aws', null);
    await vi.waitFor(() => expect(ai.setFocus).toHaveBeenCalled());
    const focus = (
      ai.setFocus.mock.calls[0] as [
        string,
        { label: string; wrap: (q: string) => { text: string } },
      ]
    )[1];
    expect(focus.label).toBe('Local cloud · AWS');
    expect(focus.wrap('is it up?').text).toMatch(/the local cloud of my repo \(AWS, port \d+\)/);
  });

  it('a step keeps each of its questions, oldest first', async () => {
    await actions.actOnStep(ask(true), 'explain');
    ai.askIn.mockResolvedValue('turn-2');
    await actions.actOnStep(ask(true), 'fix');
    expect(askedAll('step-build').map((a) => [a.label, a.turnId])).toEqual([
      ['Explain', 'turn-1'],
      ['Fix', 'turn-2'],
    ]);
    expect(new Set(askedAll('step-build').map((a) => a.tag)).size).toBe(2);
  });

  it('says so when the assistant could not take the question, and not when it waits in line', async () => {
    ai.askIn.mockResolvedValue(null);
    ai.state?.setState({ problem: { message: 'Claude is not signed in on this Mac.' } });
    await actions.actOnStep(ask(true), 'explain');
    expect(asked('step-build')).toMatchObject({
      problem: 'Claude is not signed in on this Mac.',
      turnId: null,
    });
    ai.state?.setState({ problem: null });
    ai.askIn.mockImplementation(
      async (sid: string, text: string, files: string[], origin: string) => {
        ai.state?.setState({ queue: { [sid]: [{ text, files, origin }] } });
        return null;
      },
    );
    await actions.actOnStep(ask(true), 'explain');
    expect(asked('step-build')).toMatchObject({ problem: null, turnId: null, sessionId: 's1' });
  });

  it('with no assistant signed in, the pane opens on its accounts and nothing starts', async () => {
    ai.state?.setState({ providers: [{ ...CLAUDE, profiles: [] }] });
    await actions.actOnStep(ask(true), 'explain');
    expect(ai.startSide).not.toHaveBeenCalled();
    expect(ai.askIn).not.toHaveBeenCalled();
    expect(ai.openAi).toHaveBeenCalledWith('accounts');
    expect(asked('step-build')?.problem).toBe('No assistant can answer on this Mac now.');
  });
});

describe('the launch session', () => {
  it('every place asks in one session of its own, started once, never the chat in front', async () => {
    await Promise.all([
      actions.actOnStep(ask(true), 'explain'),
      actions.actOnCloud(ask(true), 'teach', 'aws'),
    ]);
    await actions.actOnStep(ask(true), 'fix');
    expect(ai.startSide).toHaveBeenCalledTimes(1);
    expect(ai.startSide).toHaveBeenCalledWith(REPO, 'claude', helper.LAUNCH_GROUP, 'default');
    expect(ai.askIn.mock.calls.map((c) => c[0])).toEqual(['s1', 's1', 's1']);
    expect(helper.launchSessionId(REPO)).toBe('s1');
  });

  it('is kept across restarts: the next question reads it again and starts none', async () => {
    await actions.actOnStep(ask(true), 'explain');
    ai.startSide.mockClear();
    await helper.restoreLaunch(REPO);
    expect(ai.fetchThread).toHaveBeenLastCalledWith('s1');
    await actions.actOnStep(ask(true), 'fix');
    expect(ai.startSide).not.toHaveBeenCalled();
  });

  it('starts again when its session is gone (deleted in the pane)', async () => {
    await actions.actOnStep(ask(true), 'explain');
    threads.clear();
    await actions.actOnStep(ask(true), 'fix');
    expect(ai.startSide).toHaveBeenCalledTimes(2);
    expect(helper.launchSessionId(REPO)).toBe('s2');
  });
});

describe('the commands', () => {
  it('"Set it up for me" lets the assistant run commands in the launch session, each one asked first', async () => {
    await actions.actOnCloud(ask(true, 2), 'auto', 'aws');
    expect(ai.patchSession).toHaveBeenCalledWith('s1', { commands: true });
    const prompt = promptOf();
    expect(prompt).toContain('compose.local.yml');
    expect(prompt).not.toContain('I did not allow terminals');
    expect(asked('cloud')).toMatchObject({ label: 'Set it up for me', kind: 'write' });
  });

  it('a question that only explains never turns commands on', async () => {
    await actions.actOnCloud(ask(true, 2), 'teach', 'aws');
    expect(ai.patchSession).not.toHaveBeenCalled();
  });
});

describe('the files that the assistant writes', () => {
  it('"Write the launch files" starts from the proposal of Enigma for the clouds that the code calls', async () => {
    await actions.actOnStep(ask(true, 2), 'launch');
    expect(argsOf('cloud.files')[0]).toEqual({ repoId: REPO, providers: ['aws'], heavy: false });
    const prompt = promptOf();
    expect(prompt).toContain('compose.local.yml');
    expect(prompt).toContain('scripts/run-local.sh');
    expect(prompt).toContain('File: compose.local.yml');
    expect(prompt).toContain('aws: S3 (src/App.java)');
    expect(preview.usePreview.getState().request).toBeNull();
    expect(asked('step-run')?.kind).toBe('write');
  });

  it('with no assistant, the proposal of Enigma shows in the preview as it is, and nothing is written', async () => {
    await actions.actOnStep(ask(false, 2), 'launch');
    expect(ai.askIn).not.toHaveBeenCalled();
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
    expect(promptOf()).toContain('Moss never runs it');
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

describe('what the node of a step shows of an answer', () => {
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
    expect(helper.answerOf(turn({ state: 'cancelled' }))?.error).toBe(
      'You stopped the reply. Nothing was written.',
    );
    // Changes that the assistant made with its own tools wait in its panel.
    expect(
      helper.answerOf(turn({ changes: [{ state: 'waiting' }, { state: 'kept' }] }))?.changes,
    ).toBe(1);
  });
});
