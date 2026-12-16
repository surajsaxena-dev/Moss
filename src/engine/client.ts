/**
 * The link of the screens to Enigma, the engine of Moss.
 *
 * The page starts it once (`kernel.start`). It opens a link through the
 * transport that this page has (detect.ts), subscribes to the event topics,
 * and goes online. When the link drops, the state goes to "offline" and the
 * client opens a new link after a pause (500 ms, then twice as long, at most
 * 10 s). Each new link subscribes again, so the events go on.
 *
 * States:
 * - connecting: the first link opens.
 * - online: calls and events work.
 * - offline: the link dropped, or the engine does not answer. The client tries again.
 * - closed: this page has no engine (it is not in Moss.app, and it has no
 *   dev server token), or the page stopped the client. No retry.
 */

import { detectTransport } from './detect.ts';
import { KernelCallError, toCallError } from './errors.ts';
import type { KernelEvent, Link, Transport } from './transport.ts';

export type KernelState = 'connecting' | 'online' | 'offline' | 'closed';

export interface ConnectOptions {
  /** The event topics to get, for example ["fs.*", "git.*"]. */
  topics?: readonly string[];
}

const RETRY_FIRST_MS = 500;
const RETRY_MAX_MS = 10_000;

export class EngineClient {
  state: KernelState = 'connecting';
  private started = false;
  private transport: Transport | null = null;
  private link: Link | null = null;
  /** The current try to open a link. Events of an older try are not ours any more. */
  private attempt: object | null = null;
  private topics: readonly string[] = [];
  private retry = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly eventListeners = new Set<(e: KernelEvent) => void>();
  private readonly stateListeners = new Set<(s: KernelState) => void>();

  private readonly pick: () => Transport | null;

  /** `pick` finds the transport when the page starts. Tests give their own. */
  constructor(pick: () => Transport | null = detectTransport) {
    this.pick = pick;
  }

  onState(fn: (s: KernelState) => void): () => void {
    this.stateListeners.add(fn);
    return () => this.stateListeners.delete(fn);
  }

  onEvent(fn: (e: KernelEvent) => void): () => void {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  private setState(s: KernelState): void {
    if (this.state === s) return;
    this.state = s;
    for (const fn of this.stateListeners) this.guard(() => fn(s));
  }

  /** Run a listener. A failure does not stop the other listeners, and it still shows as an error. */
  private guard(run: () => void): void {
    try {
      run();
    } catch (error) {
      setTimeout(() => {
        throw error;
      }, 0);
    }
  }

  /** Start: open the link and subscribe to the topics. A second call does nothing. */
  start(options: ConnectOptions = {}): void {
    if (this.started) return;
    this.started = true;
    this.topics = options.topics ?? [];
    this.transport = this.pick();
    if (!this.transport) {
      this.setState('closed');
      return;
    }
    this.setState('connecting');
    void this.open();
  }

  /** Stop the client: close the link and do not try again. */
  stop(): void {
    this.attempt = null;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const link = this.link;
    this.link = null;
    link?.close();
    this.setState('closed');
  }

  private async open(): Promise<void> {
    const transport = this.transport;
    if (!transport) return;
    const attempt = {};
    this.attempt = attempt;
    let link: Link | null = null;
    try {
      link = await transport.open({
        event: (e) => {
          if (this.attempt === attempt) this.emit(e);
        },
        dropped: () => {
          if (this.attempt === attempt) this.lost();
        },
      });
      if (this.attempt !== attempt) {
        link.close();
        return;
      }
      this.link = link;
      // Each new link subscribes again: the engine forgets the topics of a link that ended.
      if (this.topics.length > 0) await link.call('bus.subscribe', { topics: this.topics });
      if (this.attempt !== attempt) return;
      this.retry = 0;
      this.setState('online');
    } catch {
      if (this.attempt !== attempt) return;
      link?.close();
      this.lost();
    }
  }

  /** The link dropped, or a try failed: go offline and try again after a pause. */
  private lost(): void {
    this.attempt = null;
    this.link = null;
    this.setState('offline');
    const delay = Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** this.retry++);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.open();
    }, delay);
  }

  private emit(event: KernelEvent): void {
    for (const fn of this.eventListeners) this.guard(() => fn(event));
  }

  call<T = unknown>(name: string, args: unknown = {}, timeoutMs = 30_000): Promise<T> {
    const link = this.link;
    if (!link || this.state !== 'online') {
      return Promise.reject(new KernelCallError('E_UNAVAILABLE', 'The engine is not connected.'));
    }
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new KernelCallError('E_TIMEOUT', 'The engine did not answer in time.'));
      }, timeoutMs);
      link.call(name, args).then(
        (value) => {
          clearTimeout(timer);
          resolve(value as T);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(toCallError(error));
        },
      );
    });
  }
}

/** The one link of the page. */
export const kernel = new EngineClient();
