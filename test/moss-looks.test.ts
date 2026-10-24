/**
 * The looks and the themes of Moss, the fit of the IDEs, the line diff and
 * the threads of a notebook.
 *
 * - Each text color of each theme has a contrast of 4.5:1 or more on the
 *   editor (WCAG AA). The line numbers have 3:1 or more.
 * - Each IDE starts with a look of its own family.
 */
import { describe, expect, it } from 'vitest';
import { repoFit } from '../src/moss/fit.ts';
import { familyOf, fitOfPath, fitOfText, IDES } from '../src/moss/ides.ts';
import { lineDiff } from '../src/moss/linediff.ts';
import { cleanPrefs, isLook, LOOKS, lookDefaults, lookFits, looksOf } from '../src/moss/looks.ts';
import { threadsOf } from '../src/moss/notebook/threads.ts';
import {
  IDE_THEMES,
  NAMED_THEME_IDS,
  THEME_IDS,
  THREAD_HUES,
  THREAD_THEME_IDS,
  themesFor,
  threadTheme,
} from '../src/moss/themes.ts';

/** The relative luminance of a color "#rrggbb" (WCAG 2). */
function luminance(hex: string): number {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(hex);
  if (!m) throw new Error(`Not a hex color: ${hex}`);
  const [r, g, b] = [m[1], m[2], m[3]].map((x) => {
    const c = Number.parseInt(x as string, 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
}

const isHex = (c: string) => /^#[0-9a-f]{6}$/i.test(c);

describe('the themes of Moss', () => {
  it('has a Dark and a Pastel for each hue of Threadwork, and eight named themes', () => {
    expect(THREAD_THEME_IDS).toHaveLength(THREAD_HUES.length * 2);
    expect(NAMED_THEME_IDS).toHaveLength(8);
    expect(THEME_IDS).toHaveLength(THREAD_THEME_IDS.length + NAMED_THEME_IDS.length);
    // Each theme has its own idea.
    const ideas = new Set(THEME_IDS.map((id) => IDE_THEMES[id].idea));
    expect(ideas.size).toBe(THEME_IDS.length);
    // Dark is dark and Pastel is light, in the hue of its IDE.
    for (const hue of THREAD_HUES) {
      expect(IDE_THEMES[threadTheme(hue, 'dark')].dark).toBe(true);
      expect(IDE_THEMES[threadTheme(hue, 'pastel')].dark).toBe(false);
    }
    expect(threadTheme('soul', 'pastel')).toBe('soul-pastel');
    // An IDE with no hue of its own takes the hue of Moss Home.
    expect(threadTheme('r-studio', 'dark')).toBe('home-dark');
    // The theme list of an IDE: its own Dark and Pastel, then the named themes.
    expect(themesFor('zeal').slice(0, 3)).toEqual(['zeal-dark', 'zeal-pastel', 'grove']);
  });

  for (const id of THEME_IDS) {
    it(`${id}: each text color has a contrast of 4.5:1 or more on the editor`, () => {
      const p = IDE_THEMES[id].editor;
      const bg = p.bg;
      expect(isHex(bg)).toBe(true);
      expect(contrast(p.ink, bg)).toBeGreaterThanOrEqual(4.5);
      const s = p.syntax;
      const texts: Array<[string, string]> = [
        ['keyword', s.keyword],
        ['control', s.control],
        ['string', s.string],
        ['number', s.number],
        ['literal', s.literal],
        ['fn', s.fn],
        ['definition', s.definition],
        ['type', s.type],
        ['variable', s.variable],
        ['builtin', s.builtin],
        ['property', s.property],
        ['comment', s.comment],
      ];
      for (const [name, color] of texts) {
        if (!isHex(color)) continue;
        expect(contrast(color, bg), `${id} ${name} ${color} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
      // The line numbers are quiet, but readable.
      if (isHex(p.gutterInk) && isHex(p.gutter))
        expect(contrast(p.gutterInk, p.gutter)).toBeGreaterThanOrEqual(3);
    });
  }
});

describe('the chrome of the Threadwork themes', () => {
  // Small text of the parts around the editor: the third ink and the colors of a state.
  for (const hue of THREAD_HUES)
    for (const mode of ['dark', 'pastel'] as const) {
      const id = threadTheme(hue, mode);
      it(`${id}: small text has a contrast of 4.5:1 or more on the panels`, () => {
        const c = IDE_THEMES[id].chrome;
        for (const bg of [c.surface, c.raised, c.raised2])
          for (const [name, color] of [
            ['ink3', c.ink3],
            ['ok', c.ok],
            ['warn', c.warn],
            ['err', c.err],
          ] as const)
            expect(contrast(color, bg), `${id} ${name} ${color} on ${bg}`).toBeGreaterThanOrEqual(
              4.5,
            );
      });
    }
});

describe('the looks of Moss', () => {
  it('has Threadwork first, then three looks for code and three for notebooks', () => {
    expect(looksOf('code').map((l) => l.id)).toEqual([
      'threadwork',
      'tide',
      'strata',
      'constellation',
    ]);
    expect(looksOf('notebook').map((l) => l.id)).toEqual(['threadwork', 'folio', 'loom', 'lens']);
    expect(LOOKS.every((l) => isLook(l.id))).toBe(true);
    expect(isLook('aurora')).toBe(false);
  });

  it('starts each IDE in Threadwork, a look of its own family', () => {
    for (const def of IDES) {
      expect(def.look, def.id).toBe('threadwork');
      expect(lookFits(def.look, familyOf(def.engine)), def.id).toBe(true);
    }
    expect(lookFits('tide', 'notebook')).toBe(false);
    expect(lookFits('loom', 'code')).toBe(false);
  });

  it('keeps only known settings of a look', () => {
    expect(cleanPrefs({ keepControls: true, nonsense: 1, orbit: 'yes' })).toEqual({
      keepControls: true,
    });
    expect(cleanPrefs(null)).toEqual({});
    for (const l of LOOKS) expect(typeof lookDefaults(l.id)).toBe('object');
  });
});

describe('the IDE that fits', () => {
  it('fits a file by its name and a Python file by its text', () => {
    expect(fitOfPath('notebooks/weekly.ipynb')).toBe('zeal');
    expect(fitOfPath('src/main/java/App.java')).toBe('gusto');
    expect(fitOfPath('build.gradle.kts')).toBe('gusto');
    expect(fitOfPath('pom.xml')).toBe('gusto');
    expect(fitOfPath('api/server.ts')).toBeNull();
    expect(fitOfText('analysis.py', 'import pandas as pd\n')).toBe('atman');
    expect(fitOfText('cells.py', '# %% A cell\nx = 1\n')).toBe('atman');
    expect(fitOfText('server.py', 'from flask import Flask\n')).toBeNull();
    expect(fitOfText('notes.md', 'import pandas')).toBeNull();
  });

  it('finds the best IDE for a repo from its files', () => {
    expect(repoFit(['a.ipynb', 'b.ipynb', 'c.ipynb', 'util.py']).best).toBe('zeal');
    expect(
      repoFit(['pom.xml', 'src/main/java/A.java', 'src/main/java/B.java', 'README.md']).best,
    ).toBe('gusto');
    expect(repoFit(['package.json', 'src/a.ts', 'src/b.ts']).best).toBe('soul');
    // Build output and dependencies do not count.
    expect(
      repoFit(['package.json', 'src/a.ts', ...Array(9).fill('node_modules/x/a.java')]).best,
    ).toBe('soul');
  });
});

describe('the line diff', () => {
  it('finds the lines that each text does not have', () => {
    expect(lineDiff('a\nb\nc', 'a\nB\nc')).toEqual({ removed: [2], added: [2] });
    expect(lineDiff('a\nb', 'a\nb\nc')).toEqual({ removed: [], added: [3] });
    expect(lineDiff('a\nb\nc', 'c')).toEqual({ removed: [1, 2], added: [] });
    expect(lineDiff('same', 'same')).toEqual({ removed: [], added: [] });
  });
});

describe('the threads of a notebook', () => {
  it('links the cells that read a value to the cell that writes it, and finds old values', () => {
    const t = threadsOf([
      { id: 'a', code: 'path = "orders.csv"', ranAt: 1, edited: false },
      { id: 'b', code: 'import pandas as pd\norders = pd.read_csv(path)', ranAt: 2, edited: false },
      { id: 'c', code: 'total = orders.total.sum()', ranAt: 3, edited: false },
    ]);
    expect(t.io.get('b')?.reads).toEqual(['path']);
    expect(t.values.get('orders')).toEqual({ writers: ['b'], readers: ['c'] });
    expect(t.stale.size).toBe(0);
    // Cell b ran again after cell c: the value of c is old now.
    const later = threadsOf([
      { id: 'a', code: 'path = "orders.csv"', ranAt: 1, edited: false },
      { id: 'b', code: 'orders = load(path)', ranAt: 9, edited: false },
      { id: 'c', code: 'total = orders.total.sum()', ranAt: 3, edited: false },
    ]);
    expect(later.stale.get('c')).toEqual(['orders']);
  });
});
