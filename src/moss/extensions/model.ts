/**
 * The words of the extension store: its shelves, its categories, and what an extension does in Moss.
 *
 * The store shows Open VSX (open-vsx.org), the open gallery of extensions for VS Code. Enigma asks it
 * (the calls `ext.*`, enigma-ext): the page itself has no way to the network.
 */
import { syntaxKey } from '../languages.ts';

/** An extension in a list of the gallery. */
export interface Card {
  id: string;
  name: string;
  publisher: string;
  description: string;
  version: string;
  downloads: number;
  rating: number | null;
  reviews: number;
  verified: boolean;
  deprecated: boolean;
  updated: string;
  icon: string | null;
}

/** The colors of a language (a TextMate grammar), and its files: ".csv", "go.mod", in small letters. */
export interface GrammarPart {
  language: string;
  scope: string;
  path: string;
  files: string[];
}

/** A kind of notebook: its files ("*.restbook"). With `option` they open with it only when you say so. */
export interface NotebookPart {
  type: string;
  label: string;
  files: string[];
  option: boolean;
}

/** What an extension gives (enigma-ext, package.rs). */
export interface Parts {
  themes: Array<{ label: string; dark: boolean; path: string }>;
  iconThemes: Array<{ id: string; label: string; path: string }>;
  snippets: Array<{ language: string; path: string }>;
  grammars: GrammarPart[];
  commands: Array<{ command: string; title: string }>;
  languages: string[];
  settings: number;
  debuggers: Array<{ type: string; label: string; languages: string[] }>;
  notebooks: NotebookPart[];
  renderers: Array<{ id: string; kinds: string[] }>;
  views: number;
  runsCode: boolean;
  /** It gives the keys of Vim. Moss has them itself (vim.ts), so its code does not run. */
  vimKeys: boolean;
  main: string | null;
  activation: string[];
}

export interface Details extends Card {
  parts: Parts | null;
  readme: string;
  size: number | null;
  license: string;
  repository: string | null;
  page: string;
  categories: string[];
  forThisMac: boolean;
}

/** An extension on this computer. */
export interface Installed {
  id: string;
  version: string;
  name: string;
  description: string;
  publisher: string;
  icon: string | null;
  parts: Parts;
  enabled: boolean;
  /** You let it run its code. */
  codeAllowed: boolean;
  source: string;
  signed: boolean;
  installedAt: string;
}

/** The progress of an install (the event `ext.install`). */
export interface Progress {
  phase: 'download' | 'check' | 'unpack' | 'ask' | 'done' | 'failed';
  bytes: number;
  total: number | null;
  message: string | null;
}

export type SortId = 'relevance' | 'downloadCount' | 'averageRating' | 'timestamp';

export const SORTS: ReadonlyArray<readonly [SortId, string]> = [
  ['relevance', 'Best match'],
  ['downloadCount', 'Most used'],
  ['averageRating', 'Best rated'],
  ['timestamp', 'Newest'],
];

export type ShelfGlyph =
  | 'discover'
  | 'installed'
  | 'colors'
  | 'icons'
  | 'snippets'
  | 'languages'
  | 'format'
  | 'lint'
  | 'debug'
  | 'tests'
  | 'ai'
  | 'notebooks'
  | 'git'
  | 'keys';

/** A kind of extension: a category of Open VSX, and words to search in it. */
export interface Kind {
  id: string;
  name: string;
  glyph: ShelfGlyph;
  category?: string;
  query?: string;
  /** The gallery sorts by its numbers, not by the words: a card of this kind has this word. */
  has?: RegExp;
  hasNot?: RegExp;
}

/** The kinds of the rail. Open VSX has no category for file icons: they are themes with that word. */
export const KINDS: readonly Kind[] = [
  {
    id: 'languages',
    name: 'Languages',
    glyph: 'languages',
    category: 'Programming Languages',
  },
  { id: 'format', name: 'Formatters', glyph: 'format', category: 'Formatters' },
  { id: 'lint', name: 'Linters', glyph: 'lint', category: 'Linters' },
  { id: 'tests', name: 'Testing', glyph: 'tests', category: 'Testing' },
  { id: 'git', name: 'Git', glyph: 'git', category: 'SCM Providers' },
  { id: 'ai', name: 'AI', glyph: 'ai', category: 'AI' },
  {
    id: 'colors',
    name: 'Color themes',
    glyph: 'colors',
    category: 'Themes',
    query: 'theme',
    has: /theme|colou?r|dark|light/i,
    // The gallery also has copies of the themes that are in VS Code itself: a search finds them.
    hasNot: /\bicons?\b|shell|\(built-in\)/i,
  },
  {
    id: 'icons',
    name: 'File icons',
    glyph: 'icons',
    category: 'Themes',
    query: 'icon theme',
    has: /\bicons?\b/i,
  },
  {
    id: 'snippets',
    name: 'Snippets',
    glyph: 'snippets',
    category: 'Snippets',
    query: 'snippets',
    has: /snippet/i,
  },
  { id: 'keys', name: 'Key sets', glyph: 'keys', category: 'Keymaps' },
  { id: 'debug', name: 'Debuggers', glyph: 'debug', category: 'Debuggers' },
  { id: 'notebooks', name: 'Notebooks', glyph: 'notebooks', category: 'Notebooks' },
];

export const kindOf = (id: string): Kind | undefined => KINDS.find((k) => k.id === id);

/** True when a card is of the kind that its list is for. */
export function isOfKind(
  kind: Kind | undefined,
  card: Pick<Card, 'name' | 'description'>,
): boolean {
  if (!kind) return true;
  const words = `${card.name} ${card.description}`;
  return (!kind.has || kind.has.test(words)) && !kind.hasNot?.test(words);
}

/** The shelves of Discover. `null` is the whole gallery. */
export const SHELVES: ReadonlyArray<{ kind: string | null; name: string; first: number }> = [
  { kind: null, name: 'Most used', first: 9 },
  { kind: 'colors', name: 'Color themes', first: 6 },
  { kind: 'format', name: 'Formatters', first: 3 },
  { kind: 'lint', name: 'Linters', first: 3 },
  { kind: 'icons', name: 'File icons', first: 3 },
  { kind: 'snippets', name: 'Snippets', first: 3 },
];

/** 1234 is "1.2K", 12345678 is "12M". */
export function count(n: number): string {
  const step = (v: number, unit: string) =>
    `${v < 10 ? Math.floor(v * 10) / 10 : Math.floor(v)}${unit}`;
  if (n >= 1e9) return step(n / 1e9, 'B');
  if (n >= 1e6) return step(n / 1e6, 'M');
  if (n >= 1e3) return step(n / 1e3, 'K');
  return String(n);
}

export function sizeOf(bytes: number): string {
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(bytes >= 1e7 ? 0 : 1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1e3))} KB`;
}

/** True when version `a` is newer than `b`. Parts that are not numbers count as equal. */
export function newer(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.split(/[-+]/)[0]?.split('.').map(Number) ?? []);
  for (let i = 0; i < 4; i++) {
    const d = (x?.[i] || 0) - (y?.[i] || 0);
    if (d) return d > 0;
  }
  return false;
}

export const sameId = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** The address of an extension in the text of the search field, or null. */
export function linkIn(text: string): string | null {
  const t = text.trim();
  return /^https:\/\/\S+$/i.test(t) ? t : null;
}

export interface Does {
  glyph: ShelfGlyph;
  text: string;
  /** False: Moss has no place for this part yet. */
  works: boolean;
  /** It has no code: Moss reads it from its files. */
  still?: boolean;
}

const some = (n: number, one: string, more: string) => `${n} ${n === 1 ? one : more}`;

/** What an extension does in Moss, the parts that work first. */
export function doesOf(p: Parts): Does[] {
  const out: Does[] = [];
  if (p.themes.length)
    out.push({
      glyph: 'colors',
      works: true,
      still: true,
      text: some(p.themes.length, 'color theme', 'color themes'),
    });
  if (p.iconThemes.length)
    out.push({
      glyph: 'icons',
      works: true,
      still: true,
      text: some(p.iconThemes.length, 'set of file icons', 'sets of file icons'),
    });
  if (p.snippets.length) {
    const langs = [...new Set(p.snippets.map((s) => s.language).filter(Boolean))];
    out.push({
      glyph: 'snippets',
      works: true,
      still: true,
      text: langs.length ? `Snippets for ${listOf(langs, 4)}` : 'Snippets',
    });
  }
  // Moss keeps its own colors for a language that it knows.
  const colored = p.grammars
    .filter((g) => g.files.some((f) => !syntaxKey(f.startsWith('.') ? `file${f}` : f)))
    .map((g) => g.language);
  if (colored.length)
    out.push({
      glyph: 'colors',
      works: true,
      still: true,
      text: `Code colors for ${listOf([...new Set(colored)], 4)}`,
    });
  if (p.vimKeys)
    out.push({ glyph: 'keys', works: true, still: true, text: 'The keys of Vim, in your files' });
  if (p.runsCode) {
    if (p.languages.length)
      out.push({
        glyph: 'languages',
        works: true,
        text: `Help for ${listOf(p.languages, 4)}`,
      });
    if (p.commands.length)
      out.push({
        glyph: 'keys',
        works: true,
        text: some(p.commands.length, 'command', 'commands'),
      });
    if (p.views)
      out.push({ glyph: 'notebooks', works: true, text: some(p.views, 'view', 'views') });
    if (p.debuggers.length) {
      const names = [...new Set(p.debuggers.map((d) => d.label))];
      const text = `${names.length === 1 ? 'Debugger' : 'Debuggers'}: ${listOf(names, 3)}`;
      out.push({ glyph: 'debug', works: true, text });
    }
    if (p.notebooks.length) {
      const names = listOf([...new Set(p.notebooks.map((n) => n.label))], 3);
      out.push({ glyph: 'notebooks', works: true, text: `Notebooks: ${names}` });
    }
    if (p.renderers.length)
      out.push({ glyph: 'notebooks', works: true, text: 'Draws results of notebooks' });
    const rest =
      p.commands.length + p.debuggers.length + p.notebooks.length + p.renderers.length + p.views;
    if (!p.languages.length && !rest)
      out.push({ glyph: 'format', works: true, text: 'Help while you type' });
  }
  return out;
}

/** True when at least one part of an extension works in Moss. */
export const worksIn = (p: Parts): boolean => doesOf(p).some((d) => d.works);

/** "a, b, c and 4 more". */
export function listOf(words: readonly string[], most: number): string {
  if (words.length <= most) {
    return words.length < 2
      ? (words[0] ?? '')
      : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
  }
  return `${words.slice(0, most).join(', ')} and ${words.length - most} more`;
}

/** The words of an install while it goes on. */
export function progressWords(p: Progress): string {
  switch (p.phase) {
    case 'download':
      return p.total ? `${Math.round((p.bytes / p.total) * 100)}%` : 'Downloading';
    case 'check':
      return 'Checking';
    case 'unpack':
      return 'Opening';
    case 'ask':
      return 'Your answer';
    case 'failed':
      return 'Failed';
    default:
      return 'Done';
  }
}
