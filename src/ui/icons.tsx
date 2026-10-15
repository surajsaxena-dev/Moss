/**
 * Rumi icons for React. The data comes from @rumi/design, so the Dock, the
 * windows and the exported files use the same drawings.
 */
import {
  APP_ICONS,
  type AppIconName,
  DARK_BACKGROUND,
  GLYPH_STROKE,
  GLYPHS_UI,
  type GlyphName,
  type IconShape,
  type IconVariant,
  iconMaskPath,
} from '@rumi/design';
import { useId } from 'react';

export type { GlyphName };

const MASK = iconMaskPath();

function Shape({ shape, fill }: { shape: IconShape; fill: string }) {
  const paint = shape.stroke
    ? {
        fill: 'none',
        stroke: fill,
        strokeWidth: shape.stroke,
        strokeLinecap: 'round' as const,
        strokeLinejoin: 'round' as const,
      }
    : shape.round
      ? { fill, stroke: fill, strokeWidth: shape.round, strokeLinejoin: 'round' as const }
      : { fill };
  const common = {
    ...paint,
    ...(shape.opacity < 1 ? { opacity: shape.opacity } : {}),
    ...(shape.rotate ? { transform: `rotate(${shape.rotate} 512 512)` } : {}),
  };
  const v = shape.v ?? [];
  switch (shape.kind) {
    case 'path':
      return <path d={shape.d} {...common} />;
    case 'circle':
      return <circle cx={v[0]} cy={v[1]} r={v[2]} {...common} />;
    case 'ellipse':
      return <ellipse cx={v[0]} cy={v[1]} rx={v[2]} ry={v[3]} {...common} />;
    case 'rect':
      return <rect x={v[0]} y={v[1]} width={v[2]} height={v[3]} rx={v[4] ?? 0} {...common} />;
  }
}

/** An app icon: a gradient, simple overlapping shapes, a continuous-corner mask. */
export function AppIcon({
  name,
  variant = 'default',
  size = 48,
  label,
  rim = false,
}: {
  name: AppIconName;
  variant?: IconVariant;
  size?: number;
  /** Give a label when the icon carries meaning alone. Without it, the icon is decorative. */
  label?: string;
  /** A thin edge of light along the mask, as on a glass icon in the Dock. */
  rim?: boolean;
}) {
  const id = useId().replace(/:/g, '');
  const def = APP_ICONS[name];
  const bg = variant === 'dark' ? DARK_BACKGROUND : def.colors;
  const ink = variant === 'dark' ? `url(#${id}-ink)` : '#FFFFFF';
  const accent = variant === 'dark' ? '#FFFFFF' : def.accent;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 1024 1024"
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className="block shrink-0"
      data-icon={name}
    >
      <defs>
        <linearGradient id={`${id}-bg`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor={bg[0]} />
          <stop offset="1" stopColor={bg[1]} />
        </linearGradient>
        <linearGradient id={`${id}-ink`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor={def.colors[0]} />
          <stop offset="1" stopColor={def.colors[1]} />
        </linearGradient>
        <linearGradient id={`${id}-shine`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#FFFFFF" stopOpacity={variant === 'dark' ? 0.1 : 0.22} />
          <stop offset="0.5" stopColor="#FFFFFF" stopOpacity={0} />
        </linearGradient>
        <clipPath id={`${id}-mask`}>
          <path d={MASK} />
        </clipPath>
        {rim ? (
          <linearGradient id={`${id}-rim`} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#FFFFFF" stopOpacity={0.75} />
            <stop offset="0.45" stopColor="#FFFFFF" stopOpacity={0.06} />
            <stop offset="0.75" stopColor="#FFFFFF" stopOpacity={0.04} />
            <stop offset="1" stopColor="#FFFFFF" stopOpacity={0.4} />
          </linearGradient>
        ) : null}
      </defs>
      <g clipPath={`url(#${id}-mask)`}>
        <rect width="1024" height="1024" fill={`url(#${id}-bg)`} />
        {def.shapes.map((s, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the shapes of an icon never change order
          <Shape key={i} shape={s} fill={s.paint === 'ink' ? ink : accent} />
        ))}
        <rect width="1024" height="1024" fill={`url(#${id}-shine)`} />
        {rim ? <path d={MASK} fill="none" stroke={`url(#${id}-rim)`} strokeWidth={30} /> : null}
      </g>
    </svg>
  );
}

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
