/**
 * The store of the assistant panels with a fake kernel:
 *
 * - the events of a turn: the plan, the steps that Auto ran on its own, the mode of a turn;
 * - a switch to Keep or Auto asks for its consents once, and a "no" leaves the mode as it was;
 * - a sign-in is one card and one terminal, and it closes by itself after exit code 0;
 * - the list of models: an older answer never replaces a newer one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

class KernelCallError extends Error {
  code: string;
  details: Record<string, unknown> | undefined;
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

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
      if (!answer)
        throw new KernelCallError('E_UNKNOWN_CALL', `The kernel has no syscall "${name}".`);
      return answer(args);
    },
    onEvent: (fn: (e: Event) => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    onState: () => () => {},
  },
}));

const { answerAsk, useAccess, useAsk } = await import('../src/kernel/access.ts');
const { reduceEvent, newTurn, turnOfRecord } = await import('../src/moss/ai/model.ts');
const store = await import('../src/moss/ai/store.ts');
const { signinKey } = await import('../src/moss/ai/signin.ts');
// The store uses the timers of the page, after its modules are in.
(globalThis as { window?: unknown }).window ??= globalThis;

type Thread = import('../src/moss/ai/model.ts').Thread;
type SessionInfo = import('../src/moss/ai/model.ts').SessionInfo;

const REPO = 'r_ab12cd34ef';
const session = (over: Partial<SessionInfo> = {}): SessionInfo => ({
  id: 'as_abc123',
  provider: 'claude',
  profileId: 'default',
  repoId: REPO,
  title: '',
  model: null,
  effort: null,
  mode: 'ask',
  commands: false,
  budget: { maxUsd: null, maxTokens: null },
  state: 'idle',
  usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: null, turns: 0 },
  parent: null,
  createdAt: '2026-10-25T10:00:00Z',
  updatedAt: '2026-10-25T10:00:00Z',
  ...over,
});
const thread = (over: Partial<SessionInfo> = {}): Thread => ({ session: session(over), turns: [] });
const called = (name: string) => calls.filter(([n]) => n === name);
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

beforeEach(() => {
  calls.length = 0;
  answers.clear();
  listeners.clear();
  useAccess.setState({ repos: {}, asking: {} });
  useAsk.setState({ queue: [] });
  store.useAi.setState({
    threads: { as_abc123: thread() },
    current: { [`${REPO}:claude`]: 'as_abc123' },
    sessions: [session()],
    signins: {},
    providers: null,
    deepAt: null,
    reading: false,
    problem: null,
    provider: 'claude',
    profileOf: {},
    held: {},
  });
  answers.set('repo.access', () => ({
    access: [{ repoId: REPO, agent: true, write: false, shell: false }],
  }));
  answers.set('repo.allow', (a) => ({
    access: {
      repoId: REPO,
      agent: true,
      write: a.scope === 'write' || useAccess.getState().repos[REPO]?.write === true,
      shell: a.scope === 'shell' || useAccess.getState().repos[REPO]?.shell === true,
    },
  }));
  answers.set('assist.session.update', (a) => ({
    session: { ...session(), ...(a as object), id: 'as_abc123', repoId: REPO },
  }));
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the events of a turn', () => {
  let seq = 0;
  const ev = (kind: string, data: Record<string, unknown> = {}) => ({
    sessionId: 'as_abc123',
    turnId: 'at_t1',
    seq: ++seq,
    kind,
    ...data,
  });
  const run = (...events: ReturnType<typeof ev>[]) => events.reduce(reduceEvent, thread());

  it('keeps the mode that a turn ran in, and the plan that it ended with', () => {
    seq = 0;
    const t = run(
      ev('turn', { prompt: 'Plan the fix', at: '', mode: 'plan' }),
      ev('text', { delta: '1. Read it\n2. Fix it' }),
      ev('plan', { text: '1. Read it\n2. Fix it' }),
      ev('done', {
        state: 'done',
        usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1, costUsd: null },
      }),
    );
    expect(t.turns[0]?.mode).toBe('plan');
    expect(t.turns[0]?.plan).toBe('1. Read it\n2. Fix it');
    expect(t.session.state).toBe('idle');
  });

  it('marks a step that Auto ran on its own, and keeps the mark through later updates', () => {
    seq = 0;
    const t = run(
      ev('turn', { prompt: 'Look', at: '', mode: 'auto' }),
      ev('step', {
        stepId: 's1',
        tool: 'Bash',
        target: 'git status',
        state: 'running',
        auto: true,
      }),
      ev('step', { stepId: 's1', tool: 'Bash', target: 'git status', state: 'done' }),
      ev('step', { stepId: 's2', tool: 'Bash', target: 'pnpm test', state: 'done' }),
    );
    const steps = t.turns[0]?.steps ?? [];
    expect(steps[0]).toMatchObject({ id: 's1', state: 'done', auto: true });
    expect(steps[1]?.auto).toBeUndefined();
  });

  it('reads the plan and the mode of a turn that the kernel kept', () => {
    const turn = turnOfRecord({
      id: 'at_1',
      prompt: 'p',
      at: 'x',
      mode: 'plan',
      plan: 'Do it',
      state: 'done',
    });
    expect(turn).toMatchObject({ mode: 'plan', plan: 'Do it' });
    expect(turnOfRecord({ id: 'at_2', mode: 'bypass' }).mode).toBeNull();
    expect(newTurn('at_3', '', '').plan).toBeNull();
  });
});

describe('the mode of a session', () => {
  it('changes to Plan or Ask with no question', async () => {
    const r = await store.patchSession('as_abc123', { mode: 'plan' });
    expect(r).toEqual({ ok: true });
    expect(useAsk.getState().queue).toEqual([]);
    expect(called('repo.allow')).toHaveLength(0);
    expect(store.useAi.getState().threads.as_abc123?.session.mode).toBe('plan');
  });

  it('asks for "write" once before Keep, then changes the mode', async () => {
    const done = store.patchSession('as_abc123', { mode: 'keep' });
    await tick();
    await tick();
    expect(useAsk.getState().queue.map((q) => q.scope)).toEqual(['write']);
    expect(useAsk.getState().queue[0]?.why).toMatch(/^Keep writes/);
    // Nothing is sent to the kernel before the answer.
    expect(called('assist.session.update')).toHaveLength(0);
    answerAsk(REPO, 'write', true);
    expect(await done).toEqual({ ok: true });
    expect(called('repo.allow').map(([, a]) => a.scope)).toEqual(['write']);
    expect(called('assist.session.update')[0]?.[1]).toMatchObject({
      sessionId: 'as_abc123',
      mode: 'keep',
    });
    expect(store.useAi.getState().threads.as_abc123?.session.mode).toBe('keep');
  });

  it('asks for "write" and then "shell" before Auto', async () => {
    const done = store.patchSession('as_abc123', { mode: 'auto' });
    await tick();
    await tick();
    expect(useAsk.getState().queue.map((q) => q.scope)).toEqual(['write']);
    answerAsk(REPO, 'write', true);
    await tick();
    await tick();
    await tick();
    expect(useAsk.getState().queue.map((q) => q.scope)).toEqual(['shell']);
    answerAsk(REPO, 'shell', true);
    expect(await done).toEqual({ ok: true });
    expect(called('repo.allow').map(([, a]) => a.scope)).toEqual(['write', 'shell']);
    expect(store.useAi.getState().threads.as_abc123?.session.mode).toBe('auto');
  });

  it('does not ask again for a consent that the repo gave', async () => {
    answers.set('repo.access', () => ({
      access: [{ repoId: REPO, agent: true, write: true, shell: false }],
    }));
    const r = await store.patchSession('as_abc123', { mode: 'keep' });
    expect(r).toEqual({ ok: true });
    expect(useAsk.getState().queue).toEqual([]);
    expect(called('repo.allow')).toHaveLength(0);
  });

  it('keeps the mode when you say no, and says why', async () => {
    const done = store.patchSession('as_abc123', { mode: 'keep' });
    await tick();
    await tick();
    answerAsk(REPO, 'write', false);
    expect(await done).toEqual({
      ok: false,
      message: 'Keep needs Allow changes for this repo. The mode stays.',
    });
    expect(called('assist.session.update')).toHaveLength(0);
    expect(store.useAi.getState().threads.as_abc123?.session.mode).toBe('ask');
  });

  it('keeps the mode when the native dialog says no', async () => {
    answers.set('repo.allow', () => {
      throw new KernelCallError('E_CONFIRM_DENIED', 'You did not allow it.');
    });
    const done = store.patchSession('as_abc123', { mode: 'keep' });
    await tick();
    await tick();
    answerAsk(REPO, 'write', true);
    const r = await done;
    expect(r.ok).toBe(false);
    expect(called('assist.session.update')).toHaveLength(0);
  });

  it('gives the words of the kernel back when it refuses a level', async () => {
    answers.set('assist.session.update', () => {
      throw new KernelCallError(
        'E_INVALID',
        'The level "ultra" is not one of the levels of opus: low, medium, high, xhigh, max.',
      );
    });
    const r = await store.patchSession('as_abc123', { effort: 'ultra' });
    expect(r).toEqual({
      ok: false,
      message: 'The level "ultra" is not one of the levels of opus: low, medium, high, xhigh, max.',
    });
  });

  it('sends Auto as null, and takes the session as the kernel gives it back', async () => {
    answers.set('assist.session.update', () => ({
      session: { ...session({ model: 'haiku' }), effort: null },
    }));
    await store.patchSession('as_abc123', { model: 'haiku' });
    expect(called('assist.session.update')[0]?.[1]).toEqual({
      sessionId: 'as_abc123',
      model: 'haiku',
    });
    // The model has no such level, so the kernel set Auto: the page shows what the kernel says.
    expect(store.useAi.getState().threads.as_abc123?.session).toMatchObject({
      model: 'haiku',
      effort: null,
    });
    await store.patchSession('as_abc123', { effort: null });
    expect(called('assist.session.update')[1]?.[1]).toEqual({
      sessionId: 'as_abc123',
      effort: null,
    });
  });

  it('starts a plan in Ask: the mode first, then the words that start it', async () => {
    answers.set('assist.send', () => ({ turnId: 'at_new' }));
    const r = await store.startPlan('as_abc123', 'ask');
    expect(r).toEqual({ ok: true });
    expect(called('assist.session.update')[0]?.[1]).toMatchObject({ mode: 'ask' });
    expect(called('assist.send')[0]?.[1]).toMatchObject({
      sessionId: 'as_abc123',
      text: 'Start this plan. Follow its steps in order.',
    });
  });

  it('does not start a plan in Keep when the consent is refused', async () => {
    answers.set('assist.send', () => ({ turnId: 'at_new' }));
    const done = store.startPlan('as_abc123', 'keep');
    await tick();
    await tick();
    answerAsk(REPO, 'write', false);
    const r = await done;
    expect(r.ok).toBe(false);
    expect(called('assist.send')).toHaveLength(0);
  });

  it('starts a copy of a session in Ask', async () => {
    answers.set('assist.session.fork', () => ({
      session: session({ id: 'as_copy01', mode: 'auto' }),
    }));
    answers.set('assist.session.get', () => ({
      session: session({ id: 'as_copy01', mode: 'auto' }),
      turns: [],
    }));
    answers.set('assist.session.update', (a) => ({
      session: session({ id: 'as_copy01', mode: a.mode as 'ask' }),
    }));
    await store.forkAt('as_abc123', 'at_1');
    expect(called('assist.session.update')[0]?.[1]).toEqual({
      sessionId: 'as_copy01',
      mode: 'ask',
    });
    expect(store.useAi.getState().threads.as_copy01?.session.mode).toBe('ask');
  });
});

describe('signing in inside Moss', () => {
  const KEY = signinKey('login', 'claude', 'default');
  const TERM = {
    terminal: { id: 't_login1', repoId: REPO, state: 'running', exitCode: null },
    scrollback:
      'Opening your browser.\r\nhttps://claude.ai/oauth/authorize?code=true\r\nPaste the code here: ',
    seq: 3,
  };

  beforeEach(() => {
    // The repo allows terminals already.
    answers.set('repo.access', () => ({
      access: [{ repoId: REPO, agent: true, write: false, shell: true }],
    }));
    answers.set('assist.auth.login', () => TERM);
    answers.set('assist.providers', () => ({ providers: [] }));
    answers.set('term.close', () => ({ closed: true }));
    answers.set('term.list', () => ({ terminals: [] }));
  });

  it('opens one card with one terminal, and reads the link of the sign-in', async () => {
    await store.startTask('login', 'claude', 'default', REPO);
    const card = store.useAi.getState().signins[KEY];
    expect(card).toMatchObject({
      phase: 'waiting',
      terminalId: 't_login1',
      link: 'https://claude.ai/oauth/authorize?code=true',
    });
    expect(called('assist.auth.login')[0]?.[1]).toMatchObject({
      provider: 'claude',
      profileId: 'default',
      repoId: REPO,
    });
  });

  it('never opens a second terminal: another click brings the same card back', async () => {
    const first = store.startTask('login', 'claude', 'default', REPO);
    // A click while the first one is still opening.
    const second = store.startTask('login', 'claude', 'default', REPO);
    await Promise.all([first, second]);
    await store.startTask('login', 'claude', 'default', REPO);
    await store.startTask('login', 'claude', 'default', REPO);
    expect(called('assist.auth.login')).toHaveLength(1);
    expect(Object.keys(store.useAi.getState().signins)).toEqual([KEY]);
  });

  it('keeps one card for each profile', async () => {
    await store.startTask('login', 'claude', 'default', REPO);
    await store.startTask('login', 'claude', 'pf_work12345', REPO);
    expect(Object.keys(store.useAi.getState().signins).sort()).toEqual([
      'login:claude:default',
      'login:claude:pf_work12345',
    ]);
  });

  it('follows the output of the terminal for a link that comes later', async () => {
    answers.set('assist.auth.login', () => ({ ...TERM, scrollback: 'Starting…' }));
    await store.startTask('login', 'claude', 'default', REPO);
    expect(store.useAi.getState().signins[KEY]?.link).toBeNull();
    emit('term.data', { id: 't_other', seq: 4, data: 'https://other.example/x' });
    expect(store.useAi.getState().signins[KEY]?.link).toBeNull();
    emit('term.data', { id: 't_login1', seq: 4, data: '\r\nUse https://claude.ai/login?x=1\r\n' });
    expect(store.useAi.getState().signins[KEY]?.link).toBe('https://claude.ai/login?x=1');
  });

  it('says Signed in with exit code 0, reads the account again, and closes by itself', async () => {
    vi.useFakeTimers();
    await store.startTask('login', 'claude', 'default', REPO);
    emit('term.exit', { id: 't_login1', repoId: REPO, exitCode: 0, kind: 'task' });
    expect(store.useAi.getState().signins[KEY]?.phase).toBe('signed');
    // The account is read again, past the cache of the kernel.
    expect(called('assist.providers').at(-1)?.[1]).toEqual({ deep: true, refresh: true });
    expect(called('term.close')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2000);
    expect(store.useAi.getState().signins).toEqual({});
    // The terminal goes with the card: nothing stays behind.
    expect(called('term.close')).toEqual([['term.close', { repoId: REPO, id: 't_login1' }]]);
  });

  it('fails with the exit code, and a new try replaces the card', async () => {
    await store.startTask('login', 'claude', 'default', REPO);
    emit('term.exit', { id: 't_login1', repoId: REPO, exitCode: 1 });
    expect(store.useAi.getState().signins[KEY]).toMatchObject({
      phase: 'failed',
      message: 'The sign-in stopped with exit code 1.',
    });
    answers.set('assist.auth.login', () => ({
      ...TERM,
      terminal: { ...TERM.terminal, id: 't_login2' },
    }));
    await store.startTask('login', 'claude', 'default', REPO);
    expect(called('assist.auth.login')).toHaveLength(2);
    expect(store.useAi.getState().signins[KEY]).toMatchObject({
      phase: 'waiting',
      terminalId: 't_login2',
    });
  });

  it('knows a program that ended before the card showed it', async () => {
    answers.set('assist.auth.login', () => ({
      ...TERM,
      terminal: { ...TERM.terminal, state: 'exited', exitCode: 0 },
    }));
    await store.startTask('login', 'claude', 'default', REPO);
    expect(store.useAi.getState().signins[KEY]?.phase).toBe('signed');
    await store.closeTask(KEY);
  });

  it('closes the terminal with the card, and ignores what it says after', async () => {
    await store.startTask('login', 'claude', 'default', REPO);
    await store.closeTask(KEY);
    expect(store.useAi.getState().signins).toEqual({});
    expect(called('term.close')).toEqual([['term.close', { repoId: REPO, id: 't_login1' }]]);
    emit('term.exit', { id: 't_login1', repoId: REPO, exitCode: 0 });
    expect(store.useAi.getState().signins).toEqual({});
    expect(called('assist.providers')).toHaveLength(0);
  });

  it('says why when the program is not installed', async () => {
    answers.set('assist.auth.login', () => {
      throw new KernelCallError('E_NOT_FOUND', 'Claude Code is not installed.');
    });
    await store.startTask('login', 'claude', 'default', REPO);
    expect(store.useAi.getState().signins[KEY]).toMatchObject({
      phase: 'failed',
      message: 'Claude Code is not installed.',
    });
  });

  it('asks for "shell" first, and opens no terminal when you say no', async () => {
    useAccess.setState({
      repos: { [REPO]: { repoId: REPO, agent: true, write: false, shell: false } },
    });
    answers.set('repo.access', () => ({
      access: [{ repoId: REPO, agent: true, write: false, shell: false }],
    }));
    const done = store.startTask('login', 'claude', 'default', REPO);
    await tick();
    await tick();
    expect(useAsk.getState().queue.map((q) => q.scope)).toEqual(['shell']);
    answerAsk(REPO, 'shell', false);
    await done;
    expect(called('assist.auth.login')).toHaveLength(0);
    expect(store.useAi.getState().signins).toEqual({});
  });

  it('opens an install in its own card, one for each program', async () => {
    answers.set('assist.install', () => ({
      terminal: { id: 't_inst1', repoId: REPO, state: 'running', exitCode: null },
      scrollback: '',
      seq: 0,
    }));
    await store.startTask('install', 'claude', 'default', REPO);
    await store.startTask('install', 'claude', 'default', REPO);
    expect(called('assist.install')).toHaveLength(1);
    expect(Object.keys(store.useAi.getState().signins)).toEqual(['install:claude:default']);
    emit('term.exit', { id: 't_inst1', repoId: REPO, exitCode: 0 });
    expect(store.useAi.getState().signins['install:claude:default']?.phase).toBe('signed');
    await store.closeTask('install:claude:default');
  });
});

describe('the list of assistants', () => {
  it('asks for the models of the programs only when it must, and not twice at once', async () => {
    answers.set('assist.providers', () => ({ providers: [] }));
    store.ensureModels();
    store.ensureModels();
    await vi.waitFor(() => expect(store.useAi.getState().deepAt).not.toBeNull());
    expect(called('assist.providers')).toEqual([['assist.providers', { deep: true }]]);
    // A deep look is good for ten minutes.
    store.ensureModels();
    await tick();
    expect(called('assist.providers')).toHaveLength(1);
  });

  it('keeps the newer answer when an older one comes late', async () => {
    const waiting: Array<(v: unknown) => void> = [];
    answers.set('assist.providers', () => new Promise((resolve) => waiting.push(resolve)));
    const older = store.loadProviders();
    const newer = store.loadProviders(false, true);
    await tick();
    waiting[1]?.({ providers: [{ id: 'claude', name: 'new' }] });
    await newer;
    waiting[0]?.({ providers: [{ id: 'claude', name: 'old' }] });
    await older;
    expect(store.useAi.getState().providers?.[0]?.name).toBe('new');
  });

  it('gives the pill what it reads: working, and the name of the open assistant', () => {
    expect(store.assistantName(store.useAi.getState())).toBe('Claude');
    expect(store.assistantWorking(store.useAi.getState(), REPO)).toBe(false);
    expect(store.assistantWorking(store.useAi.getState(), null)).toBe(false);
    store.useAi.setState({
      threads: {
        as_abc123: {
          session: session({ state: 'running' }),
          turns: [{ ...newTurn('at_1', 'Hi', ''), state: 'running' }],
        },
      },
    });
    expect(store.assistantWorking(store.useAi.getState(), REPO)).toBe(true);
    store.useAi.setState({ provider: 'chatgpt' });
    expect(store.assistantName(store.useAi.getState())).toBe('ChatGPT');
    store.useAi.setState({ provider: 'claude' });
  });
});

describe('assistants of your own', () => {
  type ProviderInfo = import('../src/moss/ai/model.ts').ProviderInfo;
  const mine = (id: string, profileId: string) => session({ id, provider: 'own', profileId });
  const ownInfo = (ids: string[]): ProviderInfo => ({
    id: 'own',
    name: 'Your own',
    installed: ids.length > 0,
    version: null,
    install: null,
    models: [],
    problem: null,
    consentScope: '',
    canFork: false,
    profiles: ids.map((id) => ({
      id,
      name: id === 'p_a' ? 'Gemini' : 'Local',
      createdAt: '2026-12-01T10:00:00Z',
      hasKey: false,
      auth: { signedIn: true, method: null, plan: null, account: null },
      problem: null,
      budget: { dailyUsd: null, dailyTokens: null },
      own: { kind: 'agent', command: 'gemini', args: [] },
      installed: true,
    })),
  });

  it('keeps a conversation for each one, apart from the others', async () => {
    answers.set('assist.sessions', () => ({
      sessions: [session(), mine('as_own1', 'p_a'), mine('as_own2', 'p_b')],
    }));
    answers.set('assist.session.get', (a) => ({
      session: mine(a.sessionId as string, a.sessionId === 'as_own1' ? 'p_a' : 'p_b'),
      turns: [],
    }));
    store.chooseProvider('own', REPO, 'p_a');
    await vi.waitFor(() =>
      expect(store.threadOf(store.useAi.getState(), REPO)?.session.id).toBe('as_own1'),
    );
    store.chooseProvider('own', REPO, 'p_b');
    await vi.waitFor(() =>
      expect(store.threadOf(store.useAi.getState(), REPO)?.session.id).toBe('as_own2'),
    );
    const s = store.useAi.getState();
    expect(s.current[`${REPO}:own:p_a`]).toBe('as_own1');
    expect(store.threadOf(s, REPO, 'claude')?.session.id).toBe('as_abc123');
    expect(store.sessionKey(mine('as_own1', 'p_a'))).toBe(`${REPO}:own:p_a`);
  });

  it('opens a session of the list with its own assistant in front', async () => {
    answers.set('assist.session.get', () => ({ session: mine('as_own2', 'p_b'), turns: [] }));
    await store.openSession(mine('as_own2', 'p_b'));
    expect(store.useAi.getState().provider).toBe('own');
    expect(store.useAi.getState().profileOf.own).toBe('p_b');
  });

  it('asks for the consent of the one that answers, and names it', async () => {
    store.useAi.setState({
      provider: 'own',
      profileOf: { own: 'p_a' },
      providers: [ownInfo(['p_a', 'p_b'])],
      threads: { as_own1: { session: mine('as_own1', 'p_a'), turns: [] } },
      current: { [`${REPO}:own:p_a`]: 'as_own1' },
    });
    expect(store.assistantName(store.useAi.getState())).toBe('Gemini');
    let first = true;
    answers.set('assist.send', async () => {
      if (!first) return { turnId: 'at_1' };
      first = false;
      // The error class of the client itself: the store reads the consent from it.
      const { KernelCallError: ClientError } = await import('@engine');
      throw new ClientError('E_DENIED', 'Allow it first.', { consent: 'needed' });
    });
    answers.set('assist.consent', () => ({ granted: true }));
    expect(await store.ask(REPO, 'hi')).toBe('at_1');
    expect(called('assist.consent')).toEqual([
      ['assist.consent', { repoId: REPO, provider: 'own', profileId: 'p_a' }],
    ]);
  });

  it('goes back to Claude when the one in front is removed', async () => {
    store.useAi.setState({ provider: 'own', profileOf: { own: 'p_a' } });
    answers.set('assist.providers', () => ({ providers: [ownInfo(['p_b'])] }));
    await store.loadProviders();
    expect(store.useAi.getState().provider).toBe('claude');
  });
});
