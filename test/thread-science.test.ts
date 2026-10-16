/**
 * The pure parts of Threadwork for Atman and Zeal (thread/sci.ts and
 * thread/nb.ts): the tags of the types, the name of a kernel, the cell of a
 * run and the line that sets a value, the strips of tables, the contents of
 * a notebook, the links of its values, the Loom and the plan of the threads.
 */
import { describe, expect, it } from 'vitest';
import { threadsOf } from '../src/moss/notebook/threads.ts';
import {
  arcPlan,
  cellSummary,
  contentsOf,
  importsOf,
  linksOf,
  loomValues,
} from '../src/moss/thread/nb.ts';
import {
  assignLineOf,
  cellLinesOf,
  isSidePane,
  isTable,
  kernelLabel,
  runsText,
  stripOf,
  typeTag,
  valuesText,
} from '../src/moss/thread/sci.ts';

describe('the values of Atman', () => {
  it('gives short tags to the types', () => {
    expect(typeTag('DataFrame')).toBe('frame');
    expect(typeTag('Series')).toBe('series');
    expect(typeTag('ndarray')).toBe('array');
    expect(typeTag('DatetimeIndex')).toBe('index');
    expect(typeTag('Timestamp')).toBe('time');
    expect(typeTag('str')).toBe('text');
    expect(typeTag('int')).toBe('int');
    expect(typeTag('float64')).toBe('float64');
    expect(typeTag('SomeVeryLongClassName')).toBe('SomeVery…');
    expect(typeTag('')).toBe('value');
  });

  it('names a Python kernel by the version in its banner', () => {
    const banner = 'Python 3.13.3 (v3.13.3:6280bb5, Apr  8 2025) [Clang 15.0.0]\nIPython 9.4.0';
    expect(kernelLabel('Python 3 (ipykernel)', banner)).toBe('Python 3.13');
    expect(kernelLabel('Python 3 (ipykernel)', null)).toBe('Python 3 (ipykernel)');
    expect(kernelLabel('Julia 1.11', 'Python 3.13.3')).toBe('Julia 1.11');
  });

  it('finds the lines of the cell of a run by its title', () => {
    const lines = [
      '# %% Load the orders',
      'import numpy as np',
      '',
      '# %% Weekly totals',
      'weekly = np.cumsum(daily)',
      '# %%',
      'print(weekly)',
    ];
    expect(cellLinesOf(lines, 'Load the orders')).toEqual({ first: 0, last: 2 });
    expect(cellLinesOf(lines, 'Weekly totals')).toEqual({ first: 3, last: 4 });
    // A cell with no title is named by its line, as the river names it.
    expect(cellLinesOf(lines, 'Cell at line 6')).toEqual({ first: 5, last: 6 });
    expect(cellLinesOf(lines, 'Plot')).toBeNull();
  });

  it('finds the line of a cell that sets a value', () => {
    const lines = [
      '# %% Weekly totals',
      'weekly = np.cumsum(daily)',
      'growth = np.diff(weekly) / weekly[:-1]',
      'best, worst = int(np.argmax(growth)), 0',
      'for day in range(3):',
      '    total = day',
      'print(best)',
    ];
    expect(assignLineOf(lines, 'weekly', 1, 6)).toBe(1);
    expect(assignLineOf(lines, 'growth', 1, 6)).toBe(2);
    expect(assignLineOf(lines, 'worst', 1, 6)).toBe(3);
    expect(assignLineOf(lines, 'day', 1, 6)).toBe(4);
    expect(assignLineOf(lines, 'total', 1, 6)).toBe(5);
    // A use is not a place that sets it, and the lines outside the range do not count.
    expect(assignLineOf(lines, 'daily', 1, 6)).toBeNull();
    expect(assignLineOf(lines, 'weekly', 2, 6)).toBeNull();
  });

  it('makes a strip of the first rows of a table, each column on its own scale', () => {
    const rows = [
      [3, '10.5', 'x'],
      [6, '20.5', 'y'],
      [9, '30.5', 'z'],
      [0, '1,000', 'w'],
    ];
    const strip = stripOf(rows, 3, 6);
    expect(strip).toHaveLength(3);
    expect(strip[0]).toHaveLength(3);
    expect(strip[0]?.[0]).toBeCloseTo(3 / 9);
    expect(strip[2]?.[0]).toBe(1);
    // "1,000" is a number: the second column goes up to it.
    expect(strip[0]?.[1]).toBeCloseTo(0);
    expect(strip[2]?.[1]).toBeCloseTo((30.5 - 10.5) / (1000 - 10.5));
    // Text has no level.
    expect(strip[1]?.[2]).toBeNull();
    // One value in a column: the middle.
    expect(stripOf([[5], ['5']])).toEqual([[0.5], [0.5]]);
    expect(stripOf([])).toEqual([]);
  });

  it('knows the tables: a frame, or an array of two sides', () => {
    expect(isTable('DataFrame', '1204 x 6')).toBe(true);
    expect(isTable('ndarray', '5 x 4')).toBe(true);
    expect(isTable('ndarray', '13')).toBe(false);
    expect(isTable('list', '3 x 4')).toBe(false);
  });

  it('counts in words, and knows the panes of the right column', () => {
    expect(runsText(1)).toBe('1 run');
    expect(runsText(8)).toBe('8 runs');
    expect(valuesText(1)).toBe('1 value');
    expect(valuesText(5)).toBe('5 values');
    expect(isSidePane('files')).toBe(true);
    expect(isSidePane('plots')).toBe(false);
    expect(isSidePane('help')).toBe(false);
  });
});

/** The cells of a small notebook: text, then three code cells. */
const cells = [
  { id: 't', type: 'markdown', source: '# Ledger\nWeekly orders of the shop.' },
  { id: 'h1', type: 'markdown', source: '## Load the orders' },
  {
    id: 'c1',
    type: 'code',
    source: 'import numpy as np\nrows = np.array([3, 5, 2])\ntotal = rows.sum()',
  },
  { id: 'h2', type: 'markdown', source: '## Weekly totals' },
  { id: 'c2', type: 'code', source: 'weekly = np.cumsum(rows)' },
  { id: 'h3', type: 'markdown', source: '## Best week' },
  { id: 'c3', type: 'code', source: 'best = weekly.argmax()\nshare = best / total' },
];
const code = cells.filter((c) => c.type === 'code');

describe('the threads of Zeal', () => {
  it('lists the headings, the section in front and the sections with old values', () => {
    const items = contentsOf(cells, 'c2', new Set(['c3']));
    expect(items.map((h) => h.text)).toEqual([
      'Ledger',
      'Load the orders',
      'Weekly totals',
      'Best week',
    ]);
    expect(items.map((h) => h.level)).toEqual([1, 2, 2, 2]);
    expect(items.filter((h) => h.front).map((h) => h.text)).toEqual(['Weekly totals']);
    expect(items.filter((h) => h.old).map((h) => h.text)).toEqual(['Best week']);
    expect(contentsOf(cells, null, new Set()).some((h) => h.front)).toBe(false);
  });

  it('reads the names of imports', () => {
    expect([...importsOf('import numpy as np\nfrom os import path, sep as s\nimport a.b')]).toEqual(
      ['np', 'path', 's', 'a'],
    );
  });

  it('links each value from the cell that sets it to the cells that use it, with no modules', () => {
    const ran = (id: string, at: number) => ({
      id,
      code: code.find((c) => c.id === id)?.source ?? '',
      ranAt: at,
      edited: false,
    });
    // Cell 2 ran again after cell 3: cell 3 has an old value of weekly.
    const threads = threadsOf([ran('c1', 1), ran('c2', 5), ran('c3', 3)]);
    const links = linksOf(code, threads);
    expect(links).toEqual([
      { name: 'rows', from: 'c1', to: 'c2', soft: false },
      { name: 'weekly', from: 'c2', to: 'c3', soft: true },
      { name: 'total', from: 'c1', to: 'c3', soft: false },
    ]);
    const values = loomValues(code, threads, links);
    expect(values.map((v) => [v.name, v.cell, v.readers, v.old])).toEqual([
      ['rows', 1, [2], false],
      ['total', 1, [3], false],
      ['weekly', 2, [3], false],
      ['best', 3, [], true],
      ['share', 3, [], true],
    ]);
  });

  it('plans the threads of the margin: ports on each cell, and longer threads further out', () => {
    const arcs = arcPlan(
      ['c1', 'c2', 'c3'],
      [
        { name: 'rows', from: 'c1', to: 'c2', soft: false },
        { name: 'weekly', from: 'c2', to: 'c3', soft: true },
        { name: 'total', from: 'c1', to: 'c3', soft: false },
        { name: 'np', from: 'c1', to: 'c2', soft: false },
      ],
    );
    const by = Object.fromEntries(arcs.map((a) => [a.id, a]));
    // One thread for each pair of cells, with all its names.
    expect(arcs).toHaveLength(3);
    expect(by['c1>c2']?.names).toEqual(['rows', 'np']);
    expect(by['c2>c3']?.soft).toBe(true);
    // The thread over two cells goes around the two short ones.
    expect(by['c1>c2']?.lane).toBe(1);
    expect(by['c2>c3']?.lane).toBe(1);
    expect(by['c1>c3']?.lane).toBe(2);
    // On cell 1 the outer thread leaves first; on cell 3 the inner thread comes in first.
    expect(by['c1>c3']?.outPort).toBe(0);
    expect(by['c1>c2']?.outPort).toBe(1);
    expect(by['c2>c3']?.inPort).toBe(0);
    expect(by['c1>c3']?.inPort).toBe(1);
    // On cell 2 the thread that comes in is above the thread that goes out.
    expect(by['c1>c2']?.inPort).toBe(0);
    expect(by['c2>c3']?.outPort).toBe(1);
  });

  it('counts the code cells and the old ones', () => {
    expect(cellSummary(3, 1)).toBe('3 code cells · 1 old');
    expect(cellSummary(1, 0)).toBe('1 code cell');
  });
});
