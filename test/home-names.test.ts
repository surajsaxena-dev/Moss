/**
 * Moss Home with files and folders whose names an object has too
 * ("constructor", "toString", "__proto__", "hasOwnProperty"): Home keeps
 * them in Maps, never in a plain object, so each one is a file like any
 * other. And the tools of Home stand in one row, whatever their number,
 * with the IDEs of each one in words that fit under its name.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TOOLS } from '../src/moss/thread/art.tsx';
import { idesInWords } from '../src/moss/thread/HomeParts.tsx';
import {
  buildRows,
  type FileLog,
  rootLogsOf,
  rootWeeksOf,
  shapeOf,
  WEEK_MS,
  whatOf,
} from '../src/moss/thread/homeModel.ts';

const NAMES = ['constructor', 'toString', '__proto__', 'hasOwnProperty'];
/** The end of the last week: noon on Saturday 17 October 2026, in the time of this computer. */
const end = new Date(2026, 9, 17, 12).getTime();
const at = (weeksBack: number) => new Date(end - weeksBack * WEEK_MS - 24 * 3600_000).toISOString();
const logOf = (name: string, weeksBack: number): FileLog => ({
  commits: [{ hash: name, date: at(weeksBack) }],
  full: true,
});

describe('files and folders named as the keys of an object', () => {
  it('reads the log of each file into a Map, and leaves out a file whose log fails', async () => {
    const asked: string[] = [];
    const logs = await rootLogsOf(
      [...NAMES, 'app.py'],
      async (path) => {
        asked.push(path);
        if (path === 'constructor') throw new Error('no log');
        if (path === 'hasOwnProperty') return null;
        return [{ hash: path, date: at(path === '__proto__' ? 0 : 1) }];
      },
      50,
    );
    expect(asked).toEqual([...NAMES, 'app.py']);
    expect([...logs.keys()]).toEqual(['toString', '__proto__', 'app.py']);
    expect(logs.get('constructor')).toBeUndefined();
    expect(logs.get('hasOwnProperty')).toBeUndefined();
    expect(logs.get('__proto__')).toEqual(logOf('__proto__', 0));
    expect(Object.getPrototypeOf(logs)).toBe(Map.prototype);
  });

  it('knows the weeks of each such file, and not those of a file whose log it did not read', () => {
    const logs = new Map([
      ['toString', logOf('toString', 1)],
      ['__proto__', logOf('__proto__', 0)],
      ['hasOwnProperty', logOf('hasOwnProperty', 2)],
    ]);
    const weeks = rootWeeksOf(logs, NAMES, end, 3);
    // "constructor" has no log: the row of all the files does not know its weeks.
    expect(weeks.all).toBeNull();
    expect(weeks.each.get('constructor')).toBeUndefined();
    expect(weeks.each.get('__proto__')).toEqual([0, 0, 1]);
    expect(weeks.each.get('toString')).toEqual([0, 1, 0]);
    expect(weeks.each.get('hasOwnProperty')).toEqual([1, 0, 0]);
    const full = rootWeeksOf(new Map([...logs, ['constructor', logOf('c', 0)]]), NAMES, end, 3);
    expect(full.all).toEqual([1, 1, 2]);
  });

  it('builds a row for each file and each folder with such a name', () => {
    const files = [...NAMES, 'app.py'];
    const logs = new Map(NAMES.slice(1).map((n, i) => [n, logOf(n, i)] as const));
    const { groups, oneByOne, skipped } = buildRows({
      districts: [
        { name: '', files: 5, bytes: 50 },
        { name: 'valueOf', files: 2, bytes: 20 },
        { name: 'isPrototypeOf', files: 1, bytes: 10 },
      ],
      paths: [...files, 'valueOf/a.py', 'valueOf/b.py', 'isPrototypeOf/c.py'],
      rootFiles: files.map((name) => ({ name, size: 10 })),
      rootDirs: ['valueOf', 'isPrototypeOf'],
      activity: { weeks: 3, folders: [{ name: 'valueOf', counts: [0, 2, 0] }] },
      rootWeeks: rootWeeksOf(logs, files, end, 3),
      best: 'atman',
      parts: [],
    });
    expect(oneByOne).toBe(true);
    expect(skipped).toEqual([]);
    const rows = groups[0]?.rows ?? [];
    expect(rows.map((r) => r.name)).toEqual([
      'app.py',
      '__proto__',
      'constructor',
      'hasOwnProperty',
      'toString',
      'valueOf/',
      'isPrototypeOf/',
    ]);
    const row = (name: string) => rows.find((r) => r.name === name);
    // A file whose log Moss did not read: its weeks are not known (never a function of Object).
    expect(row('constructor')).toMatchObject({ kind: 'file', what: 'A file', weeks: null });
    expect(row('app.py')?.weeks).toBeNull();
    expect(row('toString')?.weeks).toEqual([0, 0, 1]);
    expect(row('__proto__')?.weeks).toEqual([0, 1, 0]);
    expect(row('hasOwnProperty')?.weeks).toEqual([1, 0, 0]);
    expect(row('valueOf/')).toMatchObject({ what: 'Python', weeks: [0, 2, 0] });
    expect(row('isPrototypeOf/')?.weeks).toEqual([0, 0, 0]);
  });

  it('finds the shape of code in folders with such names', () => {
    expect(whatOf(NAMES)).toBe('Other files');
    const shape = shapeOf(
      [...NAMES.map((n) => `${n}/main.py`), '__proto__/train.ipynb', 'toString/App.java'],
      'atman',
    );
    expect(shape.main).toMatchObject({ family: 'python', lang: 'Python' });
    expect(shape.code).toBe(6);
    expect(shape.notebooks).toEqual(['__proto__/train.ipynb']);
    expect(shape.parts).toEqual([]);
  });
});

describe('the tools of Home', () => {
  it('names the IDEs of each tool in words that fit the line under its name', () => {
    expect(idesInWords(['soul'])).toBe('Soul');
    expect(idesInWords(['soul', 'gusto'])).toBe('Soul · Gusto');
    expect(idesInWords(['gusto', 'soul', 'atman'])).toBe('all but Zeal');
    expect(idesInWords(['soul', 'atman', 'zeal', 'gusto'])).toBe('all IDEs');
    // The words of a label or a title.
    expect(idesInWords(['soul', 'gusto'], true)).toBe('Soul, Gusto');
    expect(idesInWords(['gusto', 'soul', 'atman'], true)).toBe('all IDEs but Zeal');
    // The longest words under a tile: 12 letters, as "Soul · Gusto".
    expect(Math.max(...TOOLS.map((t) => idesInWords(t.ides).length))).toBeLessThanOrEqual(12);
  });

  it('keeps the tools in one row, whatever their number: a tile never wraps under the status line', () => {
    const css = readFileSync(
      new URL('../src/styles/moss-threadwork-home.css', import.meta.url),
      'utf8',
    );
    const rules = [...css.matchAll(/\.tw-home-tools\s*\{([^}]*)\}/g)].map((m) => m[1] ?? '');
    expect(rules.length).toBeGreaterThan(0);
    expect(rules[0]).toMatch(/grid-auto-flow:\s*column;/);
    expect(rules[0]).toMatch(/grid-auto-columns:\s*minmax\(0,\s*1fr\);/);
    expect(rules[0]).toMatch(/grid-template-rows:\s*minmax\(0,\s*1fr\);/);
    // No rule gives the row a number of columns: the ninth tool would wrap.
    for (const rule of rules) expect(rule).not.toMatch(/grid-template-columns/);
    expect(TOOLS.length).toBeGreaterThan(8);
  });
});
