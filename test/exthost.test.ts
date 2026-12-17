/** The page side of the extensions that run code: the pure parts (src/moss/extensions/). */
import { EditorState, type Text } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { fitting, type Quick } from '../src/moss/extensions/ask.ts';
import { compareRows } from '../src/moss/extensions/compare.ts';
import { changedSince, history, rebased } from '../src/moss/extensions/history.ts';
import { fromExt, isFromExt, joined, joinProblems } from '../src/moss/extensions/join.ts';
import { keyOf, shownKey } from '../src/moss/extensions/keys.ts';
import { compile, styleOf } from '../src/moss/extensions/look.ts';
import {
  aboutOf,
  fieldOf,
  found,
  nameOf,
  parsed,
  type Setting,
  shown,
} from '../src/moss/extensions/settings.ts';
import { vscodeColors } from '../src/moss/extensions/vscodecolors.ts';

const at = (line: number, a: number, b = a) => ({
  start: { line, character: a },
  end: { line, character: b },
});

describe('The look of a decoration', () => {
  it('keeps what changes the text, also behind a ";"', () => {
    expect(styleOf({ color: '#f00', backgroundColor: 'var(--vscode-foreground)' })).toBe(
      'color:#f00;background-color:var(--vscode-foreground);',
    );
    expect(styleOf({ textDecoration: 'none; position: absolute; margin-left: 4px' })).toBe(
      'text-decoration:none;position:absolute;margin-left:4px;',
    );
  });

  it('takes nothing that reaches out of the line', () => {
    expect(
      styleOf({
        background: 'url(https://example.com/a.png)',
        position: 'fixed',
        color: 'red} body{display:none',
        content: '"x"',
        width: '1px; background-image: url(x)',
      }),
    ).toBe('width:1px;');
    expect(styleOf({ zIndex: 99999 })).toBe('z-index:9;');
  });

  it('joins the kind, the theme and the place', () => {
    const c = compile(
      true,
      { base: { isWholeLine: true, after: { margin: '0 0 0 1em' } }, dark: { color: '#fff' } },
      { base: { after: { contentText: 'Error' } } },
    );
    expect(c).toMatchObject({
      style: 'color:#fff;',
      wholeLine: true,
      before: null,
      after: { text: 'Error', style: 'margin:0 0 0 1em;' },
    });
    expect(compile(false, { dark: { color: '#fff' } }).style).toBe('');
    expect(compile(true, { base: { gutterIconPath: { data: 'https://x/y.png' } } }).gutter).toBe(
      null,
    );
  });
});

describe('One answer from a server and from the extensions', () => {
  it('has each completion once, and knows whose it is', () => {
    const r = joined(
      'textDocument/completion',
      { isIncomplete: false, items: [{ label: 'a', kind: 3 }, { label: 'b' }] },
      [{ label: 'a', kind: 3, detail: 'mine' }],
    ) as { items: Array<{ label: string; detail?: string }> };
    expect(r.items.map((i) => i.label)).toEqual(['a', 'b']);
    expect(r.items.map(isFromExt)).toEqual([true, false]);
    expect(joined('textDocument/completion', null, null)).toBe(null);
  });

  it('has each place once, and both hover texts', () => {
    const place = { path: 'a.ts', range: at(1, 2) };
    expect(
      joined('textDocument/definition', place, [place, { path: 'b.ts', range: at(0, 0) }]),
    ).toHaveLength(2);
    expect(joined('textDocument/hover', { contents: 'a' }, { contents: 'b' })).toEqual({
      contents: ['a', 'b'],
    });
    expect(joined('textDocument/hover', { contents: 'a' }, { contents: ['a'] })).toEqual({
      contents: 'a',
    });
  });

  it('takes the formatter of an extension, also with no change', () => {
    expect(joined('textDocument/formatting', [{ newText: 'x' }], [])).toEqual([]);
    expect(joined('textDocument/formatting', [{ newText: 'x' }], null)).toEqual([{ newText: 'x' }]);
  });

  it('shows a problem once, and marks the callers of an extension', () => {
    const p = { range: at(3, 1), message: 'Wrong' };
    expect(joinProblems([p], [{ ...p }, { ...p, message: 'Other' }])).toHaveLength(2);
    expect(fromExt([{ from: { name: 'f' } }])).toEqual([{ from: { name: 'f', ext: true } }]);
  });
});

describe('The edits of an extension', () => {
  const type = (s: EditorState, from: number, insert: string) =>
    s.update({ changes: { from, insert } }).state;

  it('fit the text of now when you typed in between', () => {
    const before = EditorState.create({ doc: 'one\ntwo\n', extensions: [history] });
    const now = type(before, 0, 'zero\n');
    const edits = [{ range: at(1, 0, 3), newText: 'TWO' }];
    expect(rebased(now, before.doc, edits)?.apply(now.doc).toString()).toBe('zero\none\nTWO\n');
  });

  it('do nothing for a text that Moss does not know any more', () => {
    const s = EditorState.create({ doc: 'a', extensions: [history] });
    const other: Text = EditorState.create({ doc: 'b' }).doc;
    expect(changedSince(s, other)).toBe(null);
    expect(rebased(s, other, [])).toBe(null);
  });
});

describe('The keys of extensions', () => {
  const press = (code: string, mods = '') => ({
    code,
    metaKey: mods.includes('m'),
    ctrlKey: mods.includes('c'),
    altKey: mods.includes('a'),
    shiftKey: mods.includes('s'),
  });

  it('have the names of VS Code, with the modifiers in one order', () => {
    expect(keyOf(press('KeyI', 'ms'))).toBe('shift+cmd+i');
    expect(keyOf(press('BracketRight', 'ca'))).toBe('ctrl+alt+]');
    expect(keyOf(press('F5'))).toBe('f5');
    expect(shownKey('ctrl+alt+shift+cmd+i')).toBe('⌃⌥⇧⌘I');
  });

  it('never take a letter, or a key that every Mac app has', () => {
    expect(keyOf(press('KeyI', 's'))).toBe(null);
    for (const k of ['KeyC', 'KeyV', 'KeyS', 'KeyZ', 'KeyQ'])
      expect(keyOf(press(k, 'm'))).toBe(null);
    expect(keyOf(press('KeyZ', 'ms'))).toBe(null);
  });
});

describe('A list of an extension', () => {
  const q = {
    inDetail: true,
    items: [
      { key: 1, label: 'Fruit', separator: true },
      { key: 2, label: 'Red apple', description: 'sweet' },
      { key: 3, label: 'Pear', detail: 'Green and sweet' },
      { key: 4, label: 'Create new', always: true },
    ],
  } as unknown as Quick;
  const keys = (text: string, more = {}) => fitting({ ...q, ...more }, text).map((i) => i.key);

  it('finds by each word, where the extension allows it', () => {
    expect(keys('')).toEqual([1, 2, 3, 4]);
    expect(keys('APP red')).toEqual([2, 4]);
    expect(keys('sweet')).toEqual([3, 4]);
    expect(keys('sweet', { inDescription: true })).toEqual([2, 3, 4]);
  });
});

describe('The settings of an extension', () => {
  const s = (more: Partial<Setting>): Setting => ({
    key: 'helper.tabWidth',
    type: 'string',
    values: null,
    about: '',
    first: null,
    value: null,
    ...more,
  });

  it('has a field for each type', () => {
    expect(fieldOf(s({ type: 'boolean' }))).toBe('switch');
    expect(fieldOf(s({ values: ['a', 'b'] }))).toBe('choice');
    expect(fieldOf(s({ type: 'integer' }))).toBe('number');
    expect(fieldOf(s({ type: 'object' }))).toBe('json');
    expect(shown(s({ type: 'array', first: ['a'] }))).toBe('["a"]');
  });

  it('reads a value, and refuses a wrong one', () => {
    expect(parsed(s({ type: 'integer' }), '4')).toBe(4);
    expect(parsed(s({ type: 'integer' }), '4.5')).toBe(undefined);
    expect(parsed(s({ type: 'object' }), '{')).toBe(undefined);
    expect(parsed(s({ type: 'object' }), '{"a":1}')).toEqual({ a: 1 });
    expect(parsed(s({ first: 'auto' }), 'auto')).toBe(null);
  });

  it('has plain words', () => {
    expect(nameOf('prettier.useTabs')).toBe('Use tabs');
    expect(nameOf('eslint.codeAction.showDocumentation')).toBe('Code action show documentation');
    expect(aboutOf('See `#a.b#` and [this](https://x.y).\n\nMore.')).toBe('See a.b and this.');
    expect(found([s({}), s({ key: 'helper.loud' })], 'tab')).toHaveLength(1);
  });
});

describe('Two texts side by side', () => {
  it('shows the changes with some lines around them', () => {
    const left = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
    const right = left.with(9, 'other');
    const rows = compareRows(left.join('\n'), right.join('\n'));
    expect(rows.map((r) => r.kind).join(' ')).toBe('gap same same same del add same same same gap');
    expect(rows[0]?.text).toBe('6 lines with no change');
    expect(rows.find((r) => r.kind === 'add')).toMatchObject({ now: 10, text: 'other' });
    expect(compareRows('a', 'a')).toEqual([]);
  });
});

describe('The colors under the names of VS Code', () => {
  it('has the colors of the theme, and those that an extension names itself', () => {
    const c = vscodeColors('soul-dark', [
      { id: 'gitlens.line', dark: '#ffffff44', light: '#000000' },
      { id: 'a.same', dark: 'editor.foreground' },
      { id: 'a.bad', dark: 'url(x)' },
    ]);
    expect(c.foreground).toBeTruthy();
    expect(c['gitlens-line']).toBe('#ffffff44');
    expect(c['a-same']).toBe('var(--vscode-editor-foreground)');
    expect(c['a-bad']).toBeUndefined();
  });
});
