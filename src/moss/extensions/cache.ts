/**
 * The color themes of extensions that an IDE uses, kept in the page: Moss has its colors at the first
 * frame, before Enigma reads the files of the extension. The store of Moss (moss.ts) loads this first.
 */
import { type IdeThemeDef, setAddedThemes } from '../themes.ts';

const KEY = 'rumi.moss.ext.themes';

export function keepThemes(themes: readonly IdeThemeDef[]): void {
  try {
    if (themes.length) localStorage.setItem(KEY, JSON.stringify(themes));
    else localStorage.removeItem(KEY);
  } catch {
    // With no storage, the colors come a moment later.
  }
}

try {
  const kept = JSON.parse(localStorage.getItem(KEY) ?? '[]') as IdeThemeDef[];
  setAddedThemes(
    kept.filter((t) => t?.id?.startsWith('ext:') && t.editor && t.chrome && t.terminal),
  );
} catch {
  // No storage, or a text that is not ours: the themes come from Enigma.
}
