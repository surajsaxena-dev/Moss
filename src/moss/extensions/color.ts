/** Small sums with colors, for the themes of extensions. A color is [red, green, blue], 0 to 255. */
export type Rgb = readonly [number, number, number];

/** "#RGB", "#RRGGBB" or "#RRGGBBAA" as a color and its alpha, or null. */
export function parseHex(value: unknown): { rgb: Rgb; alpha: number } | null {
  if (typeof value !== 'string') return null;
  let h = value.trim().replace(/^#/, '');
  if (!/^([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(h)) return null;
  if (h.length <= 4) h = [...h].map((c) => c + c).join('');
  const n = (at: number) => Number.parseInt(h.slice(at, at + 2), 16);
  return { rgb: [n(0), n(2), n(4)], alpha: h.length === 8 ? n(6) / 255 : 1 };
}

export const hexOf = (c: Rgb): string =>
  `#${c
    .map((v) =>
      Math.round(Math.min(255, Math.max(0, v)))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')
    .toUpperCase()}`;

/** `part` of `over` on `base` (0 is the base, 1 is the other color). */
export const mix = (base: Rgb, over: Rgb, part: number): Rgb => [
  base[0] + (over[0] - base[0]) * part,
  base[1] + (over[1] - base[1]) * part,
  base[2] + (over[2] - base[2]) * part,
];

export function luminance(c: Rgb): number {
  const [r, g, b] = c.map((v) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: Rgb, b: Rgb): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** How strong the color is: 0 is gray. */
export const strength = (c: Rgb): number => (Math.max(...c) - Math.min(...c)) / 255;

export const BLACK: Rgb = [0, 0, 0];
export const WHITE: Rgb = [255, 255, 255];

/** The color, moved to black or to white until it reads on every one of `grounds`. */
export function readable(color: Rgb, grounds: readonly Rgb[], ratio: number): Rgb {
  const least = (c: Rgb) => Math.min(...grounds.map((g) => contrast(c, g)));
  if (least(color) >= ratio) return color;
  const to = least(WHITE) >= least(BLACK) ? WHITE : BLACK;
  for (let part = 0.08; part < 1; part += 0.08) {
    const next = mix(color, to, part);
    if (least(next) >= ratio) return next;
  }
  return to;
}
