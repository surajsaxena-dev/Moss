/**
 * Stop and the queue of a session, in the store of the assistant panels, with a fake kernel:
 *
 * - Stop asks the kernel to cancel. When the kernel had no turn to stop (the page missed the end
 *   of the turn), the turn ends on the page as the kernel keeps it, and the session is idle again:
 *   a reply that the page still shows as running never stays stuck.
 * - Words sent while a turn runs wait in the queue with their origin. After an end they go by
 *   themselves; after a Stop they wait for you ("Send now").
 * - Each question goes through `thrift`: the kernel gets the lean text, the store keeps the report.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

class KernelCallError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

type Event = { event: string; seq: number; data: unknown };
const calls: Array<[string, Record<string, unknown>]> = [];
const answers = new Map<string, (args: Record<string, unknown>) => unknown>();
const listeners = new Set<(e: Event) => void>();
const emit = (data: unknown) => {
  for (const fn of [...listeners]) fn({ event: 'assist.event', seq: 1, data });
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

const store = await import('../src/moss/ai/store.ts');
const { newTurn } = await import('../src/moss/ai/model.ts');
(globalThis as { window?: unknown }).window ??= globalThis;

type SessionInfo = import('../src/moss/ai/model.ts').SessionInfo;

const REPO = 'r_ab12cd34ef';
const ID = 'as_abc123';
const session = (over: Partial<SessionInfo> = {}): SessionInfo => ({
  id: ID,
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
  createdAt: '2026-12-01T10:00:00Z',
  updatedAt: '2026-12-01T10:00:00Z',
  ...over,
});

/** A session whose turn "at_run" runs on the page. */
function running(): void {
  store.useAi.setState({
    threads: {
      [ID]: { session: session({ state: 'running' }), turns: [newTurn('at_run', 'Explain', '')] },
    },
    sessions: [session({ state: 'running' })],
    queue: {},
    sent: {},
    thrift: {},
    problem: null,
  });
}

const called = (name: string) => calls.filter(([n]) => n === name);
const turnOf = (id: string) => store.useAi.getState().threads[ID]?.turns.find((t) => t.id === id);
const tick = () => new Promise<void>((r) => setTimeout(r, 0));
let seq = 100;
const ev = (turnId: string, kind: string, data: Record<string, unknown> = {}) => ({
  sessionId: ID,
  turnId,
  seq: ++seq,
  kind,
  ...data,
});

beforeEach(() => {
  calls.length = 0;
  answers.clear();
  store.useAi.setState({ providers: null, profileOf: {}, held: {} });
  answers.set('bus.subscribe', () => ({}));
  running();
  // Subscribe the store to the events before each test.
  store.listen();
});

describe('Stop', () => {
  it('asks the kernel, and the turn ends with the event of the kernel', async () => {
    answers.set('assist.cancel', () => ({ cancelled: true }));
    await store.stop(ID);
    expect(called('assist.cancel')).toHaveLength(1);
    expect(called('assist.session.get')).toHaveLength(0);
    expect(turnOf('at_run')?.state).toBe('running');
    emit(ev('at_run', 'done', { state: 'cancelled' }));
    expect(turnOf('at_run')?.state).toBe('cancelled');
    expect(store.useAi.getState().threads[ID]?.session.state).toBe('idle');
  });

  it('takes the record of the kernel when the turn had ended there', async () => {
    answers.set('assist.cancel', () => ({ cancelled: false }));
    answers.set('assist.session.get', () => ({
      session: session(),
      turns: [{ id: 'at_run', prompt: 'Explain', text: 'It fails on line 3.', state: 'done' }],
    }));
    await store.stop(ID);
    expect(turnOf('at_run')).toMatchObject({ state: 'done', text: 'It fails on line 3.' });
    expect(store.useAi.getState().threads[ID]?.session.state).toBe('idle');
    // A late event of the turn changes nothing now.
    emit(ev('at_run', 'text', { delta: ' more' }));
    expect(turnOf('at_run')?.text).toBe('It fails on line 3.');
  });

  it('ends a turn that the kernel no longer runs, so it never stays stuck', async () => {
    answers.set('assist.cancel', () => ({ cancelled: false }));
    answers.set('assist.session.get', () => ({
      session: session({ state: 'running' }),
      turns: [{ id: 'at_run', prompt: 'Explain', state: 'running' }],
    }));
    await store.stop(ID);
    expect(turnOf('at_run')?.state).toBe('cancelled');
    expect(store.useAi.getState().threads[ID]?.session.state).toBe('idle');
  });

  it('ends the turn on the page when the kernel cannot be reached', async () => {
    answers.set('assist.cancel', () => {
      throw new KernelCallError('E_UNAVAILABLE', 'The engine is away.');
    });
    await store.stop(ID);
    expect(turnOf('at_run')?.state).toBe('cancelled');
    expect(store.useAi.getState().threads[ID]?.session.state).toBe('idle');
  });
});

describe('the queue of a session', () => {
  it('keeps words sent while a turn runs, with their origin', async () => {
    const turnId = await store.askIn(ID, 'And the tests?', ['pom.xml'], 'card#1');
    expect(turnId).toBeNull();
    expect(called('assist.send')).toHaveLength(0);
    expect(store.useAi.getState().queue[ID]).toEqual([
      { text: 'And the tests?', files: ['pom.xml'], origin: 'card#1' },
    ]);
  });

  it('sends the first words by themselves when the turn ends, and links them to their turn', async () => {
    answers.set('assist.send', () => ({ turnId: 'at_next' }));
    await store.askIn(ID, 'And the tests?', [], 'card#1');
    emit(ev('at_run', 'done', { state: 'done' }));
    await vi.waitFor(() => expect(called('assist.send')).toHaveLength(1));
    await tick();
    expect(store.useAi.getState().queue[ID]).toEqual([]);
    expect(store.useAi.getState().sent['card#1']).toEqual({ sessionId: ID, turnId: 'at_next' });
  });

  it('waits for you after a Stop, and "Send now" sends it', async () => {
    answers.set('assist.send', () => ({ turnId: 'at_next' }));
    await store.askIn(ID, 'And the tests?', [], 'card#1');
    emit(ev('at_run', 'done', { state: 'cancelled' }));
    await tick();
    expect(called('assist.send')).toHaveLength(0);
    expect(store.useAi.getState().queue[ID]).toHaveLength(1);
    await store.sendQueued(ID, 0);
    expect(called('assist.send')).toHaveLength(1);
    expect(store.useAi.getState().queue[ID]).toEqual([]);
    expect(store.useAi.getState().sent['card#1']?.turnId).toBe('at_next');
  });
});

describe('fewer tokens for each question', () => {
  it('sends the lean text and keeps what each way saved for the receipt', async () => {
    store.useAi.setState({
      threads: { [ID]: { session: session(), turns: [] } },
      sessions: [session()],
    });
    answers.set('assist.send', () => ({ turnId: 'at_lean' }));
    const noisy = `Why?\n\n\`\`\`\n${'\u001b[31mERROR\u001b[0m disk full   \n'.repeat(6)}\`\`\``;
    await store.askIn(ID, noisy, ['pom.xml', './pom.xml']);
    const sent = called('assist.send')[0]?.[1] as { text: string; context: { files?: string[] } };
    expect(sent.text).not.toContain('\u001b[');
    expect(sent.text).toContain('ERROR disk full\n… (the line above repeats 5 more times)');
    expect(sent.context.files).toEqual(['pom.xml']);
    const report = store.useAi.getState().thrift.at_lean;
    expect(report?.after).toBeLessThan(report?.before ?? 0);
    expect(report?.ways.map((w) => w.id)).toEqual(['escapes', 'spaces', 'repeats']);
  });
});

describe('a place attached to a session (the launch path)', () => {
  const idle = () =>
    store.useAi.setState({
      provider: 'claude',
      threads: { [ID]: { session: session(), turns: [] } },
      sessions: [session()],
      current: { [`${REPO}:claude`]: ID },
      focus: {},
      shown: {},
    });

  it('keeps the short words of a question for its plate, and the full prompt goes to the kernel', async () => {
    idle();
    answers.set('assist.send', () => ({ turnId: 'at_fix' }));
    await store.askIn(
      ID,
      'Find the cause of the failure…\n\nRepo: orders',
      [],
      'tag#1',
      'Fix · Step 4 · Test',
    );
    const sent = called('assist.send')[0]?.[1] as { text: string };
    expect(sent.text).toContain('Find the cause of the failure');
    expect(store.useAi.getState().shown.at_fix).toBe('Fix · Step 4 · Test');
  });

  it('wraps your own words with the context of the place, and the plate shows only yours', async () => {
    idle();
    answers.set('assist.send', () => ({ turnId: 'at_ask' }));
    store.setFocus(ID, {
      label: 'Step 4 · Test',
      wrap: (q) => ({
        text: `A question about step 4: ${q}\n\nCommand: npm test`,
        files: ['package.json'],
      }),
    });
    await store.ask(REPO, 'why does it fail?');
    const sent = called('assist.send')[0]?.[1] as { text: string; context: { files?: string[] } };
    expect(sent.text).toContain('A question about step 4: why does it fail?');
    expect(sent.text).toContain('Command: npm test');
    expect(sent.context.files).toContain('package.json');
    expect(store.useAi.getState().shown.at_ask).toBe('why does it fail?');
  });

  it('asks without the context once the place is taken off', async () => {
    idle();
    answers.set('assist.send', () => ({ turnId: 'at_plain' }));
    store.setFocus(ID, { label: 'Step 4 · Test', wrap: (q) => ({ text: `ctx ${q}`, files: [] }) });
    store.setFocus(ID, null);
    await store.ask(REPO, 'and now?');
    const sent = called('assist.send')[0]?.[1] as { text: string };
    expect(sent.text).toBe('and now?');
    expect(store.useAi.getState().shown.at_plain).toBeUndefined();
  });
});
