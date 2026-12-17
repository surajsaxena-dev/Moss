/**
 * Liquid metal: the one big action of a screen (board 43). Wrap the button: `<Metal><button …/></Metal>`.
 * Use it once on a screen, never on every button. The metal is a ring of WebGL2 light around the
 * button; the button stays the real control, with its focus ring and its keys.
 *
 * With "reduce motion" the metal shows one still frame, and "reduce transparency" takes its glow
 * away. A page without WebGL2 or constructable stylesheets keeps the plain button.
 */
import type { ReactElement } from 'react';
import { useRef } from 'react';
import { useDark, useFx, useLib } from './env.ts';
import { metal } from './libs.ts';

export function Metal({
  children,
  surface,
  ink,
}: {
  children: ReactElement;
  /** The fill inside the ring: any CSS color, `var()` included. The button keeps no fill of its own. */
  surface?: string;
  /** The color of the words of the button. */
  ink?: string;
}) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const fx = useFx();
  const dark = useDark(ref);
  const lib = useLib(metal, fx.metal !== 'plain');
  return (
    <span ref={ref} className="fx-metal" data-testid="metal" data-motion={fx.metal}>
      {lib && fx.metal !== 'plain' ? (
        <lib.MetalFx
          variant="button"
          preset="silver"
          theme={dark ? 'dark' : 'light'}
          paused={fx.metal === 'still'}
          disableGlow={!fx.glow}
          strength={0.9}
          style={{ ...(surface ? { background: surface } : {}), ...(ink ? { color: ink } : {}) }}
        >
          {children}
        </lib.MetalFx>
      ) : (
        children
      )}
    </span>
  );
}
