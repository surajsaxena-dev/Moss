/**
 * Motion helpers of Moss. The motions of the IDEs (the river of the debugger,
 * the orbit map) stop when the person asks for less motion.
 */

/** True when the person asks for less motion. */
export function reducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  );
}
