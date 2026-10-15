/**
 * P5b pure parts of Moss: the cells of a script (Atman), the ANSI colors of
 * the console, and the fuzzy match of Go to File and the palette.
 */
import { describe, expect, it } from 'vitest';
import { ansiSpans, plain } from '../src/moss/ansi.ts';
import { cellAt, cellMarks, isCellMark } from '../src/moss/cells.ts';
import { fuzzyFilter, fuzzyScore } from '../src/moss/fuzzy.ts';

describe('cells of a script', () => {
  const text = ['import os', '# %% Load', 'x = 1', 'y = 2', '', '#%%', 'print(x + y)', ''].join(
    '\n',
  );

  it('finds the marks of Spyder', () => {
    expect(isCellMark('# %% A title')).toBe(true);
    expect(isCellMark('#%%')).toBe(true);
    expect(isCellMark('# In[3]:')).toBe(true);
    expect(isCellMark('  # <codecell>')).toBe(true);
    expect(isCellMark('# a comment')).toBe(false);
    expect(isCellMark('x = 1  # %%')).toBe(false);
    expect(cellMarks(text)).toEqual([10, 33]);
  });

  it('gives the cell at a place, without its mark line', () => {
    const second = cellAt(text, text.indexOf('y = 2'));
    expect(second.code).toBe('x = 1\ny = 2');
    expect(text.slice(second.next, second.next + 3)).toBe('#%%');
    expect(cellAt(text, 0).code).toBe('import os');
    const last = cellAt(text, text.length);
    expect(last.code).toBe('print(x + y)');
    expect(last.next).toBe(text.length);
    // With no mark, the whole text is one cell.
    expect(cellAt('a = 1\nb = 2', 3).code).toBe('a = 1\nb = 2');
  });
});

describe('ANSI colors', () => {
  it('reads the basic colors, bold and the reset', () => {
    const spans = ansiSpans('\u001b[31mError\u001b[0m: \u001b[1;32mok\u001b[39m done');
    expect(spans).toEqual([
      { text: 'Error', fg: 1, bg: null, bold: false },
      { text: ': ', fg: null, bg: null, bold: false },
      { text: 'ok', fg: 2, bg: null, bold: true },
      { text: ' done', fg: null, bg: null, bold: true },
    ]);
  });

  it('skips 256 colors, true colors and other codes', () => {
    expect(ansiSpans('\u001b[38;5;208mA\u001b[38;2;1;2;3mB\u001b[2KC')).toEqual([
      { text: 'ABC', fg: null, bg: null, bold: false },
    ]);
    expect(plain('\u001b]0;title\u0007\u001b[94mtext\u001b[0m')).toBe('text');
  });
});

describe('fuzzy match', () => {
  it('needs the letters in order and likes file names and word starts', () => {
    expect(fuzzyScore('pay', 'api/payments.ts')).not.toBeNull();
    expect(fuzzyScore('yap', 'api/payments.ts')).toBeNull();
    const files = [
      'web/src/api.ts',
      'api/payments.ts',
      'db/migrations/001_payments.sql',
      'worker/emails.ts',
    ];
    expect(fuzzyFilter('payts', files, (f) => f)).toEqual([
      'api/payments.ts',
      'db/migrations/001_payments.sql',
    ]);
    expect(fuzzyFilter('pay', files, (f) => f)[0]).toBe('api/payments.ts');
    expect(fuzzyFilter('', files, (f) => f)).toHaveLength(4);
  });
});
