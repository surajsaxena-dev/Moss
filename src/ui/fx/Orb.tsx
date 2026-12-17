/**
 * The orb: the loader of Moss (board 43). A monochrome orb of dots; its pattern says what Moss
 * does (`orbState`). It replaces the leaf of the mark everywhere that Moss makes you wait; the mark
 * stays the icon of the app and the Home button.
 *
 * The orb turns with "reduce motion" too, as the progress wheel of macOS does: it stays in its place,
 * and a still loader says that Moss hangs. The component of the library stops it there, so Moss runs
 * the frames of its engine here.
 *
 * Give `label` when the orb stands alone (a screen reader says it); next to a text that says the
 * same, leave it out and the orb stays silent.
 */
import { type ReactNode, useEffect, useRef } from 'react';
import type { OrbState } from 'thinking-orbs/engine';
import { useLib, useSurfaceDark } from './env.ts';
import { orbs } from './libs.ts';
import { type Activity, type OrbSize, orbState } from './model.ts';

/** Draw the orb while it is on the screen. Returns what stops it. */
function turn(
  canvas: HTMLCanvasElement,
  { MODE_FRAMES, paintFrame, resolvePreset }: Awaited<ReturnType<typeof orbs>>,
  state: OrbState,
  size: OrbSize,
  dark: boolean,
): (() => void) | undefined {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = canvas.height = Math.round(size * dpr);
  ctx.scale(dpr, dpr);
  const { mode, speed, opts } = resolvePreset(state, size);
  let next = 0;
  const draw = () => {
    ctx.clearRect(0, 0, size, size);
    paintFrame(ctx, MODE_FRAMES[mode](size, (performance.now() / 1000) * speed, opts), dark);
  };
  const loop = () => {
    draw();
    next = requestAnimationFrame(loop);
  };
  draw();
  const watch = new IntersectionObserver((seen) => {
    cancelAnimationFrame(next);
    if (seen.at(-1)?.isIntersecting) loop();
  });
  watch.observe(canvas);
  return () => {
    watch.disconnect();
    cancelAnimationFrame(next);
  };
}

export function Orb({
  activity,
  size = 20,
  label,
  surface,
  className,
}: {
  activity: Activity;
  size?: OrbSize;
  label?: string;
  /** The surface under the orb, when the orb should not read it from the page. */
  surface?: 'light' | 'dark';
  className?: string;
}) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const lib = useLib(orbs);
  const under = useSurfaceDark(ref);
  const dark = surface ? surface === 'dark' : under;
  const state = orbState(activity);
  useEffect(() => {
    if (lib && canvas.current) return turn(canvas.current, lib, state, size, dark);
  }, [lib, state, size, dark]);
  return (
    <span
      ref={ref}
      className={`fx-orb${className ? ` ${className}` : ''}`}
      style={{ width: size, height: size }}
      {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}
      data-testid="orb"
      data-activity={activity}
      data-orb={state}
      data-size={size}
    >
      <canvas ref={canvas} style={{ width: size, height: size }} />
    </span>
  );
}

/** A wait in a line: a small orb, then the words that say what Moss waits for. */
export function Wait({
  activity,
  children,
  className,
}: {
  activity: Activity;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span className={`fx-wait${className ? ` ${className}` : ''}`}>
      <Orb activity={activity} size={20} />
      <span>{children}</span>
    </span>
  );
}
