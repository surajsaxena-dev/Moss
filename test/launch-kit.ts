/**
 * A fake engine for the tests of Gusto's launch path: it answers the calls
 * that a test names, records every call, and sends events to the listeners
 * of the page, as Enigma does. A test file mocks "@engine" with `engineMock`.
 */
import { vi } from 'vitest';
import { Turns } from '../src/engine/turns.ts';

type Handler = (args: Record<string, unknown>) => unknown;
type Listener = (e: { event: string; seq: number; data: unknown }) => void;

export class KernelCallError extends Error {
  code: string;
  details: Record<string, unknown> | undefined;
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

/** The answer of each call: a value, or a function that gives one (a promise for a call that waits). */
export const answers = new Map<string, Handler>();
export const calls: Array<[string, Record<string, unknown>]> = [];
export const listeners = new Set<Listener>();
export const openUrl = vi.fn();

export const kernelMock = {
  state: 'online',
  call: async (name: string, args: Record<string, unknown> = {}) => {
    calls.push([name, args]);
    const answer = answers.get(name);
    if (!answer)
      throw new KernelCallError('E_UNAVAILABLE', `${name} is not in this build of Moss yet.`);
    return answer(args);
  },
  onEvent: (fn: Listener) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  onState: () => () => {},
};

export const engineMock = { KernelCallError, kernel: kernelMock, openUrl, Turns };

let seq = 0;
export function emit(event: string, data: unknown): void {
  for (const fn of [...listeners]) fn({ event, seq: ++seq, data });
}

/** The names of the calls that were made, in order. */
export const names = () => calls.map(([n]) => n);

/** The arguments of the calls with a name. */
export const argsOf = (name: string) => calls.filter(([n]) => n === name).map(([, a]) => a);

/** Forget the calls and the answers (the listeners of the modules stay). */
export function resetKit(): void {
  calls.length = 0;
  answers.clear();
  openUrl.mockClear();
}

/** A storage of the browser, in memory. */
export function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k: string) => m.get(k) ?? null,
    key: (i: number) => [...m.keys()][i] ?? null,
    removeItem: (k: string) => void m.delete(k),
    setItem: (k: string, v: string) => void m.set(k, String(v)),
  };
}

/** A pause for the timers of the modules (the end of a terminal waits a moment for its last output). */
export const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
