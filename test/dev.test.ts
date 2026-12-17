/**
 * P5a pure parts of Moss: paths in terminal output and the LSP conversions
 * of the editor. (The Git app parts of this test stay in Rumi.)
 */
import { Text } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import {
  applyEdits,
  changesOf,
  completionType,
  hoverText,
  markdownParts,
  offsetOf,
  placesOf,
  positionOf,
  severityOf,
} from '../src/moss/convert.ts';
import { syntaxKey } from '../src/moss/languages.ts';
import { findPaths, resolvePath } from '../src/terminal/links.ts';

describe('paths in terminal output', () => {
  it('finds paths with lines and columns, and skips URLs and words', () => {
    const hits = findPaths(
      'FAIL src/app.test.ts:12:4 and ./lib/x.py(3,7) see https://example.com/a.js or e.g. README.md',
    );
    expect(hits.map((h) => [h.path, h.line, h.column])).toEqual([
      ['src/app.test.ts', 12, 4],
      ['./lib/x.py', 3, 7],
      ['README.md', null, null],
    ]);
    expect(findPaths('version 1.2.3 and node.exe and v1.0')).toEqual([]);
    expect(findPaths('at Object.<anonymous> (api/orders.ts:5:11)')[0]).toMatchObject({
      path: 'api/orders.ts',
      line: 5,
    });
  });

  it('resolves a path in the folder of the terminal, inside the repo only', () => {
    expect(resolvePath('', 'src/a.ts')).toBe('src/a.ts');
    expect(resolvePath('api', '../db/x.sql')).toBe('db/x.sql');
    expect(resolvePath('api', './orders.ts')).toBe('api/orders.ts');
    expect(resolvePath('', '../outside.ts')).toBeNull();
    expect(resolvePath(null, 'a.ts')).toBeNull();
    expect(resolvePath('', '/etc/passwd')).toBeNull();
  });
});

describe('LSP conversions', () => {
  const doc = Text.of(['const a = 1;', 'let bb = 2;', '']);

  it('maps places and offsets, with places past the end at the end', () => {
    expect(offsetOf(doc, { line: 1, character: 4 })).toBe(17);
    expect(positionOf(doc, 17)).toEqual({ line: 1, character: 4 });
    expect(offsetOf(doc, { line: 1, character: 99 })).toBe(24);
    expect(offsetOf(doc, { line: 9, character: 0 })).toBe(doc.length);
  });

  it('applies edits in the coordinates before them', () => {
    const edits = [
      {
        range: { start: { line: 0, character: 6 }, end: { line: 0, character: 7 } },
        newText: 'alpha',
      },
      { range: { start: { line: 1, character: 4 }, end: { line: 1, character: 6 } }, newText: 'b' },
    ];
    expect(applyEdits(doc.toString(), edits)).toBe('const alpha = 1;\nlet b = 2;\n');
    const changes = changesOf(doc, [...edits].reverse());
    expect(changes.map((c) => c.from)).toEqual([6, 17]);
  });

  it('turns hover answers and markdown into text parts', () => {
    expect(hoverText([{ language: 'ts', value: 'let x: number' }, 'A number.'])).toBe(
      '```ts\nlet x: number\n```\n\nA number.',
    );
    expect(
      markdownParts('Some **bold** `code` [link](http://x)\n```ts\nconst y = 1;\n```'),
    ).toEqual([
      { code: false, text: 'Some bold code link' },
      { code: true, text: 'const y = 1;' },
    ]);
    // Hover help of an extension in HTML, as "Pretty TypeScript Errors" writes it.
    expect(
      markdownParts(
        '<span style="color:#f96363;">⚠ Error </span>\n<br>\n<span>Type </span>\n<span class="codicon">\n\n```type\nstring \n```\n\n</span><span> is not a &lt;b&gt; </span>.\n```ts\nlet a: Array<p>\n```',
      ),
    ).toEqual([
      { code: false, text: "⚠ Error\nType 'string' is not a <b>." },
      { code: true, text: 'let a: Array<p>' },
    ]);
    expect(markdownParts('A `Map<string, b>` of [![x](y)](z)things')[0]?.text).toContain(
      'Map<string, b>',
    );
    expect(completionType(3)).toBe('function');
    expect(completionType(7)).toBe('class');
    expect(severityOf(2)).toBe('warning');
    expect(severityOf(undefined)).toBe('error');
  });

  it('reads definitions as repo paths or places outside the repo', () => {
    const range = { start: { line: 4, character: 2 }, end: { line: 4, character: 9 } };
    expect(placesOf([{ path: 'src/a.ts', external: null, range }])).toEqual([
      { path: 'src/a.ts', external: null, line: 4, character: 2 },
    ]);
    expect(
      placesOf({ targetPath: null, targetExternal: 'lib.dom.d.ts', targetSelectionRange: range }),
    ).toEqual([{ path: null, external: 'lib.dom.d.ts', line: 4, character: 2 }]);
    expect(placesOf(null)).toEqual([]);
  });

  it('knows the syntax of a file by its name or extension', () => {
    expect(syntaxKey('src/App.TSX')).toBe('tsx');
    expect(syntaxKey('ios/Package.swift')).toBe('swift');
    expect(syntaxKey('Dockerfile')).toBe('dockerfile');
    expect(syntaxKey('analysis/model.R')).toBe('r');
    expect(syntaxKey('notes.unknownext')).toBeNull();
  });
});
