/**
 * The beam: a light that rides the border of the part that runs (board 43). It has the Threadwork
 * hue of the IDE. Put `<Beam>` inside the part (a card, a button, a bead): it fills the part, never
 * takes a click, and shows only while `active`.
 *
 * With "reduce motion" the light does not ride: a calm ring in the hue fades in and out while the part
 * runs.
 * "Reduce transparency" takes the soft glow away. The library loads on the first `active`.
 */
import { type CSSProperties, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ThreadHue } from '../../moss/themes.ts';
import { useDark, useFx, useLib } from './env.ts';
import { beam } from './libs.ts';
import { beamCss, beamInk } from './model.ts';

/** The radius of the corners of an element, in pixels (a percentage is of the smaller side). */
function radiusOf(el: HTMLElement): number {
  const raw = getComputedStyle(el).borderTopLeftRadius;
  const n = Number.parseFloat(raw);
  if (!Number.isFinite(n)) return 12;
  const box = el.getBoundingClientRect();
  return raw.endsWith('%') ? (n / 100) * Math.min(box.width, box.height) : n;
}

export function Beam({
  active,
  hue,
  size = 'md',
  radius,
  inset = 0,
  strength = 1,
}: {
  active: boolean;
  /** The Threadwork hue: Soul, Atman, Zeal, Gusto, Home or Pulse. */
  hue: ThreadHue;
  /** "sm" for a button or a bead, "md" for a card. */
  size?: 'sm' | 'md';
  /** The corners of the part, in pixels. By default Beam reads them from the part. */
  radius?: number;
  /** How far the beam reaches out of the part, in pixels (a part with a border: 1). */
  inset?: number;
  strength?: number;
}) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const fx = useFx();
  const dark = useDark(ref);
  const lib = useLib(beam, active && fx.beam === 'live');
  // The library stays mounted while the light fades out.
  const [on, setOn] = useState(active);
  if (active && !on) setOn(true);
  const [corner, setCorner] = useState(radius ?? 12);
  useLayoutEffect(() => {
    const part = ref.current?.parentElement;
    if (radius === undefined && part && active) setCorner(radiusOf(part) + inset);
  }, [radius, active, inset]);
  const live = lib !== null && fx.beam === 'live' && (active || on);
  useEffect(() => {
    if (!active && !live) setOn(false);
  }, [active, live]);
  const style = {
    '--fx-hue': beamInk(hue, dark),
    '--fx-beam-inset': `${-inset}px`,
    borderRadius: radius ?? corner,
  } as CSSProperties;
  return (
    <span
      ref={ref}
      className={`fx-beam${live ? ' is-lit' : ''}`}
      style={style}
      aria-hidden
      data-testid="beam"
      data-hue={hue}
      data-active={active ? '' : undefined}
      data-motion={fx.beam}
    >
      {live ? (
        <lib.BorderBeam
          size={size}
          colorVariant="gold"
          staticColors
          theme={dark ? 'dark' : 'light'}
          active={active}
          borderRadius={radius ?? corner}
          strength={strength}
          css={beamCss(fx.glow, dark)}
          onDeactivate={() => setOn(false)}
        >
          <span className="fx-beam-fill" />
        </lib.BorderBeam>
      ) : null}
    </span>
  );
}
