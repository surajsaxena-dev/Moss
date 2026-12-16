/**
 * The drafts of Moss (src/moss/drafts.ts): an unsaved edit goes to the
 * kernel 2 seconds after the last change, and a save removes it after the
 * last put, never before.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const calls: Array<[string, Record<string, unknown>]> = [];
/** The puts wait for this promise, as a slow kernel does. */
let gate: Promise<void> = Promise.resolve();

vi.mock('@engine', async () => ({
  Turns: (await import('../src/engine/turns.ts')).Turns,
  kernel: {
    state: 'online',
    call: async (name: string, args: Record<string, unknown>) => {
      if (name === 'drafts.put') await gate;
      calls.push([name, args]);
      return {};
    },
  },
}));

// The module uses the timers of the page.
(globalThis as { window?: unknown }).window ??= globalThis;

const { DRAFT_DELAY_MS, forgetDraft, resetDrafts, scheduleDraft } = await import(
  '../src/moss/drafts.ts'
);

const dirty = (text: string) => () => ({ text, baseSha: 'a'.repeat(64), dirty: true });
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe('the drafts of Moss', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    calls.length = 0;
    gate = Promise.resolve();
    resetDrafts();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('puts one draft 2 seconds after the last change', async () => {
    scheduleDraft('r_1', 'a.ts', dirty('one'));
    await vi.advanceTimersByTimeAsync(DRAFT_DELAY_MS - 100);
    scheduleDraft('r_1', 'a.ts', dirty('two'));
    await vi.advanceTimersByTimeAsync(DRAFT_DELAY_MS - 100);
    expect(calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    await flush();
    expect(calls).toEqual([
      ['drafts.put', { repoId: 'r_1', path: 'a.ts', baseSha: 'a'.repeat(64), text: 'two' }],
    ]);
  });

  it('removes the draft after a put that is still on its way', async () => {
    let open: () => void = () => {};
    gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    scheduleDraft('r_1', 'b.ts', dirty('unsaved'));
    await vi.advanceTimersByTimeAsync(DRAFT_DELAY_MS);
    // The save comes while the put waits for the kernel.
    forgetDraft('r_1', 'b.ts');
    await flush();
    expect(calls).toEqual([]);
    open();
    await flush();
    expect(calls.map(([name]) => name)).toEqual(['drafts.put', 'drafts.drop']);
  });

  it('removes a draft when the change goes back to the saved text', async () => {
    scheduleDraft('r_1', 'c.ts', dirty('unsaved'));
    await vi.advanceTimersByTimeAsync(DRAFT_DELAY_MS);
    await flush();
    scheduleDraft('r_1', 'c.ts', () => ({ text: 'saved', baseSha: null, dirty: false }));
    await vi.advanceTimersByTimeAsync(DRAFT_DELAY_MS);
    await flush();
    expect(calls.map(([name]) => name)).toEqual(['drafts.put', 'drafts.drop']);
    // A file that never had a draft makes no call.
    scheduleDraft('r_1', 'd.ts', () => ({ text: 'saved', baseSha: null, dirty: false }));
    await vi.advanceTimersByTimeAsync(DRAFT_DELAY_MS);
    await flush();
    expect(calls).toHaveLength(2);
  });
});
