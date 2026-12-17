/**
 * The transport of Moss.app (src/engine/tauri.ts), with the Tauri API
 * replaced: a call is `invoke('enigma_call', { call, args })`, a refusal is
 * `{ code, message, details }`, and the events come as `enigma://event`.
 * Also the choice of the transport (src/engine/detect.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const invoke = vi.fn();
let listener: ((e: { payload: unknown }) => void) | null = null;
const unlisten = vi.fn();
const listen = vi.fn(async (_name: string, fn: (e: { payload: unknown }) => void) => {
  listener = fn;
  return unlisten;
});

vi.mock('@tauri-apps/api/core', () => ({ invoke: (...a: unknown[]) => invoke(...a) }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: (name: string, fn: (e: { payload: unknown }) => void) => listen(name, fn),
}));

const { tauriTransport, TAURI_EVENT } = await import('../src/engine/tauri.ts');
const { detectTransport, isTauri } = await import('../src/engine/detect.ts');
const { KernelCallError } = await import('../src/engine/errors.ts');
const { EngineClient } = await import('../src/engine/client.ts');

async function link() {
  const events: unknown[] = [];
  let dropped = 0;
  const l = await tauriTransport().open({ event: (e) => events.push(e), dropped: () => dropped++ });
  return { l, events, dropped: () => dropped };
}

describe('the transport of Moss.app', () => {
  beforeEach(() => {
    invoke.mockReset();
    unlisten.mockReset();
    listener = null;
  });

  it('calls the command enigma_call with the call and its arguments', async () => {
    invoke.mockResolvedValue({ repos: [] });
    const { l } = await link();
    await expect(l.call('repo.list', {})).resolves.toEqual({ repos: [] });
    expect(invoke).toHaveBeenCalledWith('enigma_call', { call: 'repo.list', args: {} });
  });

  it('listens to the event enigma://event', async () => {
    await link();
    expect(listen).toHaveBeenCalledWith('enigma://event', expect.any(Function));
    expect(TAURI_EVENT).toBe('enigma://event');
  });

  it('turns {code, message, details} into a KernelCallError', async () => {
    invoke.mockRejectedValue({
      code: 'E_DENIED',
      message: 'Allow terminals first.',
      details: { consent: 'needed', scope: 'shell' },
    });
    const { l } = await link();
    const error = await l.call('term.open', {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(KernelCallError);
    expect(error).toMatchObject({
      code: 'E_DENIED',
      message: 'Allow terminals first.',
      details: { consent: 'needed', scope: 'shell' },
    });
  });

  it('turns a failure of Tauri itself (a text) into E_INTERNAL', async () => {
    invoke.mockRejectedValue('Command enigma_call not found');
    const { l } = await link();
    await expect(l.call('repo.list', {})).rejects.toMatchObject({
      code: 'E_INTERNAL',
      message: 'Command enigma_call not found',
    });
  });

  it('gives the events {event, seq, data} of the payload', async () => {
    const { events } = await link();
    listener?.({ payload: { event: 'git.changed', seq: 4, data: { repoId: 'r_1' } } });
    listener?.({ payload: 'not an event' });
    listener?.({ payload: { seq: 5 } });
    expect(events).toEqual([{ event: 'git.changed', seq: 4, data: { repoId: 'r_1' } }]);
  });

  it('stops listening when the link closes', async () => {
    const { l } = await link();
    l.close();
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it('works under the client: online at once, with its topics subscribed', async () => {
    invoke.mockResolvedValue({});
    const client = new EngineClient(() => tauriTransport());
    client.start({ topics: ['repo.*', 'app.*'] });
    await vi.waitFor(() => expect(client.state).toBe('online'));
    expect(invoke).toHaveBeenCalledWith('enigma_call', {
      call: 'bus.subscribe',
      args: { topics: ['repo.*', 'app.*'] },
    });
  });
});

describe('the choice of the transport', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is Tauri when the window has __TAURI_INTERNALS__', () => {
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {}, location: { hash: '#enigma=abc' } });
    expect(isTauri()).toBe(true);
    expect(detectTransport()).not.toBeNull();
  });

  it('is the socket when the address has a token', () => {
    vi.stubGlobal('window', { location: { hash: '#enigma=abc' } });
    expect(isTauri()).toBe(false);
    expect(detectTransport()).not.toBeNull();
  });

  it('is none with neither, and with no window at all', () => {
    vi.stubGlobal('window', { location: { hash: '' } });
    expect(detectTransport()).toBeNull();
    vi.stubGlobal('window', undefined);
    expect(isTauri()).toBe(false);
    expect(detectTransport()).toBeNull();
  });
});
