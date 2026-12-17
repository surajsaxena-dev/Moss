/**
 * The four libraries of libraries.dev, each in a chunk of its own: they load by `import()` when an
 * effect first shows, so the main chunk of Moss does not grow. Their styles go into constructable
 * stylesheets (the patches in patches/), because the page of Moss has no inline style.
 */
import { warm } from './env.ts';

export const orbs = () => import('thinking-orbs/engine');
export const beam = () => import('border-beam');
export const gooey = () => import('liquid-gooey');
export const metal = () => import('metal-fx');

// The first screen of Moss is an orb: its chunk starts now. The beam and the pill come a moment
// after the first paint, so the first one that shows does not wait.
warm(orbs);
if (typeof window !== 'undefined') {
  window.setTimeout(() => {
    warm(beam);
    warm(gooey);
  }, 1500);
}
