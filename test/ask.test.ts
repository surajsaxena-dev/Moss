/**
 * The question sheet of the consents (src/kernel/access.ts): a feature that needs a consent asks in
 * Moss's own sheet first. "Allow for this repo" goes on to the native dialog of the engine
 * (`repo.allow`); "Not now" ends the ask and calls nothing. Two callers of one ask share one answer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const calls: Array<[string, Record<string, unknown>]> = [];
let denied = false;

class KernelCallError extends Error {
  code: string;
  details: Record<string, unknown> | undefined;
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

vi.mock('@engine', () => ({
  KernelCallError,
  kernel: {
    state: 'online',
    call: async (name: string, args: Record<string, unknown> = {}) => {
      calls.push([name, args]);
      if (name === 'repo.allow') {
        if (denied) throw new KernelCallError('E_CONFIRM_DENIED', 'No.');
        return {
          access: { repoId: args.repoId, agent: false, write: true, shell: args.scope === 'shell' },
        };
      }
      return {};
    },
    onEvent: () => () => {},
    onState: () => () => {},
  },
}));
vi.mock('../src/ui/toast.ts', () => ({ toast: () => {} }));

(globalThis as { window?: unknown }).window ??= globalThis;
const { allowAccess, answerAsk, askAccess, useAccess, useAsk } = await import(
  '../src/kernel/access.ts'
);

beforeEach(() => {
  calls.length = 0;
  denied = false;
  useAccess.setState({ repos: {}, asking: {} });
  useAsk.setState({ queue: [] });
});
afterEach(() => {
  useAsk.setState({ queue: [] });
});

describe('the question sheet', () => {
  it('asks first: nothing goes to the engine before you say Allow', async () => {
    const done = allowAccess('r1', 'shell', 'Run this step starts ./mvnw test.');
    await Promise.resolve();
    expect(useAsk.getState().queue).toEqual([
      { repoId: 'r1', scope: 'shell', why: 'Run this step starts ./mvnw test.', waiting: false },
    ]);
    expect(calls).toEqual([]);
    answerAsk('r1', 'shell', true);
    expect(await done).toBe(true);
    // The native dialog of the engine still asks after the sheet.
    expect(calls).toEqual([['repo.allow', { repoId: 'r1', scope: 'shell' }]]);
    expect(useAsk.getState().queue).toEqual([]);
    expect(useAccess.getState().repos.r1?.shell).toBe(true);
  });

  it('ends at "Not now": no call, no consent', async () => {
    const done = allowAccess('r1', 'write');
    await Promise.resolve();
    answerAsk('r1', 'write', false);
    expect(await done).toBe(false);
    expect(calls).toEqual([]);
    expect(useAsk.getState().queue).toEqual([]);
  });

  it('keeps the sheet while the dialog of the engine waits, then closes it', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const { kernel } = await import('@engine');
    const call = kernel.call;
    kernel.call = async (name: string, args?: Record<string, unknown>) => {
      await gate;
      return call(name, args);
    };
    const done = allowAccess('r1', 'write');
    await Promise.resolve();
    answerAsk('r1', 'write', true);
    expect(useAsk.getState().queue[0]).toMatchObject({ scope: 'write', waiting: true });
    release();
    expect(await done).toBe(true);
    expect(useAsk.getState().queue).toEqual([]);
    kernel.call = call;
  });

  it('says false when you refuse the dialog of the engine', async () => {
    denied = true;
    const done = allowAccess('r1', 'shell');
    await Promise.resolve();
    answerAsk('r1', 'shell', true);
    expect(await done).toBe(false);
    expect(useAsk.getState().queue).toEqual([]);
  });

  it('asks nothing when the repo allows it already', async () => {
    useAccess.setState({ repos: { r1: { repoId: 'r1', agent: false, write: true, shell: true } } });
    expect(await allowAccess('r1', 'shell')).toBe(true);
    expect(useAsk.getState().queue).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('shares one answer between two callers of one ask', async () => {
    const a = allowAccess('r1', 'shell');
    const b = allowAccess('r1', 'shell');
    await Promise.resolve();
    expect(useAsk.getState().queue).toHaveLength(1);
    answerAsk('r1', 'shell', true);
    expect(await Promise.all([a, b])).toEqual([true, true]);
    expect(calls.filter(([n]) => n === 'repo.allow')).toHaveLength(1);
  });

  it('puts two scopes of a repo one behind the other', async () => {
    const a = allowAccess('r1', 'write');
    const b = allowAccess('r1', 'shell');
    await Promise.resolve();
    expect(useAsk.getState().queue.map((q) => q.scope)).toEqual(['write', 'shell']);
    answerAsk('r1', 'write', false);
    expect(useAsk.getState().queue.map((q) => q.scope)).toEqual(['shell']);
    answerAsk('r1', 'shell', false);
    expect(await Promise.all([a, b])).toEqual([false, false]);
  });

  it('lets a caller wait for the answer alone (askAccess)', async () => {
    const asked = askAccess('r2', 'write');
    await Promise.resolve();
    answerAsk('r2', 'write', false);
    expect(await asked).toBe(false);
  });
});
