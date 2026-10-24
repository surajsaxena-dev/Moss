/**
 * The media settings of the end to end tests, and an audit of a picture.
 *
 * - MOSS_E2E_LOOK runs any test file in other settings: a list of "pastel",
 *   "reduce-motion", "reduce-transparency" and "w<width>" (for example
 *   "pastel,reduce-motion,w900"). Each new page gets them; the window of
 *   Moss fills the page, so the width is the width of Moss.
 * - MOSS_E2E_AUDIT=1 makes `shot` also write <name>.json next to the
 *   picture: text with low contrast, text that is cut, a part out of the
 *   window, a sideways scroll, glass, and each motion since the last shot.
 *
 * Playwright has no option for Reduce transparency, so the media features go
 * to Chrome over CDP, all three in one call (a second call would replace them).
 */
import type { BrowserContext, BrowserContextOptions, Frame, Page } from 'playwright-core';

export interface Look {
  pastel: boolean;
  reduceMotion: boolean;
  reduceTransparency: boolean;
  width: number | null;
}

function lookOf(value: string | undefined): Look | null {
  if (!value) return null;
  const parts = value.split(',').map((p) => p.trim());
  const w = parts.find((p) => /^w\d+$/.test(p));
  return {
    pastel: parts.includes('pastel'),
    reduceMotion: parts.includes('reduce-motion'),
    reduceTransparency: parts.includes('reduce-transparency'),
    width: w ? Number(w.slice(1)) : null,
  };
}

export const LOOK = lookOf(process.env.MOSS_E2E_LOOK);
export const AUDIT = process.env.MOSS_E2E_AUDIT === '1';

/** The options of a new context in the settings of MOSS_E2E_LOOK. */
export function withLook(options: BrowserContextOptions = {}): BrowserContextOptions {
  if (!LOOK) return options;
  return {
    ...options,
    ...(LOOK.width
      ? { viewport: { width: LOOK.width, height: options.viewport?.height ?? 900 } }
      : {}),
    // A test that sets its own media keeps them.
    colorScheme: options.colorScheme ?? (LOOK.pastel ? 'light' : 'dark'),
    reducedMotion: options.reducedMotion ?? (LOOK.reduceMotion ? 'reduce' : 'no-preference'),
  };
}

export interface Media {
  pastel: boolean;
  reduceMotion: boolean;
  reduceTransparency: boolean;
}

/** The pages that have their media features already (openDesktop leaves them as they are). */
export const emulated = new WeakSet<Page>();

/** Give a page and each frame of it on its own process the media features. */
export async function emulate(page: Page, media: Media): Promise<void> {
  emulated.add(page);
  const features = [
    { name: 'prefers-color-scheme', value: media.pastel ? 'light' : 'dark' },
    { name: 'prefers-reduced-motion', value: media.reduceMotion ? 'reduce' : 'no-preference' },
    {
      name: 'prefers-reduced-transparency',
      value: media.reduceTransparency ? 'reduce' : 'no-preference',
    },
  ];
  const context: BrowserContext = page.context();
  const send = async (target: Page | Frame) => {
    try {
      const cdp = await context.newCDPSession(target);
      await cdp.send('Emulation.setEmulatedMedia', { features });
    } catch {
      // A frame in the process of its page takes the features of the page.
    }
  };
  await send(page);
  for (const f of page.frames()) if (f !== page.mainFrame()) await send(f);
  page.on('frameattached', (f) => void send(f));
  page.on('framenavigated', (f) => {
    if (f !== page.mainFrame()) void send(f);
  });
}

/**
 * An init script for each frame: it keeps each animation and transition that
 * starts (its name, length and whether it moves), for the audit.
 */
export const recordMotion = (): string => `var __name = (f) => f; (${keepMotion.toString()})()`;

function keepMotion(): void {
  const seen = new WeakSet<Animation>();
  const list: unknown[] = [];
  (window as unknown as { motions: unknown[] }).motions = list;
  const step = () => {
    for (const a of document.getAnimations()) {
      if (seen.has(a)) continue;
      seen.add(a);
      const effect = a.effect as KeyframeEffect | null;
      const el = effect?.target as Element | null;
      const frames = effect?.getKeyframes() ?? [];
      // It moves when a transform changes from frame to frame, or when one frame moves from the rest.
      const moves = ['transform', 'translate', 'scale', 'rotate'].some((p) => {
        const values = frames.map((k) => k[p]).filter((v) => typeof v === 'string');
        if (values.length === 0) return false;
        if (values.length === 1) return !/^(none|0px|0px 0px|1|0deg)$/.test(values[0] as string);
        return new Set(values).size > 1;
      });
      const timing = effect?.getComputedTiming();
      list.push({
        name:
          (a as CSSAnimation).animationName ??
          (a as CSSTransition).transitionProperty ??
          a.id ??
          'script',
        ms: Number(timing?.duration ?? 0),
        moves,
        on: el
          ? `${el.tagName.toLowerCase()}${el.getAttribute('data-testid') ? `[${el.getAttribute('data-testid')}]` : ''}.${String(
              el.className?.toString?.() ?? '',
            )
              .split(' ')
              .slice(0, 2)
              .join('.')}`
          : '',
      });
    }
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

export interface Finding {
  kind: 'contrast' | 'clipped' | 'outside' | 'sideways' | 'glass' | 'motion';
  on: string;
  text?: string;
  detail: string;
}

/** The audit of the page of a frame now (it runs in the frame). */
function auditHere(
  reduceMotion: boolean,
  reduceTransparency: boolean,
): {
  media: Record<string, boolean>;
  findings: Finding[];
} {
  const findings: Finding[] = [];
  const W = document.documentElement.clientWidth;
  const H = document.documentElement.clientHeight;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
  const cache = new Map<string, number[]>();
  const rgba = (c: string): number[] => {
    const hit = cache.get(c);
    if (hit) return hit;
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = '#000';
    ctx.fillStyle = c;
    ctx.fillRect(0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    const v = [d[0] ?? 0, d[1] ?? 0, d[2] ?? 0, (d[3] ?? 0) / 255];
    cache.set(c, v);
    return v;
  };
  const over = (top: number[], under: number[]): number[] => {
    const a = top[3] ?? 1;
    return [0, 1, 2].map((i) => (top[i] ?? 0) * a + (under[i] ?? 0) * (1 - a)).concat(1);
  };
  const lum = (c: number[]) => {
    const f = (v: number) => {
      const s = v / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * f(c[0] ?? 0) + 0.7152 * f(c[1] ?? 0) + 0.0722 * f(c[2] ?? 0);
  };
  const name = (el: Element): string => {
    const id = el.getAttribute('data-testid');
    const cls = String(el.className?.toString?.() ?? '')
      .split(' ')
      .filter(Boolean)
      .slice(0, 2)
      .join('.');
    const own = `${el.tagName.toLowerCase()}${id ? `[${id}]` : ''}${cls ? `.${cls}` : ''}`;
    // An element with no id and no class takes the name of the nearest parent that has one.
    if (id || cls) return own;
    const named = el.parentElement?.closest('[data-testid], [class]');
    return named ? `${name(named)} ${own}` : own;
  };
  const backOf = (el: Element): { color: number[]; image: boolean } => {
    const layers: number[][] = [];
    let image = false;
    for (let at: Element | null = el; at; at = at.parentElement) {
      const cs = getComputedStyle(at);
      if (cs.backgroundImage !== 'none') image = true;
      const c = rgba(cs.backgroundColor);
      if ((c[3] ?? 0) > 0) layers.push(c);
      if ((c[3] ?? 0) >= 0.99) break;
    }
    let color = [255, 255, 255, 1];
    if (layers.length === 0 || (layers[layers.length - 1]?.[3] ?? 0) < 0.99)
      color = rgba(getComputedStyle(document.body).backgroundColor);
    for (const l of layers.reverse()) color = over(l, color);
    return { color, image };
  };
  const opacityOf = (el: Element) => {
    let o = 1;
    for (let at: Element | null = el; at; at = at.parentElement)
      o *= Number(getComputedStyle(at).opacity);
    return o;
  };

  const root = document.scrollingElement ?? document.documentElement;
  if (root.scrollWidth > root.clientWidth + 1)
    findings.push({
      kind: 'sideways',
      on: 'document',
      detail: `${root.scrollWidth} > ${root.clientWidth}`,
    });

  for (const el of document.querySelectorAll('body *')) {
    if (!(el instanceof HTMLElement || el instanceof SVGElement)) continue;
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    if (el.closest('.cm-editor, canvas, [aria-hidden="true"]')) continue;
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    // Text for VoiceOver only (a box of 1 px that clips its text) is not on the screen.
    if (r.width <= 1 || r.height <= 1) continue;
    if (
      reduceTransparency &&
      cs.backdropFilter !== 'none' &&
      cs.backdropFilter !== '' &&
      cs.backdropFilter !== undefined
    )
      findings.push({ kind: 'glass', on: name(el), detail: cs.backdropFilter });
    if (
      el instanceof HTMLElement &&
      (cs.overflowX === 'auto' || cs.overflowX === 'scroll') &&
      el.scrollWidth > el.clientWidth + 1 &&
      cs.whiteSpace !== 'pre' &&
      !el.closest('pre')
    )
      findings.push({
        kind: 'sideways',
        on: name(el),
        detail: `${el.scrollWidth} > ${el.clientWidth}`,
      });
    const own = [...el.childNodes]
      .filter((n) => n.nodeType === 3)
      .map((n) => n.textContent ?? '')
      .join('')
      .trim();
    if (!own) continue;
    const text = own.slice(0, 40);
    // Text out of the window: on the right or the left of it, or under it in a part that does not scroll.
    if (r.right > W + 1 || r.left < -1)
      findings.push({
        kind: 'outside',
        on: name(el),
        text,
        detail: `x ${Math.round(r.left)}..${Math.round(r.right)} of ${W}`,
      });
    if (r.top > H) continue;
    if (
      el instanceof HTMLElement &&
      cs.textOverflow !== 'ellipsis' &&
      cs.webkitLineClamp === 'none' &&
      (cs.overflowX === 'hidden' || cs.overflowX === 'clip') &&
      el.scrollWidth > el.clientWidth + 1
    )
      findings.push({
        kind: 'clipped',
        on: name(el),
        text,
        detail: `${el.scrollWidth} > ${el.clientWidth}`,
      });
    const back = backOf(el);
    const fg = rgba(cs.color);
    const shown = over([...fg.slice(0, 3), (fg[3] ?? 1) * opacityOf(el)], back.color);
    const a = lum(shown);
    const b = lum(back.color);
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    const size = Number.parseFloat(cs.fontSize);
    const bold = Number(cs.fontWeight) >= 600;
    const need = size >= 24 || (bold && size >= 18.66) ? 3 : 4.5;
    const disabled = el.closest('[disabled], [aria-disabled="true"]') !== null;
    if (ratio < need && !disabled)
      findings.push({
        kind: 'contrast',
        on: name(el),
        text,
        detail: `${ratio.toFixed(2)} < ${need} (${cs.color} on ${back.color.slice(0, 3).join(',')}${back.image ? ', over an image' : ''}, ${size}px)`,
      });
  }

  const motions =
    (window as unknown as { motions?: { name: string; ms: number; moves: boolean; on: string }[] })
      .motions ?? [];
  for (const m of motions.splice(0))
    if (!reduceMotion || m.moves || m.ms > 250)
      findings.push({
        kind: 'motion',
        on: m.on,
        detail: `${m.name} ${Math.round(m.ms)}ms${m.moves ? ' moves' : ''}`,
      });
  return {
    media: {
      pastel: document.documentElement.dataset.theme === 'pastel',
      lightScheme: matchMedia('(prefers-color-scheme: light)').matches,
      reduceMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
      reduceTransparency: matchMedia('(prefers-reduced-transparency: reduce)').matches,
    },
    findings,
  };
}

/** The audit of the desktop and of the page of Moss. */
export async function audit(page: Page): Promise<{
  frames: Record<string, ReturnType<typeof auditHere>>;
}> {
  const rm = LOOK?.reduceMotion ?? false;
  const rt = LOOK?.reduceTransparency ?? false;
  const frames: Record<string, ReturnType<typeof auditHere>> = {};
  // The build of the tests can wrap a function in __name(): the page has no such helper.
  const code = `var __name = (f) => f; (${auditHere.toString()})(${rm}, ${rt})`;
  frames.desktop = (await page.evaluate(code)) as ReturnType<typeof auditHere>;
  const moss = page
    .frames()
    .find((f) => /^http:\/\/moss\.localhost:\d+\//.test(f.url()) && !f.url().includes('/__rumi/'));
  if (moss) frames.moss = (await moss.evaluate(code)) as ReturnType<typeof auditHere>;
  return { frames };
}
