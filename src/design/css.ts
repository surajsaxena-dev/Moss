/**
 * Turn the tokens into CSS custom properties: the theme colors, the fonts,
 * the radii and the motion. The styles of Moss read them as var(--r-...).
 */

import { withAlpha } from './color.ts';
import { fontFiles, fonts, motion, radius, type Theme, type ThemeName, themes } from './tokens.ts';

type Vars = Record<string, string>;

export function themeVars(theme: Theme): Vars {
  const vars: Vars = {
    '--r-bg': theme.bg,
    '--r-bg-elevated': theme.bgElevated,
    '--r-glass': theme.glass,
    '--r-glass-strong': theme.glassStrong,
    '--r-glass-border': theme.glassBorder,
    '--r-material-thick': theme.materialThick,
    '--r-material-thin': theme.materialThin,
    '--r-ink': theme.ink,
    '--r-ink-muted': theme.inkMuted,
    '--r-ink-dim': theme.inkDim,
    '--r-halo': theme.halo,
    '--r-halo-ink': theme.haloInk,
    '--r-halo-ink-muted': theme.haloInkMuted,
    '--r-focus': theme.focus,
    '--r-shadow': theme.shadow,
    '--r-ok': theme.status.ok,
    '--r-warn': theme.status.warn,
    '--r-error': theme.status.error,
    '--r-info': theme.status.info,
  };
  for (const [name, value] of Object.entries(theme.accents)) {
    vars[`--r-${name}`] = value;
    vars[`--r-${name}-soft`] = withAlpha(value, theme.scheme === 'dark' ? 0.18 : 0.14);
  }
  return vars;
}

export function sharedVars(): Vars {
  return {
    '--r-font-ui': fonts.ui,
    '--r-font-mono': fonts.mono,
    '--r-font-display': fonts.display,
    '--r-radius-xs': `${radius.xs}px`,
    '--r-radius-sm': `${radius.sm}px`,
    '--r-radius-md': `${radius.md}px`,
    '--r-radius-lg': `${radius.lg}px`,
    '--r-radius-xl': `${radius.xl}px`,
    '--r-radius-pill': `${radius.pill}px`,
    '--r-ease': motion.easing.standard,
    '--r-ease-enter': motion.easing.enter,
    '--r-ease-exit': motion.easing.exit,
    '--r-fast': `${motion.duration.fast}ms`,
    '--r-base': `${motion.duration.base}ms`,
    '--r-slow': `${motion.duration.slow}ms`,
  };
}

function block(selector: string, vars: Vars, extra = ''): string {
  const body = Object.entries(vars)
    .map(([k, v]) => `  ${k}: ${v};`)
    .join('\n');
  return `${selector} {\n${extra}${body}\n}`;
}

/**
 * CSS for the two UI themes.
 * With no `data-theme` attribute, the system color scheme decides.
 */
export function themeCss(): string {
  const dark: ThemeName = 'midnight';
  const light: ThemeName = 'pastel';
  return [
    block(':root', sharedVars()),
    block(`:root, :root[data-theme="${dark}"]`, themeVars(themes[dark]), '  color-scheme: dark;\n'),
    block(`:root[data-theme="${light}"]`, themeVars(themes[light]), '  color-scheme: light;\n'),
    `@media (prefers-color-scheme: light) {\n${block(
      ':root:not([data-theme])',
      themeVars(themes[light]),
      '  color-scheme: light;\n',
    )}\n}`,
  ].join('\n\n');
}

/**
 * `@font-face` rules. `src` gives the URL for each file.
 * The app gives a normal URL. An export gives a `data:` URL.
 */
export function fontFaceCss(src: (file: string) => string): string {
  return fontFiles
    .map(
      (f) =>
        `@font-face {\n  font-family: '${f.family}';\n  src: url('${src(f.file)}') format('woff2');\n  font-weight: ${f.weight};\n  font-style: ${f.style};\n  font-display: swap;\n}`,
    )
    .join('\n\n');
}
