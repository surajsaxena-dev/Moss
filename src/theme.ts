/**
 * The theme of the Rumi desktop: "midnight" (dark) or "pastel" (light).
 *
 * The desktop sends its theme to the app: in the "context" message when the
 * app starts, and in a "theme" message when you change it (main.tsx reads
 * them). Before the first message, and outside Rumi, the theme is midnight.
 *
 * Each IDE of Moss has its own color theme (moss/themes.ts). The desktop
 * theme colors only the parts that follow the desktop: the terminal and the
 * small editors without an IDE theme, and the code of a Markdown preview.
 */
import type { ThemeName } from '@rumi/design';
import { create } from 'zustand';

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
