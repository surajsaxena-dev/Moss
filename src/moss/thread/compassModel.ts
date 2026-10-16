/**
 * The model of the compass (⌃⌘M): pure functions for the places of the IDEs
 * on the dial, the turn of the needle, and the file that comes with you.
 * The first IDE sits at the top; the others follow clockwise.
 */
import type { IdeEngine } from '../ides.ts';

/** The angle of the IDE number `i` of `n` on the dial, in degrees clockwise from the top. */
export function angleOf(i: number, n: number): number {
  return n > 0 ? (((i % n) + n) % n) * (360 / n) : 0;
}

/** The point at an angle (degrees clockwise from the top) and a radius from a center. */
export function pointOn(
  deg: number,
  radius: number,
  cx: number,
  cy: number,
): { x: number; y: number } {
  const a = (deg * Math.PI) / 180;
  const round = (v: number) => Math.round(v * 100) / 100;
  return { x: round(cx + radius * Math.sin(a)), y: round(cy - radius * Math.cos(a)) };
}

/**
 * The next angle of the needle: the angle of the target, turned from the
 * angle now in a direction (1 clockwise, -1 back, 0 the short way). The
 * needle never turns more than once around, and stays when it points at the
 * target already.
 */
export function turnTo(current: number, target: number, dir: -1 | 0 | 1): number {
  const norm = (v: number) => ((v % 360) + 360) % 360;
  const delta = norm(target - current);
  if (delta === 0) return current;
  if (dir > 0) return current + delta;
  if (dir < 0) return current - (360 - delta);
  return delta <= 180 ? current + delta : current - (360 - delta);
}

/**
 * The next index of the needle: one step from the IDE at the needle, or from
 * the room in front. From a room that is not an IDE (Moss Home), M goes to
 * the first IDE and Shift and M to the last one.
 */
export function stepIndex(from: number, step: 1 | -1, n: number): number {
  if (n <= 0) return 0;
  if (from < 0 || from >= n) return step > 0 ? 0 : n - 1;
  return (from + step + n) % n;
}

/** The file in front, as the compass needs it. */
export interface FrontFile {
  path: string;
  binary: boolean;
  error: string | null;
}

/**
 * True when the file in front comes with you to an IDE: it opens there too.
 * A notebook shows only in a notebook IDE, and the notebook IDE shows only
 * notebooks. A file that did not load stays where it is.
 */
export function comesWith(front: FrontFile | null, engine: IdeEngine): boolean {
  if (!front || front.binary || front.error) return false;
  const notebook = front.path.toLowerCase().endsWith('.ipynb');
  return notebook === (engine === 'notebook');
}
