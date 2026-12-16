/**
 * A small Node client of the dev server of Enigma, for the setup of the end
 * to end tests: it speaks the same wire contract as the page of Moss.
 *
 * - The first frame is `{"hello":{"token":"<token>"}}`. The server answers
 *   `{"hello":{"ok":true}}`.
 * - A request is `{id, call, args}`. The answer is `{id, ok:true, result}` or
 *   `{id, ok:false, error:{code, message, details}}`.
 * - An event is `{event, seq, data}`.
 *
 * The server wants the Origin of its own page, so the socket sends it (the
 * WebSocket of Node takes `headers`).
 */

export class EngineError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(`${code}: ${message}`);
    this.code = code;
    this.details = details;
  }
}

export interface EngineEvent {
  event: string;
  seq: number;
  data: unknown;
}

type Pending = { resolve(v: unknown): void; reject(e: Error): void };

export class EngineSocket {
  private readonly ws: WebSocket;
  private readonly pending = new Map<string, Pending>();
  private readonly listeners = new Set<(e: EngineEvent) => void>();
  private next = 0;
  private closed = false;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (m) => this.onMessage(String(m.data)));
    ws.addEventListener('close', () => {
      this.closed = true;
      for (const p of this.pending.values()) p.reject(new EngineError('E_UNAVAILABLE', 'closed'));
      this.pending.clear();
    });
  }

  /** Connect, say hello, and wait for the ok. */
  static async connect(port: number, token: string): Promise<EngineSocket> {
    const origin = `http://127.0.0.1:${port}`;
    const Socket = WebSocket as unknown as new (
      url: string,
      init: { headers: Record<string, string> },
    ) => WebSocket;
    const ws = new Socket(`ws://127.0.0.1:${port}/enigma`, { headers: { Origin: origin } });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('The dev server did not answer the hello.')),
        10_000,
      );
      ws.addEventListener('open', () => ws.send(JSON.stringify({ hello: { token } })), {
        once: true,
      });
      ws.addEventListener(
        'error',
        () => reject(new Error('The socket of the dev server failed.')),
        { once: true },
      );
      ws.addEventListener('close', () => reject(new Error('The dev server closed the socket.')), {
        once: true,
      });
      ws.addEventListener(
        'message',
        (m) => {
          clearTimeout(timer);
          const frame = JSON.parse(String(m.data)) as { hello?: { ok?: boolean } };
          if (frame.hello?.ok === true) resolve();
          else reject(new Error('The dev server refused the hello.'));
        },
        { once: true },
      );
    });
    return new EngineSocket(ws);
  }

  private onMessage(text: string): void {
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof frame.event === 'string') {
      for (const fn of this.listeners) fn(frame as unknown as EngineEvent);
      return;
    }
    const id = typeof frame.id === 'string' ? frame.id : null;
    const call = id ? this.pending.get(id) : undefined;
    if (!id || !call) return;
    this.pending.delete(id);
    if (frame.ok === true) call.resolve(frame.result);
    else {
      const e = (frame.error ?? {}) as {
        code?: string;
        message?: string;
        details?: Record<string, unknown>;
      };
      call.reject(
        new EngineError(e.code ?? 'E_INTERNAL', e.message ?? 'The call failed.', e.details),
      );
    }
  }

  call<T = unknown>(name: string, args: unknown = {}): Promise<T> {
    if (this.closed) return Promise.reject(new EngineError('E_UNAVAILABLE', 'closed'));
    const id = `n${++this.next}`;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.ws.send(JSON.stringify({ id, call: name, args }));
    });
  }

  /** Get the events of some topics, for example `["fs.*"]`. */
  async subscribe(topics: string[], on: (e: EngineEvent) => void): Promise<() => void> {
    this.listeners.add(on);
    await this.call('bus.subscribe', { topics });
    return () => this.listeners.delete(on);
  }

  /**
   * Open a folder as a project: the dev server gives the folder to the next
   * folder chooser (`devserver.chooseNext`), and `repo.open` takes it.
   */
  async mount(path: string): Promise<{ repo: { id: string; name: string }; created: boolean }> {
    await this.call('devserver.chooseNext', { path });
    const r = await this.call<{ repo: { id: string; name: string } | null; created: boolean }>(
      'repo.open',
    );
    if (!r.repo) throw new EngineError('E_NOT_FOUND', `repo.open gave no project for ${path}`);
    return { repo: r.repo, created: r.created };
  }

  /**
   * Give a consent ("write" or "shell") with no dialog, as the command line of the old kernel did. A
   * test uses it so the three dialogs of a minute stay for the dialogs that the test is about.
   */
  async grant(repoId: string, scope: 'write' | 'shell'): Promise<void> {
    await this.call('devserver.grant', { repoId, scope });
  }

  /**
   * Put a secret in the vault of the dev server (in memory), with no dialog. Do it at the start of a
   * test: Enigma keeps the masks of the secrets for a minute after the first request that needs them.
   */
  async setSecret(name: string, value: string): Promise<void> {
    await this.call('devserver.secret', { name, value });
  }

  close(): void {
    this.closed = true;
    this.ws.close();
  }
}
