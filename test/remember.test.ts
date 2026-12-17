/**
 * Where Moss is (src/remember.ts): when the project or the room in front
 * changes, Moss tells Enigma (app.remember), after a short wait, once for a
 * place, and only while it is online.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type StateFn = (s: string) => void;
const stateListeners: StateFn[] = [];
const calls: Array<{ name: string; args: unknown }> = [];
let state = 'online';
let fail = false;

vi.mock('@engine', () => ({
  kernel: {
    get state() {
      return state;
    },
    onState: (fn: StateFn) => {
      stateListeners.push(fn);
      return () => stateListeners.splice(stateListeners.indexOf(fn), 1);
    },
    call: async (name: string, args: unknown) => {
      calls.push({ name, args });
      if (fail) throw new Error('no');
      return {};
    },
  },
}));

// The window of the page: the timers of this test, and the events of the page.
const page = new EventTarget();
(globalThis as { window?: unknown }).window ??= Object.assign(globalThis, {
  addEventListener: page.addEventListener.bind(page),
  removeEventListener: page.removeEventListener.bind(page),
});

const { placeNow, startRemember } = await import('../src/remember.ts');
const { useCode } = await import('../src/moss/store.ts');
const { useMoss } = await import('../src/moss/moss.ts');

describe('where Moss is', () => {
  let stop: () => void = () => {};
  beforeEach(() => {
    vi.useFakeTimers();
    calls.length = 0;
    state = 'online';
    fail = false;
    useCode.setState({ repoId: null });
    useMoss.setState({ room: 'home' });
    stop = startRemember();
  });
  afterEach(() => {
    stop();
    vi.useRealTimers();
  });

  it('has no place before a project is open', () => {
    expect(placeNow()).toBeNull();
    useCode.setState({ repoId: 'r_ab12cd34ef' });
    useMoss.setState({ room: 'soul' });
    expect(placeNow()).toEqual({ repoId: 'r_ab12cd34ef', room: 'soul' });
  });

  it('tells Enigma the project and the room after a short wait', () => {
    useCode.setState({ repoId: 'r_ab12cd34ef' });
    useMoss.setState({ room: 'atman' });
    expect(calls).toEqual([]);
    vi.advanceTimersByTime(400);
    expect(calls).toEqual([
      { name: 'app.remember', args: { repoId: 'r_ab12cd34ef', room: 'atman' } },
    ]);
  });

  it('sends once for a burst of changes, and not twice for the same place', () => {
    useCode.setState({ repoId: 'r_ab12cd34ef' });
    useMoss.setState({ room: 'soul' });
    useMoss.setState({ room: 'zeal' });
    vi.advanceTimersByTime(400);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual({ repoId: 'r_ab12cd34ef', room: 'zeal' });
    useMoss.setState({ room: 'soul' });
    useMoss.setState({ room: 'zeal' });
    vi.advanceTimersByTime(400);
    expect(calls).toHaveLength(1);
  });

  it('sends the new project when the project changes', () => {
    useCode.setState({ repoId: 'r_one' });
    vi.advanceTimersByTime(400);
    useCode.setState({ repoId: 'r_two' });
    vi.advanceTimersByTime(400);
    expect(calls.map((c) => (c.args as { repoId: string }).repoId)).toEqual(['r_one', 'r_two']);
  });

  it('sends nothing while it is offline, and sends when it comes online', () => {
    state = 'offline';
    useCode.setState({ repoId: 'r_one' });
    vi.advanceTimersByTime(400);
    expect(calls).toEqual([]);
    state = 'online';
    for (const fn of stateListeners) fn('online');
    vi.advanceTimersByTime(400);
    expect(calls).toHaveLength(1);
  });

  it('sends the place at once when the page goes, before the wait ends', () => {
    useCode.setState({ repoId: 'r_ab12cd34ef' });
    useMoss.setState({ room: 'zeal' });
    expect(calls).toEqual([]);
    page.dispatchEvent(new Event('pagehide'));
    expect(calls).toEqual([
      { name: 'app.remember', args: { repoId: 'r_ab12cd34ef', room: 'zeal' } },
    ]);
    vi.advanceTimersByTime(400);
    expect(calls).toHaveLength(1);
  });

  it('tries again at the next change when a send fails', async () => {
    fail = true;
    useCode.setState({ repoId: 'r_one' });
    await vi.advanceTimersByTimeAsync(400);
    expect(calls).toHaveLength(1);
    fail = false;
    useMoss.setState({ room: 'atman' });
    await vi.advanceTimersByTimeAsync(400);
    expect(calls).toHaveLength(2);
  });
});
