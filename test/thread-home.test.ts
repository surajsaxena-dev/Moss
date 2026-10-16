/**
 * Moss Home and the compass in Threadwork: the pure parts. The fit of a
 * folder, the size in words, the dots of the files, the tiles of the map and
 * their places, the envelope and the thread, and the dial of the compass.
 */
import { describe, expect, it } from 'vitest';
import { kindOf } from '../src/moss/fit.ts';
import { angleOf, comesWith, pointOn, stepIndex, turnTo } from '../src/moss/thread/compassModel.ts';
import {
  buildTiles,
  columnsFor,
  envelopeOf,
  fileDots,
  folderFit,
  OTHER_DOT,
  outlineOf,
  packTiles,
  roundedPath,
  sizeText,
  sizeWords,
  threadPath,
  topOf,
} from '../src/moss/thread/homeModel.ts';

const TS = '#5AA9FF';
const PY = '#4FD1A0';
const JSON_DOT = '#E3C586';

describe('the kinds of the files', () => {
  it('knows the languages of code and the kinds of text', () => {
    expect(kindOf('api/auth.ts')).toEqual({ lang: 'TypeScript', color: TS, code: true });
    expect(kindOf('docs/a.md')).toMatchObject({ lang: 'Markdown', code: false });
    expect(kindOf('deploy/values.yaml')).toMatchObject({ lang: 'YAML', code: false });
    expect(kindOf('Makefile')).toBeNull();
  });
});

describe('the fit of a folder', () => {
  it('gives each folder the IDE of most of its files', () => {
    expect(folderFit(['notebooks/a.ipynb', 'notebooks/b.ipynb', 'notebooks/data.csv'])).toBe(
      'zeal',
    );
    expect(folderFit(['models/a.py', 'models/b.py', 'models/c.yml'])).toBe('atman');
    expect(folderFit(['billing/build.gradle', 'billing/src/A.java', 'billing/src/B.kt'])).toBe(
      'gusto',
    );
    expect(folderFit(['api/a.ts', 'api/b.ts', 'api/c.py'])).toBe('soul');
    expect(folderFit(['db/a.sql', 'db/b.sql', 'db/c.ts'])).toBe('soul');
  });

  it('gives a folder with no code to Soul, and a tie to the special IDE first', () => {
    expect(folderFit(['docs/a.md', 'docs/b.md'])).toBe('soul');
    expect(folderFit([])).toBe('soul');
    expect(folderFit(['nb/a.ipynb', 'nb/b.py'])).toBe('zeal');
    expect(folderFit(['x/a.py', 'x/B.java'])).toBe('atman');
    expect(folderFit(['x/a.ts', 'x/b.py'])).toBe('soul');
  });

  it('finds the top folder of a path', () => {
    expect(topOf('api/auth.ts')).toBe('api');
    expect(topOf('README.md')).toBe('');
    expect(topOf('a/b/c.ts')).toBe('a');
  });
});

describe('a size in words', () => {
  it('uses bytes, then kilobytes of 1024 bytes, then megabytes', () => {
    expect(sizeWords(0)).toEqual({ value: '0', unit: 'B' });
    expect(sizeWords(860)).toEqual({ value: '860', unit: 'B' });
    expect(sizeWords(1023)).toEqual({ value: '1023', unit: 'B' });
    expect(sizeWords(1024)).toEqual({ value: '1', unit: 'KB' });
    expect(sizeWords(1536)).toEqual({ value: '1.5', unit: 'KB' });
    expect(sizeWords(48 * 1024 + 300)).toEqual({ value: '48', unit: 'KB' });
    expect(sizeWords(1.2 * 1024 * 1024)).toEqual({ value: '1.2', unit: 'MB' });
    expect(sizeWords(3 * 1024 ** 3)).toEqual({ value: '3', unit: 'GB' });
    expect(sizeText(1536)).toBe('1.5 KB');
  });

  it('rounds 1023.7 KB to 1 MB, and gives 0 B for a bad number', () => {
    expect(sizeWords(1023.7 * 1024)).toEqual({ value: '1', unit: 'MB' });
    expect(sizeWords(Number.NaN)).toEqual({ value: '0', unit: 'B' });
    expect(sizeWords(-5)).toEqual({ value: '0', unit: 'B' });
  });
});

describe('the dots of the files', () => {
  it('gives one dot to each file, the kind with the most files first', () => {
    const d = fileDots(['api/c.json', 'api/a.ts', 'api/b.ts'], 3);
    expect(d.colors).toEqual([TS, TS, JSON_DOT]);
    expect(d.more).toBe(0);
    expect(d.label).toBe('3 files: 2 TypeScript, 1 JSON');
  });

  it('shows at most 24 dots, each kind with its share, then the rest as a number', () => {
    const paths = [
      ...Array.from({ length: 30 }, (_, i) => `a/f${i}.ts`),
      ...Array.from({ length: 10 }, (_, i) => `a/g${i}.py`),
    ];
    const d = fileDots(paths, 40);
    expect(d.colors).toHaveLength(24);
    expect(d.colors.filter((c) => c === TS)).toHaveLength(18);
    expect(d.colors.filter((c) => c === PY)).toHaveLength(6);
    expect(d.more).toBe(16);
  });

  it('counts the files of the scan that the list of names leaves out as other files', () => {
    const d = fileDots(['x/a.ts'], 3);
    expect(d.colors).toEqual([TS, OTHER_DOT, OTHER_DOT]);
    expect(d.label).toBe('3 files: 1 TypeScript, 2 others');
  });
});

describe('the tiles of the map', () => {
  const districts = [
    { name: 'api', files: 3, bytes: 3000 },
    { name: 'notebooks', files: 1, bytes: 500 },
    { name: 'models', files: 2, bytes: 900 },
    { name: '', files: 2, bytes: 200 },
    { name: 'web', files: 5, bytes: 4000 },
  ];
  const paths = [
    'api/a.ts',
    'api/b.ts',
    'api/c.json',
    'notebooks/ledger.ipynb',
    'models/m.py',
    'models/n.py',
    'README.md',
    'package.json',
    'web/x.tsx',
    'web/y.ts',
    'web/z.css',
    'web/q.ts',
    'web/w.ts',
  ];

  it('puts the folders of each IDE together, in the order of the IDEs', () => {
    const { groups, skipped } = buildTiles({
      districts,
      paths,
      activity: { weeks: 3, folders: [{ name: 'api', counts: [1, 0, 2] }] },
      rootDirs: ['api', 'node_modules', '.venv', 'notebooks', 'models', 'web', 'empty'],
    });
    expect(groups.map((g) => [g.ide, g.tiles.map((t) => t.folder)])).toEqual([
      ['soul', ['web', 'api', '']],
      ['atman', ['models']],
      ['zeal', ['notebooks']],
    ]);
    const tile = (folder: string) =>
      groups.flatMap((g) => g.tiles).find((t) => t.folder === folder);
    expect(tile('')?.name).toBe('root files');
    expect(tile('api')?.weeks).toEqual([1, 0, 2]);
    // A folder with no commits in the weeks has flat bars; the files at the root have none.
    expect(tile('web')?.weeks).toEqual([0, 0, 0]);
    expect(tile('')?.weeks).toBeNull();
    // The folders of tools at the root are not read: they show as skipped. An empty folder does not.
    expect(skipped.map((t) => [t.folder, t.skipped, t.ide])).toEqual([
      ['.venv', true, null],
      ['node_modules', true, null],
    ]);
  });

  it('knows no fit and no bars when the names or the commits did not load', () => {
    const { groups } = buildTiles({ districts, paths: null, activity: null, rootDirs: null });
    expect(groups).toHaveLength(1);
    expect(groups[0]?.ide).toBeNull();
    expect(groups[0]?.tiles.every((t) => t.weeks === null)).toBe(true);
  });
});

describe('the places of the tiles', () => {
  it('keeps a group in a row when it fits, else starts a new row; skipped folders fill the holes', () => {
    const { places, rows } = packTiles(
      [['a', 'b', 'c', 'd', 'e', 'f', 'g'], ['h', 'i', 'j'], ['k'], ['l', 'm']],
      ['x', 'y', 'z'],
      6,
    );
    const at = (k: string) => {
      const p = places.get(k);
      return p ? [p.row, p.col] : null;
    };
    expect(at('a')).toEqual([0, 0]);
    expect(at('f')).toEqual([0, 5]);
    expect(at('g')).toEqual([1, 0]);
    expect([at('h'), at('j'), at('k')]).toEqual([
      [1, 1],
      [1, 3],
      [1, 4],
    ]);
    expect([at('l'), at('m')]).toEqual([
      [2, 0],
      [2, 1],
    ]);
    // The hole at the end of row 1 takes the first skipped folder; the others follow the last group.
    expect([at('x'), at('y'), at('z')]).toEqual([
      [1, 5],
      [2, 2],
      [2, 3],
    ]);
    expect(rows).toBe(3);
  });

  it('never splits a group that fits in a row', () => {
    const { places, rows } = packTiles(
      [
        ['a', 'b', 'c'],
        ['d', 'e'],
      ],
      ['s'],
      4,
    );
    expect(places.get('d')).toEqual({ row: 1, col: 0 });
    expect(places.get('s')).toEqual({ row: 0, col: 3 });
    expect(rows).toBe(2);
  });

  it('fits as many columns as the width holds', () => {
    expect(columnsFor(1081, 140, 12)).toBe(7);
    expect(columnsFor(100, 140, 12)).toBe(1);
    expect(columnsFor(0, 140, 12)).toBe(1);
  });
});

describe('the envelope and the thread', () => {
  it('draws round corners', () => {
    expect(
      roundedPath(
        [
          [0, 0],
          [10, 0],
          [10, 10],
          [0, 10],
        ],
        2,
      ),
    ).toBe('M2,0 L8,0 Q10,0 10,2 L10,8 Q10,10 8,10 L2,10 Q0,10 0,8 L0,2 Q0,0 2,0 Z');
    expect(
      roundedPath(
        [
          [0, 0],
          [10, 0],
          [10, 10],
        ],
        2,
        false,
      ),
    ).toBe('M0,0 L8,0 Q10,0 10,2 L10,10');
  });

  it('goes around a row; the thread leaves by the right side when the row reaches it', () => {
    const boxes = [
      { x: 18, y: 18, w: 100, h: 150 },
      { x: 130, y: 18, w: 100, h: 150 },
    ];
    const atEdge = envelopeOf(boxes, { pad: 6, radius: 16, right: 230 });
    expect(atEdge?.exit).toBe('right');
    expect(atEdge?.knob).toEqual({ x: 236, y: 93 });
    expect(atEdge?.tag).toEqual({ x: 12, y: 12 });
    expect(atEdge?.d.startsWith('M')).toBe(true);
    expect(atEdge?.d.endsWith('Z')).toBe(true);
    // Not at the right side: the thread leaves by the gap below.
    const inside = envelopeOf(boxes, { pad: 6, radius: 16, right: 400 });
    expect(inside?.exit).toBe('down');
    expect(inside?.knob).toEqual({ x: 214, y: 174 });
    expect(envelopeOf([], { pad: 6, radius: 16, right: 400 })).toBeNull();
  });

  it('goes around full rows and a last row from the left', () => {
    const box = (col: number, row: number) => ({
      x: 18 + col * 112,
      y: 18 + row * 162,
      w: 100,
      h: 150,
    });
    const boxes = [box(0, 0), box(1, 0), box(2, 0), box(0, 1)];
    expect(outlineOf(boxes, 6)).toEqual([
      [12, 12],
      [348, 12],
      [348, 174],
      [124, 174],
      [124, 336],
      [12, 336],
    ]);
    const env = envelopeOf(boxes, { pad: 6, radius: 16, right: 342 });
    expect(env?.exit).toBe('right');
    expect(env?.knob).toEqual({ x: 348, y: 93 });
  });

  it('runs the thread along a gap, down the gutter and into the plate', () => {
    expect(threadPath({ x: 0, y: 0 }, 20, { x: 40, y: 0 })).toBe('M0,0 L40,0');
    expect(threadPath({ x: 0, y: 0 }, 20, { x: 40, y: 30 }, 8)).toBe(
      'M0,0 L12,0 Q20,0 20,8 L20,22 Q20,30 28,30 L40,30',
    );
  });
});

describe('the dial of the compass', () => {
  it('puts the first IDE at the top and the others clockwise', () => {
    expect([0, 1, 2, 3].map((i) => angleOf(i, 4))).toEqual([0, 90, 180, 270]);
    expect(pointOn(0, 168, 260, 260)).toEqual({ x: 260, y: 92 });
    expect(pointOn(90, 168, 260, 260)).toEqual({ x: 428, y: 260 });
    expect(pointOn(180, 168, 260, 260)).toEqual({ x: 260, y: 428 });
    expect(pointOn(270, 168, 260, 260)).toEqual({ x: 92, y: 260 });
  });

  it('turns the needle the way of the key, and the short way for the pointer', () => {
    expect(turnTo(270, 0, 1)).toBe(360);
    expect(turnTo(0, 270, -1)).toBe(-90);
    expect(turnTo(-90, 180, 1)).toBe(180);
    expect(turnTo(0, 90, 0)).toBe(90);
    expect(turnTo(0, 270, 0)).toBe(-90);
    // At the target already: no turn.
    expect(turnTo(360, 0, 1)).toBe(360);
    expect(turnTo(90, 90, -1)).toBe(90);
  });

  it('steps to the next IDE, and from Moss Home to the first or the last one', () => {
    expect(stepIndex(1, 1, 4)).toBe(2);
    expect(stepIndex(3, 1, 4)).toBe(0);
    expect(stepIndex(0, -1, 4)).toBe(3);
    expect(stepIndex(-1, 1, 4)).toBe(0);
    expect(stepIndex(-1, -1, 4)).toBe(3);
  });

  it('knows when the file in front comes with you', () => {
    const file = (path: string) => ({ path, binary: false, error: null });
    expect(comesWith(file('api/auth.ts'), 'workbench')).toBe(true);
    expect(comesWith(file('api/auth.ts'), 'science')).toBe(true);
    expect(comesWith(file('api/auth.ts'), 'notebook')).toBe(false);
    expect(comesWith(file('notebooks/ledger.ipynb'), 'notebook')).toBe(true);
    expect(comesWith(file('notebooks/ledger.ipynb'), 'workbench')).toBe(false);
    expect(comesWith({ path: 'a.png', binary: true, error: null }, 'workbench')).toBe(false);
    expect(comesWith({ path: 'a.ts', binary: false, error: 'gone' }, 'workbench')).toBe(false);
    expect(comesWith(null, 'workbench')).toBe(false);
  });
});
