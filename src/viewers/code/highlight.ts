/**
 * Syntax colors with Shiki. The JavaScript regex engine needs no WebAssembly,
 * so the page keeps its strict Content Security Policy. Each language loads
 * the first time a file needs it. The two themes are Rumi's own colors.
 */
import type { HighlighterCore, ThemedToken, ThemeRegistration } from 'shiki/core';

const CLAY: ThemeRegistration = {
  name: 'rumi-clay',
  type: 'light',
  colors: { 'editor.background': '#FFFFFF', 'editor.foreground': '#1E2235' },
  tokenColors: [
    {
      scope: ['comment', 'punctuation.definition.comment'],
      settings: { foreground: '#6B7189', fontStyle: 'italic' },
    },
    {
      scope: ['keyword', 'storage', 'keyword.control', 'storage.type', 'storage.modifier'],
      settings: { foreground: '#2633D6' },
    },
    {
      scope: ['string', 'string.quoted', 'string.template', 'markup.inline.raw'],
      settings: { foreground: '#0F7B4F' },
    },
    {
      scope: ['constant.numeric', 'constant.language', 'constant.character', 'support.constant'],
      settings: { foreground: '#A64A08' },
    },
    {
      scope: ['entity.name.function', 'support.function', 'meta.function-call.generic'],
      settings: { foreground: '#6D28D9' },
    },
    {
      scope: [
        'entity.name.type',
        'entity.name.class',
        'support.type',
        'support.class',
        'entity.other.inherited-class',
      ],
      settings: { foreground: '#0B6A87' },
    },
    { scope: ['entity.name.tag', 'meta.tag.sgml'], settings: { foreground: '#2633D6' } },
    { scope: ['entity.other.attribute-name'], settings: { foreground: '#8A4B0F' } },
    { scope: ['variable.parameter'], settings: { foreground: '#3D4360' } },
    { scope: ['punctuation', 'meta.brace'], settings: { foreground: '#4B5068' } },
    {
      scope: ['markup.heading', 'entity.name.section'],
      settings: { foreground: '#2633D6', fontStyle: 'bold' },
    },
    { scope: ['markup.bold'], settings: { fontStyle: 'bold' } },
    { scope: ['markup.italic'], settings: { fontStyle: 'italic' } },
    { scope: ['markup.inserted'], settings: { foreground: '#0F7B4F' } },
    { scope: ['markup.deleted', 'invalid'], settings: { foreground: '#B42318' } },
    { scope: ['markup.underline.link'], settings: { foreground: '#2633D6' } },
  ],
};

const GRAPHITE: ThemeRegistration = {
  name: 'rumi-graphite',
  type: 'dark',
  colors: { 'editor.background': '#15161C', 'editor.foreground': '#E6E8F2' },
  tokenColors: [
    {
      scope: ['comment', 'punctuation.definition.comment'],
      settings: { foreground: '#8A90A8', fontStyle: 'italic' },
    },
    {
      scope: ['keyword', 'storage', 'keyword.control', 'storage.type', 'storage.modifier'],
      settings: { foreground: '#9AA3FF' },
    },
    {
      scope: ['string', 'string.quoted', 'string.template', 'markup.inline.raw'],
      settings: { foreground: '#5FD3A1' },
    },
    {
      scope: ['constant.numeric', 'constant.language', 'constant.character', 'support.constant'],
      settings: { foreground: '#F5A65B' },
    },
    {
      scope: ['entity.name.function', 'support.function', 'meta.function-call.generic'],
      settings: { foreground: '#C9A8FF' },
    },
    {
      scope: [
        'entity.name.type',
        'entity.name.class',
        'support.type',
        'support.class',
        'entity.other.inherited-class',
      ],
      settings: { foreground: '#5CC8E6' },
    },
    { scope: ['entity.name.tag', 'meta.tag.sgml'], settings: { foreground: '#9AA3FF' } },
    { scope: ['entity.other.attribute-name'], settings: { foreground: '#E8B36A' } },
    { scope: ['variable.parameter'], settings: { foreground: '#D3D6E6' } },
    { scope: ['punctuation', 'meta.brace'], settings: { foreground: '#A8ADC2' } },
    {
      scope: ['markup.heading', 'entity.name.section'],
      settings: { foreground: '#9AA3FF', fontStyle: 'bold' },
    },
    { scope: ['markup.bold'], settings: { fontStyle: 'bold' } },
    { scope: ['markup.italic'], settings: { fontStyle: 'italic' } },
    { scope: ['markup.inserted'], settings: { foreground: '#5FD3A1' } },
    { scope: ['markup.deleted', 'invalid'], settings: { foreground: '#FF7A90' } },
    { scope: ['markup.underline.link'], settings: { foreground: '#9AA3FF' } },
  ],
};

let core: Promise<HighlighterCore> | null = null;

async function load(): Promise<HighlighterCore> {
  const [{ createHighlighterCore }, { createJavaScriptRegexEngine }] = await Promise.all([
    import('shiki/core'),
    import('shiki/engine/javascript'),
  ]);
  return createHighlighterCore({
    themes: [CLAY, GRAPHITE],
    langs: [],
    // "forgiving": a pattern that the engine cannot run is skipped, not fatal.
    engine: createJavaScriptRegexEngine({ forgiving: true }),
  });
}

/** Load a language. It returns the language id, or null when Shiki has no such language. */
async function ensure(h: HighlighterCore, lang: string | null): Promise<string | null> {
  if (!lang || lang === 'text') return null;
  const { bundledLanguages } = await import('shiki/langs');
  const loader = (bundledLanguages as Record<string, unknown>)[lang];
  if (!loader) return null;
  if (!h.getLoadedLanguages().includes(lang)) {
    await h.loadLanguage(loader as Parameters<HighlighterCore['loadLanguage']>[0]);
  }
  return lang;
}

export const MAX_HIGHLIGHT_LINES = 4000;
export const MAX_HIGHLIGHT_CHARS = 400_000;

/** Colored tokens for each line, or null when the file stays plain. */
export async function highlight(
  code: string,
  lang: string | null,
  dark: boolean,
): Promise<ThemedToken[][] | null> {
  if (code.length > MAX_HIGHLIGHT_CHARS) return null;
  core ??= load();
  const h = await core;
  const id = await ensure(h, lang);
  if (!id) return null;
  try {
    return h.codeToTokensBase(code, { lang: id, theme: dark ? 'rumi-graphite' : 'rumi-clay' });
  } catch {
    return null;
  }
}
