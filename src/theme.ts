/**
 * The theme of the system: "midnight" (dark) or "pastel" (light).
 *
 * Moss follows the appearance of the system: main.tsx reads
 * `prefers-color-scheme` at its start and again at each change. Before that,
 * the theme is midnight.
 *
 * Each IDE of Moss has its own color theme (moss/themes.ts). The system
 * theme colors only the parts that follow the system: the terminal and the
 * small editors without an IDE theme, and the code of a Markdown preview.
 */

import { create } from 'zustand';
import type { ThemeName } from './design/index.ts';

export const DEFAULT_THEME: ThemeName = 'midnight';

export function isTheme(value: unknown): value is ThemeName {
  return value === 'midnight' || value === 'pastel';
}

export function applyTheme(theme: ThemeName): void {
  document.documentElement.dataset.theme = theme;
}

interface ThemeStore {
  theme: ThemeName;
  setTheme(theme: ThemeName): void;
}

/** The theme of the desktop. */
export const useThemeStore = create<ThemeStore>((set) => ({
  theme: DEFAULT_THEME,
  setTheme: (theme) => {
    applyTheme(theme);
    set({ theme });
  },
}));

export const useThemeName = () => useThemeStore((s) => s.theme);
