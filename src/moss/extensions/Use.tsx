/** What you can use of an installed extension, with one press: its colors, its file icons, its snippets. */
import { IDES, type IdeId, ideDef, isIde } from '../ides.ts';
import { setTheme, themeChoiceOf, useMoss } from '../moss.ts';
import { ThemeSwatch } from '../settings/parts.tsx';
import { chooseIcons, iconsId, useFileIcons } from './fileicons.ts';
import { StoreGlyph } from './glyphs.tsx';
import { chooseTheme, loadExtensions, themeId } from './installed.ts';
import type { Installed } from './model.ts';

/** The IDE that a color theme goes to: the one in front, or the one that you used last. */
function useIde(): IdeId {
  return useMoss((s) => (isIde(s.room) ? s.room : (s.last ?? (IDES[0]?.id as IdeId))));
}

export function UseParts({
  ext,
  most = Number.POSITIVE_INFINITY,
}: {
  ext: Installed;
  most?: number;
}) {
  const ide = useIde();
  const now = useMoss((s) => themeChoiceOf(ide, s));
  const icons = useFileIcons((s) => s.choice);
  const { themes, iconThemes, snippets } = ext.parts;
  if (!ext.enabled || (!themes.length && !iconThemes.length && !snippets.length)) return null;
  return (
    <div className="mx-use">
      {themes.slice(0, most).map((t) => {
        const id = themeId(ext.id, t.path);
        const on = now === id;
        return (
          <button
            key={id}
            type="button"
            className={`mx-chip ${on ? 'is-on' : ''}`}
            aria-pressed={on}
            title={
              on
                ? `${ideDef(ide).name} uses these colors. Press to take its own back.`
                : `Use in ${ideDef(ide).name}`
            }
            onClick={() => (on ? setTheme(ide, 'auto') : chooseTheme(ide, id))}
            data-testid={`ext-theme-${t.label}`}
          >
            <ThemeSwatch ide={ide} id={id} w={22} h={14} />
            {t.label}
            {on ? <StoreGlyph name="check" size={10} /> : null}
          </button>
        );
      })}
      {themes.length > most ? (
        <span className="mx-chip is-text">{themes.length - most} more</span>
      ) : null}
      {iconThemes.map((t) => {
        const id = iconsId(ext.id, t.id);
        const on = icons === id;
        return (
          <button
            key={id}
            type="button"
            className={`mx-chip ${on ? 'is-on' : ''}`}
            aria-pressed={on}
            title={
              on ? 'Press to take the file icons of Moss back.' : 'Use these file icons in Moss'
            }
            onClick={() => {
              chooseIcons(on ? null : id);
              void loadExtensions();
            }}
            data-testid={`ext-icons-${t.id}`}
          >
            <StoreGlyph name="icons" size={12} />
            {t.label}
            {on ? <StoreGlyph name="check" size={10} /> : null}
          </button>
        );
      })}
      {snippets.length ? (
        <span className="mx-chip is-text" title="They show in the completions of the editor">
          <StoreGlyph name="snippets" size={12} />
          Snippets are on
        </span>
      ) : null}
    </div>
  );
}
