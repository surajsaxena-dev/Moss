/**
 * The motion of Moss, as data (no DOM in this file, so a test can run it). Four libraries of
 * libraries.dev give it:
 *
 * - thinking orbs: the loader of every wait. The activity of Moss picks the pattern of the orb.
 * - border beam: a light on the border of the part that runs. It has the hue of the IDE.
 * - gooey: the pill that slides from one place to the next.
 * - liquid metal: the one big action of a screen.
 *
 * Each effect rests when something ends. "Reduce motion" gives a still frame, and "reduce
 * transparency" takes the soft glow away (see `fxChoice`).
 */
import type { OrbState } from 'thinking-orbs';
import { IDE_THEMES, type ThreadHue } from '../../moss/themes.ts';

/** What Moss does while it makes you wait. */
export type Activity =
  | 'reading'
  | 'thinking'
  | 'writing'
  | 'running'
  | 'proving'
  | 'signin'
  | 'relay'
  | 'duet'
  | 'opening';

export const ACTIVITIES: readonly Activity[] = [
  'reading',
  'thinking',
  'writing',
  'running',
  'proving',
  'signin',
  'relay',
  'duet',
  'opening',
];

/** The pattern of the orb for each activity (board 43). */
const ORB: Record<Activity, OrbState> = {
  reading: 'searching',
  thinking: 'working',
  writing: 'composing',
  running: 'solving',
  proving: 'solving',
  signin: 'connecting',
  relay: 'weaving',
  duet: 'weaving',
  opening: 'connecting',
};

export function orbState(activity: Activity): OrbState {
  return ORB[activity];
}

/** The name that a screen reader says for an orb that stands alone. */
const NAME: Record<Activity, string> = {
  reading: 'Reading',
  thinking: 'Thinking',
  writing: 'Writing',
  running: 'Running',
  proving: 'Running a proof',
  signin: 'Waiting for your sign-in',
  relay: 'Two assistants at work',
  duet: 'Two assistants at work',
  opening: 'Opening',
};

export function orbName(activity: Activity): string {
  return NAME[activity];
}

/** The two sizes that the orbs have tuned: inline with text, and the large one of a screen. */
export type OrbSize = 20 | 64;

/** The hue of a color "#rrggbb", in degrees from 0 to 360. */
export function hueDegrees(hex: string): number {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) throw new Error(`Not a hex color: ${hex}`);
  const [r, g, b] = [m[1], m[2], m[3]].map((x) => Number.parseInt(x as string, 16) / 255) as [
    number,
    number,
    number,
  ];
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  if (d === 0) return 0;
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return Math.round((h * 60 + 360) % 360);
}

/** The Threadwork hue of an IDE, in degrees. Dark and Pastel have the same hue. */
export function beamHue(hue: ThreadHue): number {
  return hueDegrees(IDE_THEMES[`${hue}-dark`].chrome.accent);
}

/** The color of the hue of an IDE in a finish: the accent of its Dark or Pastel theme. */
export function beamInk(hue: ThreadHue, dark: boolean): string {
  return IDE_THEMES[`${hue}-${dark ? 'dark' : 'pastel'}`].chrome.accent;
}

/**
 * The css that gives a beam the hue of its IDE. Border beam draws a palette of its own (a ring of
 * colors and a white light); this css paints its three layers again with the hue of the IDE, which
 * the part around the beam gives as `--fx-hue`: the light on the border, the glow inside it, and the
 * soft bloom outside (`bloom`: "reduce transparency" takes it away). On Dark the heart of the light
 * is lifted toward white, so it reads against the ink. The library puts the id of the beam where
 * `{id}` stands.
 */
export function beamCss(bloom: boolean, dark: boolean): string {
  const tone = (a: number) => `color-mix(in srgb, var(--fx-hue) ${a}%, transparent)`;
  const heart = dark ? 'color-mix(in srgb, var(--fx-hue) 40%, #ffffff)' : 'var(--fx-hue)';
  const sweep = (stops: string) =>
    `conic-gradient(from var(--beam-angle-{id}), transparent 0%, ${stops}, transparent 100%)`;
  const light = sweep(
    `transparent 54%, ${tone(12)} 57%, ${tone(45)} 61%, ${heart} 66%, ${tone(45)} 71%, ${tone(12)} 75%, transparent 78%`,
  );
  const glow = sweep(
    `transparent 58%, ${tone(20)} 62%, ${tone(55)} 67%, ${tone(55)} 72%, ${tone(20)} 77%, transparent 82%`,
  );
  const on = (part: string) =>
    `[data-beam="{id}"][data-active]${part},[data-beam="{id}"][data-fading]${part}`;
  return [
    `${on('::after')}{background:${light};opacity:calc(var(--beam-opacity-{id}) * var(--beam-strength, 1));}`,
    `${on('::before')}{background:${glow};opacity:calc(var(--beam-opacity-{id}) * 0.8 * var(--beam-strength, 1));}`,
    bloom
      ? `[data-beam="{id}"] [data-beam-bloom]{background:${glow};opacity:calc(var(--beam-opacity-{id}) * 0.9 * var(--beam-strength, 1));}`
      : `[data-beam="{id}"] [data-beam-bloom]{display:none !important;}`,
  ].join('\n');
}

/** A color of the page, as the browser says it after the cascade. */
export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

/**
 * A computed color: "rgb(1, 2, 3)", "rgba(1, 2, 3, .5)", "rgb(1 2 3 / 50%)" or
 * "color(srgb .1 .2 .3 / .5)". Anything else gives null.
 */
export function parseColor(css: string): Rgba | null {
  const m = /^(rgba?|color)\((?:srgb\s+)?([^)]*)\)$/i.exec(css.trim());
  if (!m) return null;
  const unit = (m[1] ?? '').toLowerCase() === 'color';
  const [rgb = '', alpha] = (m[2] ?? '').split('/');
  const parts = rgb.split(/[\s,]+/).filter(Boolean);
  // The old comma form puts the alpha last in "rgba(...)".
  const tail = alpha ?? (parts.length === 4 ? parts[3] : undefined);
  const n = parts.slice(0, 3).map(Number);
  if (n.length < 3 || n.some((v) => !Number.isFinite(v))) return null;
  const a =
    tail === undefined ? 1 : tail.endsWith('%') ? Number(tail.slice(0, -1)) / 100 : Number(tail);
  if (!Number.isFinite(a)) return null;
  const k = unit ? 255 : 1;
  return { r: (n[0] as number) * k, g: (n[1] as number) * k, b: (n[2] as number) * k, a };
}

/** The solid colors in a computed value such as a gradient: "linear-gradient(rgb(1, 2, 3), color(srgb 0.1 0.2 0.3))". */
export function colorsIn(css: string): Rgba[] {
  const found = css.match(/rgba?\([^)]*\)|color\(srgb [^)]*\)/gi) ?? [];
  return found.flatMap((c) => {
    const rgba = parseColor(c);
    return rgba && rgba.a >= 0.5 ? [rgba] : [];
  });
}

/** The color that a surface has: the middle of its colors, or null when it has none that is solid. */
export function surfaceColor(background: string, image: string): Rgba | null {
  const plain = parseColor(background);
  if (plain && plain.a >= 0.5) return plain;
  const colors = colorsIn(image);
  if (colors.length === 0) return null;
  const mean = (k: 'r' | 'g' | 'b') => colors.reduce((n, c) => n + c[k], 0) / colors.length;
  return { r: mean('r'), g: mean('g'), b: mean('b'), a: 1 };
}

/** True when ink should be light on this color (the color is dark): relative luminance below 0.4. */
export function isDarkColor(c: Rgba): boolean {
  const lin = (v: number) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b) < 0.4;
}

/** What the person asked of the system, and what this page can do. */
export interface FxEnv {
  reduceMotion: boolean;
  reduceTransparency: boolean;
  /** The page has constructable stylesheets (the beam and the metal need them under the CSP). */
  sheets: boolean;
}

export interface FxChoice {
  /** The orb moves, or it shows one still frame. */
  orb: 'live' | 'still';
  /** The beam rides the border, or a calm ring in the hue stays. */
  beam: 'live' | 'still';
  /** The soft glow outside the beam and the metal. */
  glow: boolean;
  /** The pill flows like a drop, or the selected part shows its own fill at once. */
  goo: boolean;
  /** The metal moves, shows one still frame, or the action stays a plain button. */
  metal: 'live' | 'still' | 'plain';
}

/** What each effect does for this person (board 43: they move only while something happens). */
export function fxChoice(env: FxEnv): FxChoice {
  return {
    orb: env.reduceMotion ? 'still' : 'live',
    beam: env.reduceMotion || !env.sheets ? 'still' : 'live',
    glow: !env.reduceTransparency,
    goo: !env.reduceMotion,
    metal: !env.sheets ? 'plain' : env.reduceMotion ? 'still' : 'live',
  };
}
