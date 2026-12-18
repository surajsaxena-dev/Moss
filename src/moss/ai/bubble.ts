/**
 * A question asked from a place in Moss travels to the assistant pane: a bubble grows from the
 * button, flies to the pane and becomes it, then fades. With "reduce motion" the pane only pulses.
 * Transform and opacity only; the bubble never takes a click.
 */

const PANE = '[data-testid="ai-panel"]';
const WAIT_MS = 1500;
const FLY_MS = 520;

function reduced(): boolean {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
}

/** The pane, once it is on screen (it may open after the press). */
function paneSoon(): Promise<HTMLElement | null> {
  const now = document.querySelector<HTMLElement>(PANE);
  if (now) return Promise.resolve(now);
  return new Promise((done) => {
    const until = performance.now() + WAIT_MS;
    const look = () => {
      const el = document.querySelector<HTMLElement>(PANE);
      if (el) return done(el);
      if (performance.now() > until) return done(null);
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
}

function pulse(pane: HTMLElement): void {
  pane.classList.remove('is-pulse');
  // Reading the width restarts the animation when a second question comes before the first ends.
  void pane.offsetWidth;
  pane.classList.add('is-pulse');
  window.setTimeout(() => pane.classList.remove('is-pulse'), 700);
}

/** The hue of the place the question came from, else the pane's own. */
function hueOf(origin: Element, pane: HTMLElement): string {
  const own = getComputedStyle(origin).getPropertyValue('--hue').trim();
  return own || getComputedStyle(pane).getPropertyValue('--ai').trim() || 'currentColor';
}

export async function bubbleFrom(origin: Element | null): Promise<void> {
  if (typeof document === 'undefined') return;
  const from = origin?.getBoundingClientRect() ?? null;
  const pane = await paneSoon();
  if (!pane) return;
  if (!from || !origin || reduced() || typeof pane.animate !== 'function') {
    pulse(pane);
    return;
  }
  const to = pane.getBoundingClientRect();
  if (to.width === 0 || to.height === 0) return pulse(pane);
  const hue = hueOf(origin, pane);
  const dot = document.createElement('div');
  dot.className = 'moss-bubble';
  dot.setAttribute('aria-hidden', 'true');
  const size = Math.max(28, Math.min(from.width, from.height));
  Object.assign(dot.style, {
    left: `${to.left}px`,
    top: `${to.top}px`,
    width: `${to.width}px`,
    height: `${to.height}px`,
    background: `color-mix(in srgb, ${hue} 18%, transparent)`,
    borderColor: `color-mix(in srgb, ${hue} 45%, transparent)`,
    transformOrigin: '0 0',
  });
  document.body.append(dot);
  // The bubble is drawn at the pane's size and scaled down to the button, so only transform moves.
  const sx = size / to.width;
  const sy = size / to.height;
  const x0 = from.left + from.width / 2 - size / 2 - to.left;
  const y0 = from.top + from.height / 2 - size / 2 - to.top;
  const flight = dot.animate(
    [
      {
        transform: `translate(${x0}px, ${y0}px) scale(${sx}, ${sy})`,
        opacity: 0.2,
        borderRadius: '999px',
      },
      {
        transform: `translate(${x0 * 0.35}px, ${y0 * 0.35 - 24}px) scale(${Math.max(sx, 0.4)}, ${Math.max(sy, 0.3)})`,
        opacity: 1,
        borderRadius: '28px',
        offset: 0.55,
      },
      { transform: 'translate(0, 0) scale(1, 1)', opacity: 0.5, borderRadius: '14px' },
    ],
    { duration: FLY_MS, easing: 'cubic-bezier(0.34, 1.2, 0.5, 1)', fill: 'forwards' },
  );
  try {
    await flight.finished;
  } catch {
    // Cancelled when the page goes away; the bubble is removed below either way.
  }
  pulse(pane);
  const fade = dot.animate([{ opacity: 0.5 }, { opacity: 0 }], { duration: 220, fill: 'forwards' });
  try {
    await fade.finished;
  } catch {
    // As above.
  }
  dot.remove();
}
