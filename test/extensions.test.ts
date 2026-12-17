/**
 * The extension store: what a theme, a snippet and an icon theme of VS Code become in Moss, the facts
 * of a card, and what the store says about an extension with code.
 */
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the bodies of snippets have ${1:..} in plain text.
import { ensureSyntaxTree } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { highlightTree, tagHighlighter, tags } from '@lezer/highlight';
import { afterEach, describe, expect, it } from 'vitest';
import { contrast, parseHex, type Rgb } from '../src/moss/extensions/color.ts';
import { type IconMap, pictureKey } from '../src/moss/extensions/fileicons.ts';
import { syntaxOf } from '../src/moss/extensions/grammars.ts';
import {
  type Card,
  count,
  doesOf,
  isOfKind,
  kindOf,
  linkIn,
  listOf,
  newer,
  type Parts,
  progressWords,
  worksIn,
} from '../src/moss/extensions/model.ts';
import { templateOf } from '../src/moss/extensions/snippet.ts';
import { snippetsFor } from '../src/moss/extensions/snippets.ts';
import { themeOfVsCode } from '../src/moss/extensions/vscodetheme.ts';
import { standingOf, triedFirst } from '../src/moss/extensions/works.ts';
import { isThemeId, setAddedThemes, themeDef, themesFor } from '../src/moss/themes.ts';

const rgb = (hex: string): Rgb => parseHex(hex)?.rgb ?? [0, 0, 0];
const ratio = (a: string, b: string) => contrast(rgb(a), rgb(b));

const LINES = { type: 'lines', label: 'Lines', languages: ['lua'] };
const PARTS: Parts = {
  themes: [],
  iconThemes: [],
  snippets: [],
  grammars: [],
  commands: [],
  languages: [],
  settings: 0,
  debuggers: [],
  notebooks: [],
  renderers: [],
  views: 0,
  runsCode: false,
  vimKeys: false,
  main: null,
  activation: [],
};

describe('a color theme of VS Code', () => {
  const night = {
    label: 'Night',
    dark: true,
    colors: {
      'editor.background': '#282A36',
      'editor.foreground': '#F8F8F2',
      'sideBar.background': '#21222C',
      'activityBarBadge.background': '#FF79C6',
      'editor.selectionBackground': '#44475A80',
      'list.activeSelectionBackground': '#44475A',
      'terminal.ansiRed': '#FF5555',
    },
    tokenColors: [
      { settings: { foreground: '#FFFFFF' } },
      { scope: 'comment', settings: { foreground: '#6272A4' } },
      { scope: ['keyword', 'storage'], settings: { foreground: '#FF79C6' } },
      { scope: 'string, constant.other', settings: { foreground: '#F1FA8C' } },
      { scope: 'source.css string', settings: { foreground: '#000000' } },
      { scope: 'entity.name.function', settings: { foreground: '#50FA7B' } },
      { scope: 'entity.name.function', settings: { fontStyle: 'bold' } },
    ],
  };

  it('keeps its colors of the code, its surfaces and its accent', () => {
    const t = themeOfVsCode('ext:a.b/night', night, 'Night Pack');
    expect(t.editor.bg).toBe('#282A36');
    expect(t.chrome.raised).toBe('#21222C');
    expect(t.chrome.accent).toBe('#FF79C6');
    expect(t.chrome.hueFill).toBe('#44475A');
    expect(t.editor.syntax).toMatchObject({
      keyword: '#FF79C6',
      string: '#F1FA8C',
      fn: '#50FA7B',
      comment: '#6272A4',
    });
    expect(t.terminal.red).toBe('#FF5555');
    expect(t.editor.selection).toBe('rgba(68, 71, 90, 0.5)');
  });

  it('gives text that reads, also when the theme has almost no contrast or no colors', () => {
    const faint = {
      label: 'Faint',
      dark: false,
      colors: {
        'editor.background': '#FFFFFF',
        'editor.foreground': '#DDDDDD',
        focusBorder: '#EEEE88',
      },
      tokenColors: [],
    };
    for (const raw of [faint, { label: 'None', dark: true, colors: {}, tokenColors: [] }]) {
      const c = themeOfVsCode('ext:a.b/x', raw, 'X').chrome;
      for (const ground of [c.surface, c.raised, c.raised2, c.bedrock]) {
        expect(ratio(c.ink, ground)).toBeGreaterThanOrEqual(7);
        expect(ratio(c.ink2, ground)).toBeGreaterThanOrEqual(4.5);
        expect(ratio(c.ink3, ground)).toBeGreaterThanOrEqual(4.5);
        expect(ratio(c.err, ground)).toBeGreaterThanOrEqual(4.5);
      }
      expect(ratio(c.accentFillInk, c.accentFill)).toBeGreaterThanOrEqual(4.5);
      expect(ratio(c.hueFillInk, c.hueFill)).toBeGreaterThanOrEqual(7);
    }
  });

  afterEach(() => setAddedThemes([]));

  it('is in the list of every IDE, after the themes of Moss, until it goes', () => {
    const t = themeOfVsCode('ext:a.b/night', night, 'Night Pack');
    expect(isThemeId(t.id)).toBe(false);
    setAddedThemes([t]);
    expect(isThemeId(t.id)).toBe(true);
    expect(themesFor('soul').at(-1)).toBe(t.id);
    expect(themeDef(t.id)).toBe(t);
    setAddedThemes([]);
    expect(themeDef(t.id).id).toBe('home-dark');
  });
});

describe('a snippet of VS Code', () => {
  const at = { path: 'src/shop/cart.ts', selected: 'total', now: new Date(2026, 1, 3) };
  it.each([
    ['for $1 of $2', 'for ${1} of ${2}'],
    ['if (${1:ok}) {\n\t$0\n}', 'if (${1:ok}) \\{\n\t${0}\n\\}'],
    ['${1|let,const|} x', '${1:let} x'],
    ['${1:a ${2:b} c}', '${1:a b c}'],
    ['${TM_FILENAME_BASE}/$TM_FILENAME', 'cart/cart.ts'],
    ['$TM_SELECTED_TEXT ${UNKNOWN:else} $CURRENT_YEAR', 'total else 2026'],
    ['cost \\$5 \\} and $ alone', 'cost $5 \\} and $ alone'],
    ['${1/(.*)/up/} ${2:{\\}}', '${1} \\{\\}'],
    ['open ${1:never', 'open $\\{1:never'],
  ])('%j becomes a template of the editor', (body, want) => {
    expect(templateOf(body, at)).toBe(want);
  });

  it('shows in the files of its languages', () => {
    const snip = (prefix: string, languages: string[]) => ({
      prefix,
      languages,
      body: '',
      name: '',
      note: '',
      from: '',
    });
    const all = [snip('a', ['typescript']), snip('b', ['python']), snip('c', [])];
    expect(snippetsFor('x/app.tsx', all).map((s) => s.prefix)).toEqual(['a', 'c']);
    expect(snippetsFor('x/app.py', all).map((s) => s.prefix)).toEqual(['b', 'c']);
  });
});

describe('the file icons of an extension', () => {
  const map = {
    file: '_file',
    folder: '_folder',
    folderExpanded: '_open',
    fileExtensions: { ts: '_ts', 'test.ts': '_test' },
    fileNames: { 'Package.json': '_npm' },
    folderNames: { src: '_src' },
    folderNamesExpanded: { src: '_src_open' },
    languageIds: { python: '_py' },
    'light.fileExtensions': { ts: '_ts_light' },
    paths: {},
  } as unknown as IconMap;
  it.each([
    ['a/b/app.ts', 'file', false, '_ts'],
    ['app.test.ts', 'file', false, '_test'],
    ['app.ts', 'file', true, '_ts_light'],
    ['app.test.ts', 'file', true, '_test'],
    ['package.json', 'file', false, '_npm'],
    ['run.py', 'file', false, '_py'],
    ['LICENSE', 'file', false, '_file'],
    ['src', 'folder', false, '_src'],
    ['src', 'open', false, '_src_open'],
    ['docs', 'open', false, '_open'],
  ] as const)('%s (%s, light: %s) is %s', (name, kind, light, key) => {
    expect(pictureKey(map, name, kind, light)).toBe(key);
  });
});

describe('the words of the store', () => {
  it('say what works in Moss, and what does not yet', () => {
    expect(worksIn({ ...PARTS, themes: [{ label: 'a', dark: true, path: 'a' }] })).toBe(true);
    const code = {
      ...PARTS,
      runsCode: true,
      commands: [{ command: 'a', title: 'A' }],
      debuggers: [LINES],
    };
    expect(worksIn(code)).toBe(true);
    expect(doesOf(code).map((d) => [d.text, d.works])).toEqual([
      ['1 command', true],
      ['Debugger: Lines', true],
    ]);
    expect(doesOf({ ...PARTS, runsCode: true, debuggers: [LINES, LINES] })).toHaveLength(1);
    expect(doesOf({ ...PARTS, runsCode: true })[0]?.text).toBe('Help while you type');
    expect(worksIn(PARTS)).toBe(false);
    // Moss has the keys of Vim itself: they work, and its code does not run.
    expect(doesOf({ ...PARTS, vimKeys: true })).toMatchObject([{ works: true, still: true }]);
    const sums = { type: 'sums-book', label: 'Sums', files: ['*.sums'], option: false };
    const books = { ...PARTS, runsCode: true, notebooks: [sums] };
    expect(doesOf(books)).toMatchObject([{ text: 'Notebooks: Sums', works: true }]);
    const draws = { ...PARTS, runsCode: true, renderers: [{ id: 'r', kinds: ['x/y'] }] };
    expect(doesOf(draws)).toMatchObject([{ text: 'Draws results of notebooks', works: true }]);
    const both = { ...code, snippets: [{ language: 'go', path: 'a' }] };
    expect(doesOf(both)[0]).toMatchObject({ text: 'Snippets for go', works: true });
  });

  it('know the extensions that we tried, and the ones that do not work yet', () => {
    expect(standingOf('Esbenp.Prettier-VSCode').is).toBe('works');
    expect(standingOf('vscodevim.vim').is).toBe('works');
    expect(standingOf('vue.volar').is).toBe('soon');
    expect(standingOf('a.b').is).toBe('new');
    const cards = ['vue.volar', 'a.b', 'esbenp.prettier-vscode'].map((id) => ({ id }) as Card);
    expect(triedFirst(cards).map((c) => c.id)).toEqual([
      'esbenp.prettier-vscode',
      'a.b',
      'vue.volar',
    ]);
  });

  it('keep a shelf to its kind', () => {
    const colors = kindOf('colors');
    const card = (name: string, description = '') => ({ name, description });
    const oneDark = card('One Dark Pro', 'Atom’s iconic One Dark theme');
    expect(isOfKind(colors, oneDark)).toBe(true);
    expect(isOfKind(kindOf('icons'), oneDark)).toBe(false);
    expect(isOfKind(colors, card('Monokai Theme (built-in)'))).toBe(false);
    expect(isOfKind(kindOf('icons'), card('vscode-icons'))).toBe(true);
    expect(isOfKind(colors, card('Material Icon Theme'))).toBe(false);
    expect(isOfKind(colors, card('PowerShell', 'Develop PowerShell modules'))).toBe(false);
    expect(isOfKind(kindOf('icons'), card('Material Icon Theme'))).toBe(true);
    expect(isOfKind(undefined, card('Anything'))).toBe(true);
  });

  it('count, compare and name', () => {
    expect([999, 1234, 12_345, 7_160_000, 100_000_000].map(count)).toEqual([
      '999',
      '1.2K',
      '12K',
      '7.1M',
      '100M',
    ]);
    expect(newer('1.10.0', '1.9.9')).toBe(true);
    expect(newer('1.2.0-pre', '1.2.0')).toBe(false);
    expect(newer('1.2', '1.2.1')).toBe(false);
    expect(listOf(['a', 'b', 'c'], 4)).toBe('a, b and c');
    expect(listOf(['a', 'b', 'c', 'd', 'e', 'f'], 4)).toBe('a, b, c, d and 2 more');
    expect(linkIn(' https://open-vsx.org/extension/a/b ')).toBe(
      'https://open-vsx.org/extension/a/b',
    );
    expect(linkIn('http://x.dev/a') ?? linkIn('https://x dev')).toBeNull();
    expect(progressWords({ phase: 'download', bytes: 5, total: 10, message: null })).toBe('50%');
  });
});

describe('the colors of code of an extension', () => {
  // As the one of Rainbow CSV, with a text of two lines and a comment.
  const from = {
    line: '#',
    block: null,
    grammar: {
      patterns: [
        { match: '^#.*', name: 'comment.line.table' },
        { begin: '"""', end: '"""', name: 'string.quoted.table' },
        {
          match: '([^,]*,)?([^,]*,)?([^,]*)',
          captures: {
            1: { name: 'first' },
            2: { name: 'keyword.second' },
            3: { name: 'entity.name.function.third' },
          },
        },
      ],
    },
  };
  const colored = async (text: string) => {
    const state = EditorState.create({
      doc: text,
      extensions: [await syntaxOf('table', 'text.table', from)],
    });
    const out: Array<[string, string]> = [];
    const tree = ensureSyntaxTree(state, text.length, 5000);
    const kinds = tagHighlighter([
      { tag: tags.comment, class: 'comment' },
      { tag: tags.string, class: 'string' },
      { tag: tags.keyword, class: 'keyword' },
      { tag: tags.function(tags.variableName), class: 'function' },
    ]);
    if (tree) highlightTree(tree, kinds, (a, b, kind) => out.push([kind, text.slice(a, b)]));
    return { out, comments: state.languageDataAt<{ line?: string }>('commentTokens', 0) };
  };

  it('follow its grammar, also over more than one line', async () => {
    const { out, comments } = await colored('# a table\nid,name,city\n"""two\n\nlines"""\nx,y,z');
    expect(out).toEqual([
      ['comment', '# a table'],
      ['keyword', 'name,'],
      ['function', 'city'],
      ['string', '"""two'],
      ['string', 'lines"""'],
      ['keyword', 'y,'],
      ['function', 'z'],
    ]);
    expect(comments).toEqual([{ line: '#' }]);
  });

  it('come only for a language that Moss has no colors for', () => {
    const part = (language: string, ...files: string[]) => ({
      language,
      scope: '',
      path: '',
      files,
    });
    const grammars = [part('toml', '.toml'), part('csv', '.csv'), part('go.mod', 'go.mod')];
    expect(doesOf({ ...PARTS, grammars }).map((d) => d.text)).toEqual([
      'Code colors for csv and go.mod',
    ]);
    expect(worksIn({ ...PARTS, grammars: grammars.slice(0, 1) })).toBe(false);
  });
});
