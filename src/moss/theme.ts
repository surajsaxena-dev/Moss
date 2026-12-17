/**
 * The editor themes of Rumi.
 *
 * - midnight and pastel: the colors of the design tokens, for the small
 *   editors of the other apps. They follow the theme of the desktop.
 * - The themes of Moss (themes.ts): Grove, Glade, Cove, Heath, Basalt,
 *   Pumice, Tarn and Lichen. Each IDE of Moss keeps its own theme: the theme
 *   of the desktop does not change it.
 */
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { tags as t } from '@lezer/highlight';
import { fonts, type ThemeName, themes } from '../design/index.ts';
import { themeDef } from './themes.ts';

/** A theme of an editor: a theme of the desktop (midnight, pastel), or the id of a theme of an IDE of Moss. */
export type EditorThemeName = ThemeName | string;

/** The colors of an editor. */
export interface EditorPalette {
  bg: string;
  gutter: string;
  gutterInk: string;
  ink: string;
  inkDim: string;
  line: string;
  selection: string;
  cursor: string;
  border: string;
  tooltip: string;
  panel: string;
  field: string;
  button: string;
  match: string;
  matchOn: string;
  selectionMatch: string;
  bracket: string;
  cellMark: string;
  shadow: string;
  error: string;
  warn: string;
  info: string;
  syntax: {
    keyword: string;
    control: string;
    string: string;
    regexp: string;
    number: string;
    literal: string;
    fn: string;
    definition: string;
    definitionBold: boolean;
    type: string;
    variable: string;
    builtin: string;
    self: string;
    property: string;
    comment: string;
    commentItalic: boolean;
    meta: string;
    tag: string;
    attribute: string;
    heading: string;
    link: string;
    inserted: string;
    deleted: string;
  };
}

function rumiPalette(name: ThemeName): EditorPalette {
  const th = themes[name];
  const dark = th.scheme === 'dark';
  const a = th.accents;
  return {
    bg: dark ? '#100E17' : '#FFFFFF',
    gutter: dark ? '#100E17' : '#FBF8FB',
    gutterInk: th.inkDim,
    ink: th.ink,
    inkDim: th.inkDim,
    line: dark ? 'rgba(155, 123, 255, 0.07)' : 'rgba(106, 85, 224, 0.05)',
    selection: dark ? 'rgba(155, 123, 255, 0.32)' : 'rgba(106, 85, 224, 0.2)',
    cursor: th.focus,
    border: th.glassBorder,
    tooltip: dark ? '#1C1928' : '#FFFFFF',
    panel: dark ? '#17141F' : '#F7F2F7',
    field: dark ? '#100E17' : '#FFFFFF',
    button: dark ? '#24212F' : '#EFE8F0',
    match: dark ? 'rgba(255, 200, 69, 0.26)' : 'rgba(154, 107, 0, 0.18)',
    matchOn: dark ? 'rgba(255, 200, 69, 0.5)' : 'rgba(154, 107, 0, 0.34)',
    selectionMatch: dark ? 'rgba(56, 189, 248, 0.16)' : 'rgba(42, 120, 196, 0.12)',
    bracket: dark ? 'rgba(46, 230, 168, 0.18)' : 'rgba(30, 138, 105, 0.16)',
    cellMark: dark ? 'rgba(155, 123, 255, 0.45)' : 'rgba(106, 85, 224, 0.4)',
    shadow: th.shadow,
    error: th.status.error,
    warn: th.status.warn,
    info: th.status.info,
    syntax: {
      keyword: a.iris,
      control: a.iris,
      string: a.aurora,
      regexp: a.aurora,
      number: a.ember,
      literal: a.ember,
      fn: a.sky,
      definition: th.ink,
      definitionBold: true,
      type: a.sun,
      variable: th.ink,
      builtin: a.sky,
      self: a.iris,
      property: dark ? '#D7C9FF' : '#4E3FB0',
      comment: th.inkDim,
      commentItalic: true,
      meta: a.rose,
      tag: a.rose,
      attribute: dark ? '#D7C9FF' : '#4E3FB0',
      heading: a.iris,
      link: a.sky,
      inserted: a.aurora,
      deleted: a.rose,
    },
  };
}

function isDesktopTheme(name: EditorThemeName): name is ThemeName {
  return name in themes;
}

/** The editor colors of a theme. An unknown IDE theme gives the first theme. */
export function paletteOf(name: EditorThemeName): EditorPalette {
  if (isDesktopTheme(name)) return rumiPalette(name);
  return themeDef(name).editor;
}

function isDark(name: EditorThemeName): boolean {
  if (isDesktopTheme(name)) return themes[name].scheme === 'dark';
  return themeDef(name).dark;
}

const made = new WeakMap<object, Extension>();

/** The theme and the syntax colors of an editor theme. One extension for each theme, so the styles mount once. */
export function editorTheme(name: EditorThemeName): Extension {
  // The key is the theme itself: a theme of an extension can change with an update, under its old name.
  const key = isDesktopTheme(name) ? themes[name] : themeDef(name);
  let ext = made.get(key);
  if (!ext) {
    ext = makeTheme(name);
    made.set(key, ext);
  }
  return ext;
}

/**
 * The finish of the editors of Moss (polish.ts): round selections, a soft
 * caret, quiet gutters, fold chevrons, indent guides, the card of the cell
 * under the cursor and thin scroll bars. The editors of the other apps keep
 * their look.
 */
function mossFinish(p: EditorPalette, dark: boolean): Record<string, Record<string, string>> {
  const faint = dark ? 'rgba(255, 255, 255, 0.075)' : 'rgba(0, 0, 0, 0.075)';
  const levels = Object.fromEntries(
    Array.from({ length: 12 }, (_, i) => [
      `.cm-ig-${i + 1}`,
      { backgroundSize: `calc(${i + 1} * var(--ig-step, 4ch)) 100%` },
    ]),
  );
  return {
    '.cm-scroller': {
      fontFamily: fonts.mono,
      lineHeight: '1.6',
      scrollbarWidth: 'thin',
      scrollbarColor: `${dark ? 'rgba(255, 255, 255, 0.22)' : 'rgba(0, 0, 0, 0.22)'} transparent`,
    },
    '.cm-content': { caretColor: p.cursor, padding: '10px 0 24px' },
    '.cm-line': { padding: '0 18px 0 8px' },
    '.cm-selectionBackground': { borderRadius: '4px' },
    '.cm-cursorLayer': { animationTimingFunction: 'ease-in-out' },
    '.cm-cursor, .cm-dropCursor': {
      borderLeftColor: p.cursor,
      borderLeftWidth: '2px',
      borderRadius: '1px',
    },
    '.cm-activeLine': {
      backgroundColor: p.line,
      boxShadow: `inset 2px 0 0 color-mix(in srgb, ${p.cursor} 55%, transparent)`,
    },
    '.cm-gutters': { backgroundColor: p.gutter, color: p.gutterInk, border: 'none' },
    '.cm-lineNumbers .cm-gutterElement': { padding: '0 6px 0 16px', minWidth: '36px' },
    '.cm-activeLineGutter': { backgroundColor: 'transparent', color: p.ink, fontWeight: '600' },
    '.cm-foldGutter .cm-gutterElement': { padding: '0 4px 0 0', cursor: 'pointer' },
    '.cm-fold-chevron': {
      display: 'inline-block',
      width: '6px',
      height: '6px',
      borderRight: `1.6px solid ${p.gutterInk}`,
      borderBottom: `1.6px solid ${p.gutterInk}`,
      transform: 'translateY(-1px) rotate(-45deg)',
      transition: 'transform 180ms ease, opacity 180ms ease',
    },
    '.cm-fold-chevron.is-open': { transform: 'translateY(-2px) rotate(45deg)', opacity: '0' },
    '.cm-gutters:hover .cm-fold-chevron.is-open': { opacity: '0.85' },
    '.cm-ig': {
      backgroundImage: `repeating-linear-gradient(to right, ${faint} 0 1px, transparent 1px var(--ig-step, 4ch))`,
      backgroundPosition: '8px 0',
      backgroundRepeat: 'no-repeat',
    },
    ...levels,
    '.cm-cell-on': {
      backgroundColor: dark ? 'rgba(255, 255, 255, 0.035)' : 'rgba(0, 0, 0, 0.03)',
    },
    '.cm-cell-first': { borderTopLeftRadius: '10px', borderTopRightRadius: '10px' },
    '.cm-cell-last': { borderBottomLeftRadius: '10px', borderBottomRightRadius: '10px' },
    // The run pills of the cell under the cursor (Atman): "Run cell ⌘↩" and a quiet "Next ⇧↩".
    '.cm-run-cell-group': {
      display: 'inline-flex',
      gap: '6px',
      marginLeft: '14px',
      verticalAlign: '1px',
    },
    '.cm-run-cell': {
      display: 'inline-flex',
      alignItems: 'center',
      gap: '5px',
      padding: '0 9px',
      border: `1px solid color-mix(in srgb, ${p.info} 45%, transparent)`,
      borderRadius: '999px',
      backgroundColor: `color-mix(in srgb, ${p.info} 14%, transparent)`,
      color: p.info,
      cursor: 'pointer',
      fontFamily: fonts.ui,
      fontSize: '10.5px',
      fontStyle: 'normal',
      fontWeight: '600',
      lineHeight: '18px',
      transition: 'background-color 160ms ease, transform 200ms cubic-bezier(0.34, 1.56, 0.64, 1)',
    },
    '.cm-run-cell:hover': { backgroundColor: `color-mix(in srgb, ${p.info} 24%, transparent)` },
    '.cm-run-cell:active': { transform: 'scale(0.96)' },
    '.cm-run-cell.is-go': {
      borderColor: 'transparent',
      backgroundColor: p.info,
      color: '#ffffff',
      boxShadow: `0 2px 6px -1px color-mix(in srgb, ${p.info} 55%, transparent)`,
    },
    '.cm-run-cell.is-go:hover': { backgroundColor: `color-mix(in srgb, ${p.info} 88%, #ffffff)` },
    '.cm-run-cell kbd': {
      fontFamily: fonts.mono,
      fontSize: '9.5px',
      fontWeight: '500',
      opacity: '0.78',
    },
    '.cm-searchMatch, .cm-selectionMatch, .cm-matchingBracket, .cm-nonmatchingBracket': {
      borderRadius: '3px',
    },
    '.cm-tooltip-autocomplete > ul': { padding: '4px' },
    '.cm-tooltip-autocomplete > ul > li': { borderRadius: '6px', padding: '2px 8px' },
    '.cm-panels.cm-panels-top': { borderBottom: `1px solid ${p.border}` },
  };
}

function makeTheme(name: EditorThemeName): Extension {
  const dark = isDark(name);
  const p = paletteOf(name);
  const s = p.syntax;
  const view = EditorView.theme(
    {
      '&': { color: p.ink, backgroundColor: p.bg, height: '100%', fontSize: '12px' },
      '&.cm-focused': { outline: 'none' },
      '.cm-scroller': { fontFamily: fonts.mono, lineHeight: '1.55' },
      '.cm-content': { caretColor: p.cursor, padding: '8px 0' },
      '.cm-cursor, .cm-dropCursor': { borderLeftColor: p.cursor, borderLeftWidth: '2px' },
      '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
        backgroundColor: p.selection,
      },
      '.cm-activeLine': { backgroundColor: p.line },
      // The first line of a cell ("# %%") of a script.
      '.cm-cellMark': { borderTop: `1px solid ${p.cellMark}`, fontWeight: '600' },
      '.cm-activeLineGutter': { backgroundColor: p.line, color: p.ink },
      '.cm-gutters': {
        backgroundColor: p.gutter,
        color: p.gutterInk,
        border: 'none',
        borderRight: `1px solid ${p.border}`,
      },
      '.cm-lineNumbers .cm-gutterElement': { padding: '0 10px 0 14px' },
      '.cm-foldPlaceholder': { backgroundColor: 'transparent', border: 'none', color: p.inkDim },
      '.cm-matchingBracket, .cm-nonmatchingBracket': {
        backgroundColor: p.bracket,
        outline: 'none',
      },
      '.cm-searchMatch': { backgroundColor: p.match },
      '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: p.matchOn },
      '.cm-selectionMatch': { backgroundColor: p.selectionMatch },
      '.cm-tooltip': {
        backgroundColor: p.tooltip,
        color: p.ink,
        border: `1px solid ${p.border}`,
        borderRadius: '10px',
        boxShadow: p.shadow,
      },
      '.cm-tooltip-autocomplete > ul > li[aria-selected]': {
        backgroundColor: p.selection,
        color: p.ink,
      },
      '.cm-panels': { backgroundColor: p.panel, color: p.ink },
      '.cm-panels.cm-panels-bottom': { borderTop: `1px solid ${p.border}` },
      // The keys of Vim: the block cursor, and the line of ":" and "/". Its package has fixed colors.
      '.cm-scroller .cm-fat-cursor': { background: p.cursor, color: `${p.bg} !important` },
      '&:not(.cm-focused) .cm-scroller .cm-fat-cursor': { outline: `1px solid ${p.cursor}` },
      '.cm-vim-panel': { fontFamily: fonts.mono, fontSize: '12px', padding: '3px 10px' },
      '.cm-vim-panel span': { fontFamily: 'inherit !important' },
      '.cm-vim-panel input': { color: p.ink, font: 'inherit' },
      // Its note on the kind of the patterns: Moss has the one of Vim.
      '.cm-vim-panel div > span + span': { display: 'none' },
      '.cm-vim-message': { color: `${p.error} !important` },
      '.cm-textfield': {
        backgroundColor: p.field,
        border: `1px solid ${p.border}`,
        borderRadius: '6px',
        color: p.ink,
      },
      '.cm-button': {
        backgroundImage: 'none',
        backgroundColor: p.button,
        border: `1px solid ${p.border}`,
        borderRadius: '6px',
        color: p.ink,
      },
      '.cm-diagnostic-error': { borderLeftColor: p.error },
      '.cm-diagnostic-warning': { borderLeftColor: p.warn },
      '.cm-diagnostic-info': { borderLeftColor: p.info },
      '.cm-lintRange-error': {
        backgroundImage: 'none',
        textDecoration: `underline wavy ${p.error}`,
      },
      '.cm-lintRange-warning': {
        backgroundImage: 'none',
        textDecoration: `underline wavy ${p.warn}`,
      },
      '.cm-lintRange-info, .cm-lintRange-hint': {
        backgroundImage: 'none',
        textDecoration: `underline dotted ${p.info}`,
      },
      // The help of a language server, in a tooltip.
      '.rumi-lsp-doc': {
        maxWidth: '520px',
        maxHeight: '320px',
        overflow: 'auto',
        padding: '8px 10px',
        fontFamily: fonts.ui,
        fontSize: '12px',
      },
      '.rumi-lsp-doc pre': {
        margin: '0 0 6px',
        fontFamily: fonts.mono,
        fontSize: '12px',
        whiteSpace: 'pre-wrap',
      },
      '.rumi-lsp-doc p': { margin: '0 0 6px', whiteSpace: 'pre-wrap' },
      // The signature of a call: the parameter at the caret is bold.
      '.rumi-sig': {
        maxWidth: '560px',
        padding: '6px 10px 4px',
        fontFamily: fonts.ui,
        fontSize: '12px',
      },
      '.rumi-sig-label': {
        fontFamily: fonts.mono,
        fontSize: '12.5px',
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
      },
      '.rumi-sig-label b': {
        color: p.syntax.fn,
        fontWeight: '700',
        textDecoration: 'underline',
        textUnderlineOffset: '3px',
      },
      '.rumi-sig-count': {
        marginLeft: '10px',
        color: p.inkDim,
        fontFamily: fonts.ui,
        fontSize: '11px',
      },
      '.rumi-sig .rumi-lsp-doc': { maxHeight: '140px', padding: '4px 0 2px' },
      // Blame: the last commit of each line.
      '.rumi-blame': {
        display: 'inline-block',
        width: '150px',
        overflow: 'hidden',
        padding: '0 8px',
        color: p.inkDim,
        fontFamily: fonts.ui,
        fontSize: '11px',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      ...(isDesktopTheme(name) ? {} : mossFinish(p, dark)),
    },
    { dark },
  );
  const code = HighlightStyle.define(
    [
      {
        tag: [t.keyword, t.moduleKeyword, t.operatorKeyword, t.definitionKeyword, t.modifier],
        color: s.keyword,
      },
      { tag: [t.controlKeyword], color: s.control },
      { tag: [t.string, t.special(t.string), t.character], color: s.string },
      { tag: [t.regexp], color: s.regexp },
      { tag: [t.number], color: s.number },
      { tag: [t.bool, t.null, t.atom], color: s.literal },
      { tag: [t.function(t.variableName), t.function(t.propertyName)], color: s.fn },
      {
        tag: [t.definition(t.function(t.variableName)), t.definition(t.className)],
        color: s.definition,
        ...(s.definitionBold ? { fontWeight: '600' } : {}),
      },
      { tag: [t.definition(t.variableName)], color: s.variable },
      { tag: [t.typeName, t.className, t.namespace], color: s.type },
      {
        tag: [t.standard(t.variableName), t.standard(t.function(t.variableName))],
        color: s.builtin,
      },
      { tag: [t.self], color: s.self },
      { tag: [t.variableName], color: s.variable },
      { tag: [t.propertyName], color: s.property },
      { tag: [t.attributeName], color: s.attribute },
      {
        tag: [t.comment, t.lineComment, t.blockComment, t.docComment],
        color: s.comment,
        ...(s.commentItalic ? { fontStyle: 'italic' } : {}),
      },
      { tag: [t.meta, t.annotation, t.processingInstruction], color: s.meta },
      { tag: [t.tagName], color: s.tag },
      { tag: [t.heading], color: s.heading, fontWeight: '700' },
      { tag: [t.emphasis], fontStyle: 'italic' },
      { tag: [t.strong], fontWeight: '700' },
      { tag: [t.link, t.url], color: s.link, textDecoration: 'underline' },
      { tag: [t.invalid], color: p.error },
      { tag: [t.inserted], color: s.inserted },
      { tag: [t.deleted], color: s.deleted },
    ],
    { themeType: dark ? 'dark' : 'light' },
  );
  return [view, syntaxHighlighting(code)];
}
