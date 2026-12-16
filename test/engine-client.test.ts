/**
 * The client of Enigma (src/engine/client.ts), with a fake transport: a call
 * and its answer, the mapping of errors, events, the timeout, and a link that
 * drops and comes back (a new link, and a new subscription).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EngineClient, type KernelState } from '../src/engine/client.ts';
import { KernelCallError } from '../src/engine/errors.ts';
import type { KernelEvent, Link, LinkEvents, Transport } from '../src/engine/transport.ts';

type Handler = (args: unknown) => unknown;

class FakeLink implements Link {
  readonly calls: Array<{ name: string; args: unknown }> = [];
  closed = false;
  readonly events: LinkEvents;
  private readonly handlers: Record<string, Handler>;
  constructor(events: LinkEvents, handlers: Record<string, Handler>) {
    this.events = events;
    this.handlers = handlers;
  }
  async call(name: string, args: unknown): Promise<unknown> {
    this.calls.push({ name, args });
    const handler = this.handlers[name];
    if (!handler) throw { code: 'E_UNAVAILABLE', message: `${name} is not in this build.` };
    return handler(args);
  }
  close(): void {
    this.closed = true;
  }
  /** The engine drops the link. */
  drop(): void {
    this.events.dropped();
  }
  emit(event: KernelEvent): void {
    this.events.event(event);
  }
}

class FakeTransport implements Transport {
  readonly links: FakeLink[] = [];
  /** How many of the next opens fail. */
  failing = 0;
  handlers: Record<string, Handler> = { 'bus.subscribe': (a) => a };
  opens = 0;
  async open(events: LinkEvents): Promise<Link> {
    this.opens++;
    if (this.failing > 0) {
      this.failing--;
      throw new KernelCallError('E_UNAVAILABLE', 'The engine is not there.');
    }
    const link = new FakeLink(events, this.handlers);
    this.links.push(link);
    return link;
  }
  get last(): FakeLink {
    const link = this.links[this.links.length - 1];
    if (!link) throw new Error('no link yet');
    return link;
  }
}

function setup(topics: readonly string[] = ['fs.*', 'repo.*']) {
  const transport = new FakeTransport();
  const client = new EngineClient(() => transport);
  const states: KernelState[] = [];
  client.onState((s) => states.push(s));
  client.start({ topics });
  return { transport, client, states };
}

/** Let the promises of the client run (the fake timers do not touch them). */
const settle = () => vi.advanceTimersByTimeAsync(0);

describe('the client of Enigma', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('stays closed when the page has no engine', async () => {
    const client = new EngineClient(() => null);
    client.start({ topics: ['fs.*'] });
    expect(client.state).toBe('closed');
    await expect(client.call('fs.read')).rejects.toMatchObject({ code: 'E_UNAVAILABLE' });
  });

  it('connects, subscribes to the topics, and goes online', async () => {
    const { transport, client, states } = setup();
    expect(client.state).toBe('connecting');
    await settle();
    expect(transport.last.calls).toEqual([
      { name: 'bus.subscribe', args: { topics: ['fs.*', 'repo.*'] } },
    ]);
    expect(client.state).toBe('online');
    expect(states).toEqual(['online']);
  });

  it('does not subscribe when there are no topics', async () => {
    const { transport, client } = setup([]);
    await settle();
    expect(transport.last.calls).toEqual([]);
    expect(client.state).toBe('online');
  });

  it('starts once', async () => {
    const { transport, client } = setup();
    client.start({ topics: ['git.*'] });
    await settle();
    expect(transport.opens).toBe(1);
    expect(transport.last.calls[0]?.args).toEqual({ topics: ['fs.*', 'repo.*'] });
  });

  it('rejects calls until it is online', async () => {
    const { client } = setup();
    await expect(client.call('repo.list')).rejects.toMatchObject({ code: 'E_UNAVAILABLE' });
    await settle();
    expect(client.state).toBe('online');
  });

  it('gives the answer of a call, with empty arguments by default', async () => {
    const { transport, client } = setup();
    transport.handlers['repo.list'] = () => ({ repos: [] });
    transport.handlers['fs.read'] = (a) => ({ echo: a });
    await settle();
    await expect(client.call('repo.list')).resolves.toEqual({ repos: [] });
    await expect(client.call('fs.read', { repoId: 'r_1', path: 'a.ts' })).resolves.toEqual({
      echo: { repoId: 'r_1', path: 'a.ts' },
    });
    expect(transport.last.calls.at(0)).toEqual({
      name: 'bus.subscribe',
      args: { topics: ['fs.*', 'repo.*'] },
    });
    expect(transport.last.calls.at(1)).toEqual({ name: 'repo.list', args: {} });
  });

  it('maps a refusal to a KernelCallError with code, message and details', async () => {
    const { transport, client } = setup();
    transport.handlers['fs.write'] = () => {
      throw {
        code: 'E_DENIED',
        message: 'Allow changes first.',
        details: { consent: 'needed', scope: 'write', repoId: 'r_1' },
      };
    };
    await settle();
    const error = await client.call('fs.write', {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(KernelCallError);
    expect(error).toMatchObject({
      code: 'E_DENIED',
      message: 'Allow changes first.',
      details: { consent: 'needed', scope: 'write', repoId: 'r_1' },
    });
  });

  it('maps a failure that is not a refusal to E_INTERNAL', async () => {
    const { transport, client } = setup();
    transport.handlers.a = () => {
      throw new Error('boom');
    };
    transport.handlers.b = () => {
      throw 'plain text';
    };
    await settle();
    await expect(client.call('a')).rejects.toMatchObject({ code: 'E_INTERNAL', message: 'boom' });
    await expect(client.call('b')).rejects.toMatchObject({
      code: 'E_INTERNAL',
      message: 'plain text',
    });
  });

  it('fails a call that gets no answer with E_TIMEOUT', async () => {
    const { transport, client } = setup();
    transport.handlers.slow = () => new Promise(() => {});
    await settle();
    const result = client.call('slow', {}, 5000).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await result).toMatchObject({ code: 'E_TIMEOUT' });
  });

  it('waits 30 seconds for a call by default', async () => {
    const { transport, client } = setup();
    transport.handlers.slow = () => new Promise(() => {});
    await settle();
    let failed = false;
    client.call('slow').catch(() => {
      failed = true;
    });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(failed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(failed).toBe(true);
  });

  it('gives the events to the listeners until they stop', async () => {
    const { transport, client } = setup();
    await settle();
    const seen: string[] = [];
    const stop = client.onEvent((e) => seen.push(`${e.event}#${e.seq}`));
    transport.last.emit({ event: 'fs.changed', seq: 1, data: { repoId: 'r_1' } });
    stop();
    transport.last.emit({ event: 'fs.changed', seq: 2, data: {} });
    expect(seen).toEqual(['fs.changed#1']);
  });

  it('lets each listener see an event, also when one of them fails', async () => {
    const { transport, client } = setup();
    await settle();
    const seen: string[] = [];
    client.onEvent(() => {
      throw new Error('a listener failed');
    });
    client.onEvent((e) => seen.push(e.event));
    transport.last.emit({ event: 'git.changed', seq: 1, data: {} });
    expect(seen).toEqual(['git.changed']);
    // The failure still shows as an error of the page.
    expect(() => vi.runOnlyPendingTimers()).toThrow('a listener failed');
  });

  describe('when the link drops', () => {
    it('goes offline, opens a new link after 500 ms, and subscribes again', async () => {
      const { transport, client, states } = setup(['fs.*']);
      await settle();
      const first = transport.last;
      first.drop();
      expect(client.state).toBe('offline');
      await expect(client.call('repo.list')).rejects.toMatchObject({ code: 'E_UNAVAILABLE' });

      await vi.advanceTimersByTimeAsync(499);
      expect(transport.opens).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(transport.opens).toBe(2);
      expect(client.state).toBe('online');
      expect(transport.last).not.toBe(first);
      expect(transport.last.calls).toEqual([{ name: 'bus.subscribe', args: { topics: ['fs.*'] } }]);
      expect(states).toEqual(['online', 'offline', 'online']);
    });

    it('gets the events of the new link, and none of the old one', async () => {
      const { transport, client } = setup();
      await settle();
      const first = transport.last;
      const seen: number[] = [];
      client.onEvent((e) => seen.push(e.seq));
      first.drop();
      first.emit({ event: 'fs.changed', seq: 1, data: {} });
      await vi.advanceTimersByTimeAsync(500);
      transport.last.emit({ event: 'fs.changed', seq: 2, data: {} });
      expect(seen).toEqual([2]);
    });

    it('waits longer after each failed try, at most 10 seconds, and starts over after a success', async () => {
      const { transport, client } = setup();
      await settle();
      transport.failing = 5;
      transport.last.drop();
      const opens = () => transport.opens;
      const base = opens();
      // Pauses: 500, 1000, 2000, 4000, 8000.
      for (const [wait, expected] of [
        [500, 1],
        [1000, 2],
        [2000, 3],
        [4000, 4],
        [8000, 5],
      ] as const) {
        await vi.advanceTimersByTimeAsync(wait - 1);
        expect(opens() - base, `before ${wait}`).toBe(expected - 1);
        await vi.advanceTimersByTimeAsync(1);
        expect(opens() - base, `at ${wait}`).toBe(expected);
        expect(client.state).toBe('offline');
      }
      // The sixth try works. The pause was 10 seconds at most (16 s of doubling is cut).
      await vi.advanceTimersByTimeAsync(9999);
      expect(opens() - base).toBe(5);
      await vi.advanceTimersByTimeAsync(1);
      expect(client.state).toBe('online');

      // After a success, the next drop waits 500 ms again.
      const before = opens();
      transport.last.drop();
      await vi.advanceTimersByTimeAsync(500);
      expect(opens()).toBe(before + 1);
      expect(client.state).toBe('online');
    });

    it('tries again when the first link does not open, and stays offline meanwhile', async () => {
      const transport = new FakeTransport();
      transport.failing = 1;
      const client = new EngineClient(() => transport);
      client.start({ topics: ['fs.*'] });
      await settle();
      expect(client.state).toBe('offline');
      await vi.advanceTimersByTimeAsync(500);
      expect(client.state).toBe('online');
    });

    it('closes a link whose subscription fails, and tries again', async () => {
      const transport = new FakeTransport();
      transport.handlers = {
        'bus.subscribe': () => {
          throw { code: 'E_INVALID', message: 'A topic looks like "fs.*".' };
        },
      };
      const client = new EngineClient(() => transport);
      client.start({ topics: ['fs.*'] });
      await settle();
      expect(transport.links[0]?.closed).toBe(true);
      expect(client.state).toBe('offline');
      transport.handlers['bus.subscribe'] = (a) => a;
      await vi.advanceTimersByTimeAsync(500);
      expect(client.state).toBe('online');
    });

    it('rejects a call that waits on a link that drops', async () => {
      const { transport, client } = setup();
      await settle();
      transport.handlers.hang = () =>
        new Promise((_, reject) =>
          setTimeout(
            () => reject({ code: 'E_UNAVAILABLE', message: 'The connection closed.' }),
            10,
          ),
        );
      const pending = client.call('hang').catch((e: unknown) => e);
      transport.last.drop();
      await vi.advanceTimersByTimeAsync(10);
      expect(await pending).toMatchObject({ code: 'E_UNAVAILABLE' });
    });
  });

  it('stops: closes the link, stays closed, and does not try again', async () => {
    const { transport, client } = setup();
    await settle();
    const link = transport.last;
    client.stop();
    expect(link.closed).toBe(true);
    expect(client.state).toBe('closed');
    link.drop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(transport.opens).toBe(1);
    expect(client.state).toBe('closed');
  });

  it('tells a state once', async () => {
    const { transport, client, states } = setup();
    await settle();
    transport.last.drop();
    transport.last.drop();
    expect(states).toEqual(['online', 'offline']);
    expect(client.state).toBe('offline');
  });
});
