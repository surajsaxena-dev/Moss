/**
 * The transport of the dev server and of the tests: a WebSocket to
 * `ws://<host>/enigma`.
 *
 * 1. The first frame is `{"hello":{"token":"<token>"}}`. The server answers
 *    `{"hello":{"ok":true}}`. Any other answer, or a close, is a refusal.
 * 2. A request is `{id, call, args}`. The answer is `{id, ok:true, result}` or
 *    `{id, ok:false, error:{code, message, details}}`.
 * 3. An event is `{event, seq, data}`.
 *
 * The ids are short strings ("a1", "a2" ...).
 */
import { KernelCallError, toCallError, type WireError } from './errors.ts';
import type { Link, LinkEvents, Transport } from './transport.ts';

/** The parts of a WebSocket that the transport uses. A test gives a fake one. */
export interface SocketLike {
  send(data: string): void;
  close(): void;
  on(type: 'open' | 'close' | 'error', fn: () => void): void;
  on(type: 'message', fn: (data: unknown) => void): void;
}

/** The WebSocket of the browser, as a SocketLike. */
function browserSocket(url: string): SocketLike {
  const ws = new WebSocket(url);
  return {
    send: (data) => ws.send(data),
    close: () => ws.close(),
    on(type: 'open' | 'close' | 'error' | 'message', fn: (data?: unknown) => void) {
      if (type === 'message') ws.addEventListener('message', (e) => fn(e.data));
      else ws.addEventListener(type, () => fn());
    },
  };
}

export interface SocketOptions {
  /** The token of the dev server (the fragment "#enigma=<token>" of the page). */
  token: string;
  /** The address of the socket. By default `ws://<location.host>/enigma`. */
  url?: string;
  /** Make the socket. By default a WebSocket of the browser. */
  connect?: (url: string) => SocketLike;
  /** How long the hello may take, in ms. */
  helloTimeoutMs?: number;
}

export const SOCKET_PATH = '/enigma';

function defaultUrl(): string {
  const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws';
  return `${scheme}://${window.location.host}${SOCKET_PATH}`;
}

type Pending = { resolve(value: unknown): void; reject(error: Error): void };

function parse(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text) as unknown;
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function socketTransport(options: SocketOptions): Transport {
  return {
    open(events: LinkEvents): Promise<Link> {
      return new Promise<Link>((resolve, reject) => {
        const socket = (options.connect ?? browserSocket)(options.url ?? defaultUrl());
        const pending = new Map<string, Pending>();
        let next = 0;
        let ready = false;
        let closing = false;

        const hello = setTimeout(() => {
          if (ready) return;
          closing = true;
          reject(new KernelCallError('E_UNAVAILABLE', 'The engine did not answer the hello.'));
          socket.close();
        }, options.helloTimeoutMs ?? 10_000);

        const link: Link = {
          call(name, args) {
            if (closing) {
              return Promise.reject(new KernelCallError('E_UNAVAILABLE', 'The link is closed.'));
            }
            const id = `a${++next}`;
            return new Promise<unknown>((res, rej) => {
              pending.set(id, { resolve: res, reject: rej });
              try {
                socket.send(JSON.stringify({ id, call: name, args }));
              } catch (error) {
                pending.delete(id);
                rej(toCallError(error));
              }
            });
          },
          close() {
            closing = true;
            clearTimeout(hello);
            socket.close();
          },
        };

        socket.on('open', () => {
          socket.send(JSON.stringify({ hello: { token: options.token } }));
        });

        socket.on('message', (data) => {
          const frame = parse(String(data));
          if (!frame) return;
          if (!ready) {
            const answer = frame.hello as { ok?: unknown } | undefined;
            clearTimeout(hello);
            if (answer?.ok === true) {
              ready = true;
              resolve(link);
            } else {
              closing = true;
              reject(new KernelCallError('E_DENIED', 'The engine did not accept this page.'));
              socket.close();
            }
            return;
          }
          if (typeof frame.event === 'string') {
            events.event({
              event: frame.event,
              seq: typeof frame.seq === 'number' ? frame.seq : 0,
              data: frame.data,
            });
            return;
          }
          const id = typeof frame.id === 'string' ? frame.id : null;
          const call = id ? pending.get(id) : undefined;
          if (!id || !call) return;
          pending.delete(id);
          if (frame.ok === true) call.resolve(frame.result);
          else call.reject(toCallError(frame.error as WireError));
        });

        socket.on('close', () => {
          clearTimeout(hello);
          for (const call of pending.values())
            call.reject(new KernelCallError('E_UNAVAILABLE', 'The connection closed.'));
          pending.clear();
          if (!ready) {
            reject(new KernelCallError('E_UNAVAILABLE', 'The engine is not there.'));
          } else if (!closing) {
            closing = true;
            events.dropped();
          }
        });

        // A failed socket closes next: the close handler tells the rest.
        socket.on('error', () => {});
      });
    },
  };
}
