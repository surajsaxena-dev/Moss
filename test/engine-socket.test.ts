/**
 * The transport of the dev server and of the tests (src/engine/socket.ts),
 * with a fake socket: the hello, a call and its answer, a refusal, events,
 * and what happens to waiting calls when the socket closes. The last test
 * runs the whole client over it: a drop, a new socket, a new subscription.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EngineClient } from '../src/engine/client.ts';
import { enigmaToken } from '../src/engine/detect.ts';
import { KernelCallError } from '../src/engine/errors.ts';
import { type SocketLike, socketTransport } from '../src/engine/socket.ts';
import type { KernelEvent, LinkEvents } from '../src/engine/transport.ts';

class FakeSocket implements SocketLike {
  readonly sent: Array<Record<string, unknown>> = [];
  closed = false;
  private readonly on_: Record<string, Array<(data?: unknown) => void>> = {};
  readonly url: string;
  constructor(url: string) {
    this.url = url;
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.fire('close');
  }
  on(type: string, fn: (data?: unknown) => void): void {
    this.on_[type] = [...(this.on_[type] ?? []), fn];
  }
  private fire(type: string, data?: unknown): void {
    for (const fn of this.on_[type] ?? []) fn(data);
  }
  // What the server does.
  open(): void {
    this.fire('open');
  }
  say(frame: unknown): void {
    this.fire('message', typeof frame === 'string' ? frame : JSON.stringify(frame));
  }
  hangUp(): void {
    this.closed = true;
    this.fire('close');
  }
}

function make(token = 'tok') {
  const sockets: FakeSocket[] = [];
  const transport = socketTransport({
    token,
    url: 'ws://127.0.0.1:4000/enigma',
    connect: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
  });
  const events: KernelEvent[] = [];
  let dropped = 0;
  const handlers: LinkEvents = { event: (e) => events.push(e), dropped: () => dropped++ };
  return { sockets, transport, events, handlers, dropped: () => dropped };
}

/** Open a link: the socket opens, and the server accepts the hello. */
async function opened(token?: string) {
  const m = make(token);
  const link = m.transport.open(m.handlers);
  const socket = m.sockets[0] as FakeSocket;
  socket.open();
  socket.say({ hello: { ok: true } });
  return { ...m, socket, link: await link };
}

describe('the transport of the dev server', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends the hello with the token as the first frame, and opens at its ok', async () => {
    const m = make('abc123');
    let open = false;
    const link = m.transport.open(m.handlers).then((l) => {
      open = true;
      return l;
    });
    const socket = m.sockets[0] as FakeSocket;
    expect(socket.url).toBe('ws://127.0.0.1:4000/enigma');
    expect(socket.sent).toEqual([]);
    socket.open();
    expect(socket.sent).toEqual([{ hello: { token: 'abc123' } }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(open).toBe(false);
    socket.say({ hello: { ok: true } });
    await link;
    expect(open).toBe(true);
  });

  it('refuses when the server does not accept the hello', async () => {
    const m = make();
    const link = m.transport.open(m.handlers).catch((e: unknown) => e);
    const socket = m.sockets[0] as FakeSocket;
    socket.open();
    socket.say({ hello: { ok: false } });
    expect(await link).toBeInstanceOf(KernelCallError);
    expect(await link).toMatchObject({ code: 'E_DENIED' });
    expect(socket.closed).toBe(true);
  });

  it('fails when the socket closes before the hello', async () => {
    const m = make();
    const link = m.transport.open(m.handlers).catch((e: unknown) => e);
    (m.sockets[0] as FakeSocket).hangUp();
    expect(await link).toMatchObject({ code: 'E_UNAVAILABLE' });
  });

  it('fails when the hello gets no answer in time', async () => {
    const m = make();
    const link = m.transport.open(m.handlers).catch((e: unknown) => e);
    (m.sockets[0] as FakeSocket).open();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await link).toMatchObject({ code: 'E_UNAVAILABLE' });
    expect((m.sockets[0] as FakeSocket).closed).toBe(true);
  });

  it('sends a request as {id, call, args} and gives the result of the answer', async () => {
    const { socket, link } = await opened();
    const answer = link.call('fs.read', { repoId: 'r_1', path: 'a.ts' });
    const request = socket.sent[1] as { id: string; call: string; args: unknown };
    expect(request).toEqual({
      id: request.id,
      call: 'fs.read',
      args: { repoId: 'r_1', path: 'a.ts' },
    });
    expect(typeof request.id).toBe('string');
    socket.say({ id: request.id, ok: true, result: { text: 'hi' } });
    await expect(answer).resolves.toEqual({ text: 'hi' });
  });

  it('matches answers to requests by id, in any order', async () => {
    const { socket, link } = await opened();
    const a = link.call('one', {});
    const b = link.call('two', {});
    const ids = socket.sent.slice(1).map((r) => r.id as string);
    expect(new Set(ids).size).toBe(2);
    socket.say({ id: ids[1], ok: true, result: 2 });
    socket.say({ id: ids[0], ok: true, result: 1 });
    await expect(Promise.all([a, b])).resolves.toEqual([1, 2]);
  });

  it('turns an error answer into a KernelCallError with its details', async () => {
    const { socket, link } = await opened();
    const answer = link.call('fs.write', {}).catch((e: unknown) => e);
    const id = (socket.sent[1] as { id: string }).id;
    socket.say({
      id,
      ok: false,
      error: { code: 'E_DENIED', message: 'Allow changes first.', details: { consent: 'needed' } },
    });
    const error = await answer;
    expect(error).toBeInstanceOf(KernelCallError);
    expect(error).toMatchObject({
      code: 'E_DENIED',
      message: 'Allow changes first.',
      details: { consent: 'needed' },
    });
  });

  it('gives an error with no details its code and message', async () => {
    const { socket, link } = await opened();
    const answer = link.call('fs.read', {}).catch((e: unknown) => e);
    const id = (socket.sent[1] as { id: string }).id;
    socket.say({ id, ok: false, error: { code: 'E_NOT_FOUND', message: 'It is not there.' } });
    expect(await answer).toMatchObject({ code: 'E_NOT_FOUND', details: undefined });
  });

  it('gives the events {event, seq, data}, and ignores a frame that is not JSON', async () => {
    const { socket, events } = await opened();
    socket.say({ event: 'fs.changed', seq: 7, data: { repoId: 'r_1' } });
    socket.say('not json');
    socket.say({ id: 'unknown', ok: true, result: 1 });
    expect(events).toEqual([{ event: 'fs.changed', seq: 7, data: { repoId: 'r_1' } }]);
  });

  it('rejects the calls that wait when the socket drops, and says so once', async () => {
    const { socket, link, dropped } = await opened();
    const answer = link.call('slow', {}).catch((e: unknown) => e);
    socket.hangUp();
    expect(await answer).toMatchObject({ code: 'E_UNAVAILABLE' });
    expect(dropped()).toBe(1);
    await expect(link.call('later', {})).rejects.toMatchObject({ code: 'E_UNAVAILABLE' });
  });

  it('does not say "dropped" for a close that the page asked for', async () => {
    const { socket, link, dropped } = await opened();
    link.close();
    expect(socket.closed).toBe(true);
    expect(dropped()).toBe(0);
  });
});

describe('the client over the socket', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('subscribes, drops, opens a new socket with a new hello, and subscribes again', async () => {
    const sockets: FakeSocket[] = [];
    const transport = socketTransport({
      token: 'tok',
      url: 'ws://127.0.0.1:4000/enigma',
      connect: (url) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        return s;
      },
    });
    // The server of this test: it accepts the hello and answers each request with its own call name.
    const serve = (socket: FakeSocket) => {
      socket.open();
      socket.say({ hello: { ok: true } });
      const answer = socket.sent.length;
      return async () => {
        await vi.advanceTimersByTimeAsync(0);
        for (const request of socket.sent.slice(answer) as Array<{ id: string; call: string }>)
          socket.say({ id: request.id, ok: true, result: { call: request.call } });
      };
    };
    const client = new EngineClient(() => transport);
    const seen: string[] = [];
    client.onEvent((e) => seen.push(`${e.event}:${e.seq}`));
    client.start({ topics: ['fs.*', 'app.*'] });

    const first = sockets[0] as FakeSocket;
    const reply1 = serve(first);
    await vi.advanceTimersByTimeAsync(0);
    await reply1();
    expect(client.state).toBe('online');
    expect(first.sent).toEqual([
      { hello: { token: 'tok' } },
      { id: expect.any(String), call: 'bus.subscribe', args: { topics: ['fs.*', 'app.*'] } },
    ]);

    first.say({ event: 'fs.changed', seq: 1, data: {} });
    first.hangUp();
    expect(client.state).toBe('offline');
    first.say({ event: 'fs.changed', seq: 2, data: {} });

    await vi.advanceTimersByTimeAsync(500);
    const second = sockets[1] as FakeSocket;
    expect(second).toBeDefined();
    const reply2 = serve(second);
    await vi.advanceTimersByTimeAsync(0);
    await reply2();
    expect(client.state).toBe('online');
    expect(second.sent[0]).toEqual({ hello: { token: 'tok' } });
    expect(second.sent[1]).toMatchObject({
      call: 'bus.subscribe',
      args: { topics: ['fs.*', 'app.*'] },
    });

    second.say({ event: 'app.open', seq: 3, data: { repoId: 'r_1' } });
    expect(seen).toEqual(['fs.changed:1', 'app.open:3']);
  });
});

describe('the token in the address', () => {
  it('reads #enigma=<token>', () => {
    expect(enigmaToken('#enigma=0a1b2c')).toBe('0a1b2c');
    expect(enigmaToken('#x=1&enigma=0a1b2c&y=2')).toBe('0a1b2c');
    expect(enigmaToken('#enigma=a%2Bb')).toBe('a+b');
  });

  it('finds none in other fragments', () => {
    expect(enigmaToken('')).toBeNull();
    expect(enigmaToken(undefined)).toBeNull();
    expect(enigmaToken('#enigma=')).toBeNull();
    expect(enigmaToken('#notenigma=abc')).toBeNull();
    expect(enigmaToken('#room=soul')).toBeNull();
  });
});
