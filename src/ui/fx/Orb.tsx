/**
 * The orb: the loader of Moss (board 43). A monochrome orb of dots; its pattern says what Moss
 * does (`orbState`). It replaces the leaf of the mark everywhere that Moss makes you wait; the mark
 * stays the icon of the app and the Home button.
 *
 * The orb has a still frame with "reduce motion". Give `label` when the orb stands alone (a screen
 * reader says it); next to a text that says the same, leave it out and the orb stays silent.
 */
import { type ReactNode, useRef } from 'react';
import { useFx, useLib, useSurfaceDark } from './env.ts';
import { orbs } from './libs.ts';
import { type Activity, type OrbSize, orbState } from './model.ts';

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
  const lib = useLib(orbs);
  const under = useSurfaceDark(ref);
  const dark = surface ? surface === 'dark' : under;
  const { orb } = useFx();
  return (
    <span
      ref={ref}
      className={`fx-orb${className ? ` ${className}` : ''}`}
      style={{ width: size, height: size }}
      {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}
      data-testid="orb"
      data-activity={activity}
      data-orb={orbState(activity)}
      data-size={size}
      data-motion={orb}
    >
      {lib ? (
        <lib.ThinkingOrb
          state={orbState(activity)}
          size={size}
          theme={dark ? 'dark' : 'light'}
          paused={orb === 'still'}
          role="presentation"
          aria-hidden
        />
      ) : null}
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
