/**
 * What the page shows for the state of the link (App.tsx).
 *
 * - The IDEs show when Moss is online and has opened its place (`launched`),
 *   and they stay after that: a drop of the link keeps them mounted, and you
 *   can read. Only a small quiet note says that Moss reconnects.
 * - The full-screen state shows only before the first connection, and when
 *   the page has no engine at all ("closed").
 */
import type { KernelState } from '@engine';

/** What the full-screen state can say. "loading": online, and Moss opens its place. */
export type Waiting = Exclude<KernelState, 'online'> | 'loading';

export interface Screen {
  /** The IDEs are mounted. */
  ides: boolean;
  /** The full-screen state, or null. */
  waiting: Waiting | null;
  /** The quiet note: the IDEs stay, and the link comes back. */
  note: boolean;
}

/**
 * @param went Moss was online and opened its place on this page before.
 */
export function screenOf(state: KernelState, launched: boolean, went: boolean): Screen {
  const online = state === 'online';
  const closed = state === 'closed';
  const ides = !closed && (went || (online && launched));
  const waiting: Waiting | null = ides
    ? null
    : closed
      ? 'closed'
      : online
        ? 'loading'
        : state === 'offline'
          ? 'offline'
          : 'connecting';
  return { ides, waiting, note: ides && !online };
}
