/**
 * The design tokens of Moss: the two UI themes (midnight is dark, pastel is
 * light), the fonts, the radii and the motion. Colors are plain hex strings,
 * so a test can check their contrast without a browser.
 *
 * The CSS variables come from these tokens (css.ts). The color themes of the
 * IDEs of Moss are in moss/themes.ts.
 */

export type ThemeName = 'midnight' | 'pastel';
export type AccentName = 'ember' | 'iris' | 'aurora' | 'sky' | 'rose' | 'sun';

export interface Theme {
  name: ThemeName;
  scheme: 'dark' | 'light';
  bg: string;
  bgElevated: string;
  glass: string;
  glassStrong: string;
  glassBorder: string;
  /** A thick material for content areas. Text on it stays legible (HIG: materials). */
  materialThick: string;
  /** A thin material for small floating labels over the world. */
  materialThin: string;
  ink: string;
  inkMuted: string;
  inkDim: string;
  halo: string;
  haloInk: string;
  haloInkMuted: string;
  focus: string;
  shadow: string;
  accents: Record<AccentName, string>;
  status: { ok: string; warn: string; error: string; info: string };
}

export const themes: Record<ThemeName, Theme> = {
  midnight: {
    name: 'midnight',
    scheme: 'dark',
    bg: '#0B0A10',
    bgElevated: '#15131D',
    glass: 'rgba(22, 19, 32, 0.62)',
    glassStrong: 'rgba(28, 24, 40, 0.86)',
    glassBorder: 'rgba(255, 255, 255, 0.09)',
    materialThick: 'rgba(20, 17, 29, 0.9)',
    materialThin: 'rgba(30, 26, 44, 0.55)',
    ink: '#F4F2FA',
    inkMuted: '#A7A3B8',
    inkDim: '#86819A',
    halo: '#000000',
    haloInk: '#F4F2FA',
    haloInkMuted: '#A7A3B8',
    focus: '#9B7BFF',
    shadow: '0 24px 64px rgba(0, 0, 0, 0.45)',
    accents: {
      ember: '#FF6B35',
      iris: '#9B7BFF',
      aurora: '#2EE6A8',
      sky: '#38BDF8',
      rose: '#FB5C8C',
      sun: '#FFC845',
    },
    status: { ok: '#2EE6A8', warn: '#FFC845', error: '#FB5C8C', info: '#38BDF8' },
  },
  pastel: {
    name: 'pastel',
    scheme: 'light',
    bg: '#F6EEF5',
    bgElevated: '#FFFFFF',
    glass: 'rgba(255, 255, 255, 0.58)',
    glassStrong: 'rgba(255, 255, 255, 0.84)',
    glassBorder: 'rgba(72, 52, 112, 0.12)',
    materialThick: 'rgba(253, 250, 253, 0.92)',
    materialThin: 'rgba(255, 255, 255, 0.55)',
    ink: '#1D1A2B',
    inkMuted: '#57516B',
    inkDim: '#6B6480',
    halo: '#000000',
    haloInk: '#F4F2FA',
    haloInkMuted: '#A7A3B8',
    focus: '#6A55E0',
    shadow: '0 24px 64px rgba(64, 40, 96, 0.18)',
    accents: {
      ember: '#C9512A',
      iris: '#6A55E0',
      aurora: '#1E8A69',
      sky: '#2A78C4',
      rose: '#C93A6C',
      sun: '#9A6B00',
    },
    status: { ok: '#1E8A69', warn: '#9A6B00', error: '#C93A6C', info: '#2A78C4' },
  },
};

export const fonts = {
  ui: "'Geist', ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif",
  mono: "'Geist Mono', ui-monospace, 'SF Mono', Menlo, monospace",
  display: "'Doto', 'Geist Mono', ui-monospace, monospace",
} as const;

/** Font files in src/design/fonts. Each file is under the SIL Open Font License 1.1. */
export const fontFiles = [
  { family: 'Geist', file: 'geist-variable.woff2', weight: '100 900', style: 'normal' },
  { family: 'Geist Mono', file: 'geist-mono-variable.woff2', weight: '100 900', style: 'normal' },
  { family: 'Doto', file: 'doto-variable.woff2', weight: '100 900', style: 'normal' },
] as const;

/** Corner radius in px. */
export const radius = { xs: 6, sm: 10, md: 14, lg: 22, xl: 32, pill: 999 } as const;

export const motion = {
  duration: { instant: 80, fast: 140, base: 220, slow: 360, scene: 640 },
  easing: {
    standard: 'cubic-bezier(0.2, 0.8, 0.2, 1)',
    enter: 'cubic-bezier(0.16, 1, 0.3, 1)',
    exit: 'cubic-bezier(0.7, 0, 0.84, 0)',
  },
} as const;
