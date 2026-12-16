/**
 * The start of the page (src/launch.ts): at the first "online" Moss asks
 * Enigma where it was (app.ready) and opens that place, and an event
 * app.open opens another one. The IDEs wait for the answer.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

type StateFn = (s: string) => void;
type EventFn = (e: { event: string; seq: number; data: unknown }) => void;

const stateListeners: StateFn[] = [];
const eventListeners: EventFn[] = [];
const calls: Array<{ name: string; args: unknown }> = [];
let answer: () => unknown = () => ({ open: null });

vi.mock('@engine', () => ({
  kernel: {
    state: 'online',
    onState: (fn: StateFn) => stateListeners.push(fn),
    onEvent: (fn: EventFn) => eventListeners.push(fn),
    call: async (name: string, args: unknown) => {
      calls.push({ name, args });
      return answer();
    },
  },
}));

const { launch, useLaunch, watchLaunch } = await import('../src/launch.ts');
const { useParams } = await import('../src/nav.ts');

const online = () => {
  for (const fn of stateListeners) fn('online');
};
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe('the start of the page', () => {
  beforeEach(() => {
    calls.length = 0;
    answer = () => ({ open: null });
    useLaunch.setState({ ready: false });
    useParams.setState({ params: {}, change: null });
  });

  it('opens the place of the last session, and then the IDEs may show', async () => {
    answer = () => ({ open: { repoId: 'r_ab12cd34ef', room: 'soul' } });
    const done = launch();
    expect(useLaunch.getState().ready).toBe(false);
    await done;
    expect(calls).toEqual([{ name: 'app.ready', args: {} }]);
    expect(useParams.getState().params).toEqual({ repoId: 'r_ab12cd34ef', room: 'soul' });
    expect(useLaunch.getState().ready).toBe(true);
  });

  it('has no place to open at the very first start', async () => {
    await launch();
    expect(useParams.getState().params).toEqual({});
    expect(useLaunch.getState().ready).toBe(true);
  });

  it('goes on when the engine has no app.ready', async () => {
    answer = () => {
      throw Object.assign(new Error('app.ready is not in this build'), { code: 'E_UNAVAILABLE' });
    };
    await launch();
    expect(useParams.getState().params).toEqual({});
    expect(useLaunch.getState().ready).toBe(true);
  });

  it('asks at the first "online" only, not after a reconnect', async () => {
    watchLaunch();
    online();
    await flush();
    online();
    await flush();
    expect(calls.filter((c) => c.name === 'app.ready')).toHaveLength(1);
    expect(useLaunch.getState().ready).toBe(true);
  });

  it('opens the place of an app.open event', async () => {
    for (const fn of eventListeners)
      fn({ event: 'app.open', seq: 3, data: { repoId: 'r_other', room: 'atman', path: 'a.ts' } });
    expect(useParams.getState().params).toEqual({
      repoId: 'r_other',
      room: 'atman',
      path: 'a.ts',
    });
    for (const fn of eventListeners) fn({ event: 'fs.changed', seq: 4, data: { repoId: 'x' } });
    expect(useParams.getState().params.repoId).toBe('r_other');
  });
});
