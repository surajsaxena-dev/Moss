/**
 * The motion of an answer, only when it comes (a change of state):
 *
 * 1. The thread goes out through the phases of the time, each drawn in a
 *    time that follows its real share, a knot at the end of each one.
 * 2. It turns at the host with the status, then comes back.
 * 3. The answer opens line by line, 40 ms apart.
 * 4. The checks settle, 70 ms apart.
 *
 * With "reduce motion": no drawing, the parts fade in. One plan gives the
 * times, so the picks in the editor settle in step with the answer.
 */

export const OUT_MS = 860;
export const TURN_MS = 180;
export const BACK_MS = 420;
export const LINE_GAP = 40;
export const CHECK_GAP = 70;

export interface MotionPlan {
  reduce: boolean;
  /** When the thread starts (ms after the answer came). */
  start: number;
  /** The time of each phase out. */
  out: number[];
  /** When the turn starts. */
  turnAt: number;
  /** When the thread is back home. */
  backAt: number;
  /** When the first line of the answer rises. */
  linesAt: number;
  /** When the first check settles. */
  checksAt: number;
  /** When all is still. */
  end: number;
}

export function reducedMotion(): boolean {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

/** The plan of the motion of an answer with its phases, its lines and its checks. */
export function motionPlan(
  phaseMs: readonly number[],
  lines: number,
  checks: number,
  reduce: boolean,
): MotionPlan {
  if (reduce)
    return {
      reduce,
      start: 0,
      out: phaseMs.map(() => 0),
      turnAt: 0,
      backAt: 0,
      linesAt: 0,
      checksAt: 120,
      end: 400,
    };
  const start = 240;
  const sum = phaseMs.reduce((a, b) => a + b, 0);
  const out = phaseMs.map((ms) =>
    sum > 0 ? Math.round((OUT_MS * ms) / sum) : Math.round(OUT_MS / Math.max(1, phaseMs.length)),
  );
  const turnAt = start + out.reduce((a, b) => a + b, 0);
  const backAt = turnAt + TURN_MS + BACK_MS;
  const linesAt = backAt + 20;
  const checksAt = linesAt + Math.min(lines, 40) * LINE_GAP + 120;
  return {
    reduce,
    start,
    out,
    turnAt,
    backAt,
    linesAt,
    checksAt,
    end: checksAt + checks * CHECK_GAP + 320,
  };
}

type Frames = Keyframe[];
const EASE = 'cubic-bezier(0.2, 0.8, 0.2, 1)';
const SPRING = 'cubic-bezier(0.34, 1.36, 0.5, 1)';

export const RISE: Frames = [
  { opacity: 0, transform: 'translateY(5px)' },
  { opacity: 1, transform: 'none' },
];
export const POP: Frames = [
  { opacity: 0, transform: 'scale(0.4)' },
  { opacity: 1, transform: 'scale(1)' },
];
export const FADE: Frames = [{ opacity: 0 }, { opacity: 1 }];
export const DRAW: Frames = [{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }];

/** A group of animations that stop together. */
export class Timeline {
  private list: Animation[] = [];
  at(
    el: Element | null | undefined,
    frames: Frames,
    delay: number,
    duration: number,
    easing = EASE,
  ): void {
    if (!el || typeof (el as HTMLElement).animate !== 'function') return;
    this.list.push((el as HTMLElement).animate(frames, { delay, duration, easing, fill: 'both' }));
  }
  pop(el: Element | null | undefined, delay: number, duration = 220): void {
    this.at(el, POP, delay, duration, SPRING);
  }
  /** Draw a path with pathLength="1" from its start. */
  draw(el: Element | null | undefined, delay: number, duration: number, easing = 'linear'): void {
    if (!el) return;
    (el as SVGElement).style.strokeDasharray = '1';
    this.at(el, DRAW, delay, duration, easing);
  }
  stop(): void {
    for (const a of this.list) a.cancel();
    this.list = [];
  }
  /** Let the animations end where they are, and forget them. */
  finish(): void {
    for (const a of this.list) a.finish();
    this.list = [];
  }
}
