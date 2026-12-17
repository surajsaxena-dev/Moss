/**
 * The interface icons of Moss (glyphs). The data comes from src/design, so
 * every part of Moss draws the same icons.
 */
import {
  BAR_GLYPHS,
  type BarGlyphName,
  GLYPH_STROKE,
  GLYPHS_UI,
  type GlyphName,
} from '../design/index.ts';

export type { BarGlyphName, GlyphName };

/** An interface icon (glyph). It takes the text color of its parent. */
export function Glyph({
  name,
  size = 16,
  label,
}: {
  name: GlyphName;
  size?: number;
  label?: string;
}) {
  const g = GLYPHS_UI[name];
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth={GLYPH_STROKE}
      strokeLinecap="round"
      strokeLinejoin="round"
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className="block shrink-0"
    >
      {g.lines.map((d) => (
        <path key={d} d={d} />
      ))}
      {(g.fills ?? []).map((d) => (
        <path key={d} d={d} fill="currentColor" stroke="none" />
      ))}
    </svg>
  );
}

/** An icon of the bottom bar (24 x 24). It takes the text color of its parent. */
export function BarGlyph({ name, size = 18 }: { name: BarGlyphName; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={GLYPH_STROKE}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className="block shrink-0"
    >
      {BAR_GLYPHS[name].map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}
