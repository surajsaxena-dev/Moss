/**
 * Zeal, the notebook IDE of Moss: the notebook model (nbformat 4), the
 * outputs of the kernel, the scripts with "# %%" cells and the keys of the
 * command mode.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Output } from '../src/moss/jupyter.ts';
import { commandKey, KEY_HELP, type KeyInput } from '../src/moss/notebook/keys.ts';
import {
  appendStream,
  applyOutput,
  attachmentUrls,
  changeType,
  clearOutputs,
  copyCells,
  deleteCells,
  fromScript,
  insertCell,
  kernelName,
  mergeCells,
  moveCells,
  type NbCell,
  type NbCellType,
  type Notebook,
  NotebookError,
  nbLanguage,
  newNotebook,
  parseNotebook,
  pasteCells,
  restoreCells,
  serializeNotebook,
  setSource,
  splitCell,
  splitLines,
  stats,
  streamView,
  toScript,
  updateDisplay,
} from '../src/moss/notebook/model.ts';

/** A notebook that the nbformat writer wrote (sorted keys, an indent of 1). */
const FIXTURE = readFileSync(new URL('./fixtures/ledger.ipynb', import.meta.url), 'utf8');

const ID = /^[a-z0-9]{8}$/;

/** A notebook with the cells c0, c1, ...: a source that starts with "#" is Markdown. */
function nbOf(...sources: string[]): Notebook {
  return {
    cells: sources.map((source, i) => ({
      id: `c${i}`,
      type: source.startsWith('#') ? 'markdown' : 'code',
      source,
      outputs: [],
      count: null,
      metadata: {},
    })),
    metadata: {},
    nbformat: 4,
    nbformatMinor: 5,
  };
}

const ids = (nb: Notebook) => nb.cells.map((c) => c.id);
const sources = (nb: Notebook) => nb.cells.map((c) => c.source);
const cellOf = (nb: Notebook, id: string) => nb.cells.find((c) => c.id === id) as NbCell;

const withOutput = (nb: Notebook, id: string, text: string, count = 1): Notebook => ({
  ...nb,
  cells: nb.cells.map((c) =>
    c.id === id ? { ...c, count, outputs: [{ output_type: 'stream', name: 'stdout', text }] } : c,
  ),
});

describe('the file of a notebook', () => {
  it('writes a file of the Jupyter tools back with the same bytes', () => {
    const nb = parseNotebook(FIXTURE);
    expect(serializeNotebook(nb)).toBe(FIXTURE);
    // A second round gives the same bytes too.
    expect(serializeNotebook(parseNotebook(serializeNotebook(nb)))).toBe(FIXTURE);
  });

  it('holds each text as one string in memory', () => {
    const nb = parseNotebook(FIXTURE);
    expect(nb.nbformat).toBe(4);
    expect(nb.nbformatMinor).toBe(5);
    expect(ids(nb)).toEqual([
      'intro001',
      'params01',
      'load0001',
      'table001',
      'plot0001',
      'crash001',
      'summary1',
      'raw00001',
      'empty001',
      'helper01',
    ]);
    expect(nb.cells.map((c) => c.type)).toEqual([
      'markdown',
      'code',
      'code',
      'code',
      'code',
      'code',
      'code',
      'raw',
      'code',
      'code',
    ]);
    const [intro, params, load, table, plot, crash, summary, raw, empty, helper] = nb.cells;
    expect(intro?.source).toContain('\n\n![chart](attachment:chart.png)\n');
    expect(intro?.source.endsWith('📈')).toBe(true);
    const files = intro?.attachments as Record<string, Record<string, unknown>>;
    const png = files['chart.png']?.['image/png'];
    expect(typeof png).toBe('string');
    expect(png).toMatch(/^iVBOR[\w+/=]+\n$/);
    expect(params).toMatchObject({ count: 1, metadata: { tags: ['parameters'] }, outputs: [] });
    expect(load?.outputs).toEqual([
      { output_type: 'stream', name: 'stdout', text: 'Loading 120 rows\n' },
      {
        output_type: 'stream',
        name: 'stderr',
        text: '  0%|          | 0/3 [00:00<?, ?it/s]\r100%|##########| 3/3 [00:00<00:00, 3000.00it/s]\n',
      },
    ]);
    expect(table?.outputs[0]).toMatchObject({
      output_type: 'execute_result',
      execution_count: 3,
      data: { 'text/plain': '      total\nweek       \n1     120.5\n2      98.0' },
    });
    const image = plot?.outputs[0];
    expect(image?.output_type).toBe('display_data');
    if (image?.output_type === 'display_data') {
      expect(image.data['image/png']).toBe(png);
      expect(image.metadata).toEqual({ 'image/png': { height: 413, width: 547 } });
    }
    expect(crash?.outputs[0]).toMatchObject({
      output_type: 'error',
      ename: 'ZeroDivisionError',
      evalue: 'division by zero',
    });
    expect(summary?.outputs[0]).toMatchObject({
      data: { 'application/json': { eps: 0.00001, mean: 2, total: 218.5, weeks: [1, 2] } },
    });
    expect(raw?.metadata).toEqual({ raw_mimetype: 'text/markdown' });
    expect(empty).toMatchObject({ source: '', count: null, outputs: [] });
    expect(helper?.source.endsWith(')\n')).toBe(true);
  });

  it('keeps the numbers of the outputs that do not change', () => {
    const nb = setSource(parseNotebook(FIXTURE), 'params01', 'path = "data/june.csv"');
    const text = serializeNotebook(nb);
    expect(text).toContain('"eps": 1e-05,');
    expect(text).toContain('"mean": 2.0,');
    expect(text).toContain('    "path = \\"data/june.csv\\""\n');
    expect(parseNotebook(text).cells[1]?.source).toBe('path = "data/june.csv"');
  });

  it('splits the texts into lines as Python does', () => {
    expect(splitLines('')).toEqual([]);
    expect(splitLines('a')).toEqual(['a']);
    expect(splitLines('a\nb')).toEqual(['a\n', 'b']);
    expect(splitLines('a\nb\n')).toEqual(['a\n', 'b\n']);
    expect(splitLines('a\r\nb\rc\u2028d')).toEqual(['a\r\n', 'b\r', 'c\u2028', 'd']);
  });

  it('writes the lists of lines, the base64 data and the JSON data as the Jupyter tools do', () => {
    const nb: Notebook = {
      cells: [
        {
          id: 'abc',
          type: 'code',
          source: 'x\ny',
          count: 2,
          metadata: { trusted: true, tags: [] },
          outputs: [
            {
              output_type: 'display_data',
              data: {
                'image/png': 'AAAA\n',
                'image/svg+xml': '<svg>\n</svg>',
                'application/json': { a: [1, 2] },
                'text/plain': '',
              },
              metadata: {},
              displayId: 'd1',
            },
          ],
        },
      ],
      metadata: { signature: 'x', kernelspec: { name: 'python3' } },
      nbformat: 4,
      nbformatMinor: 5,
    };
    const text = serializeNotebook(nb);
    expect(JSON.parse(text)).toEqual({
      cells: [
        {
          cell_type: 'code',
          execution_count: 2,
          id: 'abc',
          metadata: { tags: [] },
          outputs: [
            {
              data: {
                'application/json': { a: [1, 2] },
                'image/png': 'AAAA\n',
                'image/svg+xml': ['<svg>\n', '</svg>'],
                'text/plain': [],
              },
              metadata: {},
              output_type: 'display_data',
            },
          ],
          source: ['x\n', 'y'],
        },
      ],
      metadata: { kernelspec: { name: 'python3' } },
      nbformat: 4,
      nbformat_minor: 5,
    });
    // The display id stays in memory only, and the keys come sorted.
    expect(text).not.toContain('displayId');
    expect(text.indexOf('"application/json"')).toBeLessThan(text.indexOf('"image/png"'));
    expect(text.endsWith('}\n')).toBe(true);
  });

  it('joins base64 data that comes as a list of lines', () => {
    const file = JSON.stringify({
      cells: [
        {
          cell_type: 'code',
          execution_count: null,
          id: 'img',
          metadata: {},
          outputs: [
            {
              output_type: 'display_data',
              data: { 'image/png': ['iVBO\n', 'Rw0K\n'], 'text/plain': ['<Figure>'] },
              metadata: {},
            },
          ],
          source: [],
        },
      ],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 5,
    });
    const out = parseNotebook(file).cells[0]?.outputs[0];
    expect(out).toMatchObject({ data: { 'image/png': 'iVBORw0K', 'text/plain': '<Figure>' } });
  });

  it('gives an id to each cell that has none, and moves the notebook to nbformat 4.5', () => {
    const file = JSON.stringify({
      cells: [
        { cell_type: 'code', execution_count: null, metadata: {}, outputs: [], source: ['x = 1'] },
        { cell_type: 'markdown', metadata: {}, source: '# Title' },
        { cell_type: 'raw', id: 'same', metadata: {}, source: 'a' },
        { cell_type: 'raw', id: 'same', metadata: {}, source: 'b' },
      ],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 4,
    });
    const nb = parseNotebook(file);
    expect(nb.nbformatMinor).toBe(5);
    const [a, b, c, d] = ids(nb);
    expect(a).toMatch(ID);
    expect(b).toMatch(ID);
    expect(c).toBe('same');
    expect(d).toMatch(ID);
    expect(new Set(ids(nb)).size).toBe(4);
    const again = JSON.parse(serializeNotebook(nb));
    expect(again.nbformat_minor).toBe(5);
    expect(again.cells.map((x: { id: string }) => x.id)).toEqual(ids(nb));
    // A notebook with ids keeps its minor version.
    expect(parseNotebook(FIXTURE).nbformatMinor).toBe(5);
  });

  it('opens nbformat 4 only', () => {
    const v3 = JSON.stringify({ metadata: {}, nbformat: 3, nbformat_minor: 0, worksheets: [] });
    expect(() => parseNotebook(v3)).toThrow(NotebookError);
    expect(() => parseNotebook(v3)).toThrow(
      'This notebook uses nbformat 3. Zeal opens nbformat 4.',
    );
    expect(() => parseNotebook('{"cells": []}')).toThrow(/no nbformat number/);
    expect(() => parseNotebook('{')).toThrow(/not valid JSON/);
    expect(() => parseNotebook('[1]')).toThrow(/not a notebook/);
    // A higher minor version opens too.
    const v49 = JSON.stringify({ cells: [], metadata: {}, nbformat: 4, nbformat_minor: 9 });
    expect(parseNotebook(v49).nbformatMinor).toBe(9);
    // A byte order mark does not stop the reader.
    expect(parseNotebook(`\ufeff${v49}`).cells).toEqual([]);
  });

  it('names the bad cell', () => {
    const file = (cell: unknown) =>
      JSON.stringify({
        cells: [{ cell_type: 'markdown', metadata: {}, source: 'ok' }, cell],
        metadata: {},
        nbformat: 4,
        nbformat_minor: 5,
      });
    const fail = (cell: unknown): NotebookError => {
      try {
        parseNotebook(file(cell));
      } catch (e) {
        return e as NotebookError;
      }
      throw new Error('no error');
    };
    const e = fail({ cell_type: 'code', metadata: {}, outputs: [], source: 42 });
    expect(e).toBeInstanceOf(NotebookError);
    expect(e.cellIndex).toBe(1);
    expect(e.message).toBe('Cell 2 is not valid: its source is not text.');
    expect(fail({ cell_type: 'image', source: '' }).message).toMatch(/cell_type/);
    expect(fail('cell').message).toMatch(/^Cell 2 /);
    expect(
      fail({ cell_type: 'code', source: '', outputs: [{ output_type: 'stream', text: 'x' }] })
        .message,
    ).toMatch(/stream/);
    expect(
      fail({ cell_type: 'code', source: '', outputs: [{ output_type: 'magic' }] }).message,
    ).toMatch(/output_type/);
    expect(fail({ cell_type: 'code', source: '', execution_count: 'one' }).cellIndex).toBe(1);
  });
});

describe('the cell operations', () => {
  it('inserts a cell with a new id and does not change the notebook before', () => {
    const nb = nbOf('a', 'b', 'c');
    const { nb: next, id } = insertCell(nb, 1, 'markdown', '# New');
    expect(id).toMatch(ID);
    expect(ids(next)).toEqual(['c0', id, 'c1', 'c2']);
    expect(cellOf(next, id)).toMatchObject({ type: 'markdown', source: '# New', outputs: [] });
    expect(ids(nb)).toEqual(['c0', 'c1', 'c2']);
    // The cells that do not change stay the same objects.
    expect(next.cells[0]).toBe(nb.cells[0]);
    expect(ids(insertCell(nb, 99, 'code').nb).at(-1)).toMatch(ID);
    expect(insertCell(nb, -4, 'raw').nb.cells[0]?.type).toBe('raw');
  });

  it('deletes cells and puts them back at their places', () => {
    const nb = nbOf('a', 'b', 'c', 'd', 'e');
    const { nb: next, removed } = deleteCells(nb, ['c3', 'c1']);
    expect(ids(next)).toEqual(['c0', 'c2', 'c4']);
    expect(removed.map((r) => [r.index, r.cell.id])).toEqual([
      [1, 'c1'],
      [3, 'c3'],
    ]);
    const back = restoreCells(next, removed);
    expect(ids(back)).toEqual(['c0', 'c1', 'c2', 'c3', 'c4']);
    expect(back.cells[1]).toBe(nb.cells[1]);
    // A delete of nothing gives the same notebook.
    expect(deleteCells(nb, ['nope']).nb).toBe(nb);
    // All the cells can go, and come back.
    const empty = deleteCells(nb, ids(nb));
    expect(empty.nb.cells).toEqual([]);
    expect(ids(restoreCells(empty.nb, empty.removed))).toEqual(ids(nb));
  });

  it('moves cells up and down, and keeps the gaps of a selection', () => {
    const nb = nbOf('a', 'b', 'c', 'd', 'e');
    expect(ids(moveCells(nb, ['c2'], -1))).toEqual(['c0', 'c2', 'c1', 'c3', 'c4']);
    expect(ids(moveCells(nb, ['c2'], 1))).toEqual(['c0', 'c1', 'c3', 'c2', 'c4']);
    expect(ids(moveCells(nb, ['c1', 'c2'], -1))).toEqual(['c1', 'c2', 'c0', 'c3', 'c4']);
    expect(ids(moveCells(nb, ['c1', 'c3'], 1))).toEqual(['c0', 'c2', 'c1', 'c4', 'c3']);
    expect(ids(moveCells(nb, ['c3'], -2))).toEqual(['c0', 'c3', 'c1', 'c2', 'c4']);
    // A cell at the top or the bottom stays.
    expect(moveCells(nb, ['c0'], -1)).toBe(nb);
    expect(moveCells(nb, ['c4'], 1)).toBe(nb);
    expect(ids(moveCells(nb, ['c0', 'c2'], -1))).toEqual(['c0', 'c2', 'c1', 'c3', 'c4']);
  });

  it('merges cells into the first one', () => {
    const nb = withOutput(nbOf('a = 1', 'b = 2', '# Note', 'c = 3'), 'c1', 'out\n', 4);
    const merged = mergeCells(nb, ['c1', 'c3']);
    expect(ids(merged)).toEqual(['c0', 'c1', 'c2']);
    expect(cellOf(merged, 'c1')).toMatchObject({
      type: 'code',
      source: 'b = 2\nc = 3',
      outputs: [],
      count: null,
    });
    expect(sources(mergeCells(nb, ['c2', 'c0']))).toEqual(['a = 1\n# Note', 'b = 2', 'c = 3']);
    expect(mergeCells(nb, ['c1'])).toBe(nb);
    expect(mergeCells(nb, [])).toBe(nb);
  });

  it('merges the attachments of Markdown cells', () => {
    const nb = nbOf('# A', '# B');
    nb.cells = nb.cells.map((c, i) => ({
      ...c,
      attachments: { [`f${i}.png`]: { 'image/png': 'x' } },
    }));
    expect(Object.keys(mergeCells(nb, ['c0', 'c1']).cells[0]?.attachments ?? {})).toEqual([
      'f0.png',
      'f1.png',
    ]);
  });

  it('splits a cell at an offset, and the outputs stay on the first part', () => {
    const nb = withOutput(nbOf('a = 1\nb = 2', 'c'), 'c0', '1\n');
    const next = splitCell(nb, 'c0', 6);
    expect(sources(next)).toEqual(['a = 1', 'b = 2', 'c']);
    expect(next.cells[0]).toMatchObject({ id: 'c0', count: 1 });
    expect(next.cells[0]?.outputs).toHaveLength(1);
    expect(next.cells[1]).toMatchObject({ type: 'code', outputs: [], count: null });
    expect(next.cells[1]?.id).toMatch(ID);
    // The newline at the split goes away, on both sides.
    expect(sources(splitCell(nb, 'c0', 5)).slice(0, 2)).toEqual(['a = 1', 'b = 2']);
    expect(sources(splitCell(nb, 'c0', 0)).slice(0, 2)).toEqual(['', 'a = 1\nb = 2']);
    expect(splitCell(nb, 'nope', 2)).toBe(nb);
  });

  it('changes the type of a cell', () => {
    const nb = withOutput(nbOf('x', '# T'), 'c0', 'x\n', 3);
    const md = changeType(nb, 'c0', 'markdown');
    expect(cellOf(md, 'c0')).toMatchObject({ type: 'markdown', outputs: [], count: null });
    expect(changeType(nb, 'c0', 'code')).toBe(nb);
    const files = { 'a.png': { 'image/png': 'x' } };
    const withFiles: Notebook = {
      ...nb,
      cells: nb.cells.map((c) => (c.id === 'c1' ? { ...c, attachments: files } : c)),
    };
    expect(cellOf(changeType(withFiles, 'c1', 'raw'), 'c1').attachments).toBe(files);
    expect(cellOf(changeType(withFiles, 'c1', 'code'), 'c1').attachments).toBeUndefined();
  });

  it('sets a source and clears outputs', () => {
    const nb = withOutput(withOutput(nbOf('a', 'b', '# c'), 'c0', '1\n'), 'c1', '2\n', 2);
    expect(setSource(nb, 'c0', 'a')).toBe(nb);
    expect(cellOf(setSource(nb, 'c0', 'z'), 'c0').source).toBe('z');
    const some = clearOutputs(nb, ['c1']);
    expect(cellOf(some, 'c0').outputs).toHaveLength(1);
    expect(cellOf(some, 'c1')).toMatchObject({ outputs: [], count: null });
    const all = clearOutputs(nb);
    expect(all.cells.every((c) => c.outputs.length === 0 && c.count === null)).toBe(true);
    expect(clearOutputs(all)).toBe(all);
  });

  it('copies cells and pastes them with new ids', () => {
    const nb = withOutput(nbOf('a', 'b', 'c'), 'c2', 'out\n');
    const copied = copyCells(nb, ['c2', 'c0']);
    expect(copied.map((c) => c.id)).toEqual(['c0', 'c2']);
    const once = pasteCells(nb, 1, copied);
    const twice = pasteCells(once, 0, copied);
    expect(sources(once)).toEqual(['a', 'a', 'c', 'b', 'c']);
    expect(once.cells[2]?.outputs).toHaveLength(1);
    expect(new Set(ids(twice)).size).toBe(7);
    const fresh = ids(twice).filter((x) => !/^c\d$/.test(x));
    expect(fresh).toHaveLength(4);
    for (const id of fresh) expect(id).toMatch(ID);
    expect(pasteCells(nb, 0, [])).toBe(nb);
  });
});

describe('the outputs of the kernel', () => {
  const code = (outputs: NbCell['outputs'] = []): NbCell => ({
    id: 'k1',
    type: 'code',
    source: 'run()',
    outputs,
    count: null,
    metadata: {},
  });
  const stream = (text: string, name: 'stdout' | 'stderr' = 'stdout'): Output => ({
    type: 'stream',
    msgId: 'm1',
    name,
    text,
  });
  function run(outs: Output[], start = code()): { cell: NbCell; clearNext: boolean } {
    let cell = start;
    let clearNext = false;
    for (const o of outs) {
      const r = applyOutput(cell, o, { clearNext });
      cell = r.cell;
      clearNext = r.clearNext;
    }
    return { cell, clearNext };
  }
  const texts = (cell: NbCell) =>
    cell.outputs.map((o) => (o.output_type === 'stream' ? `${o.name}:${o.text}` : o.output_type));

  it('joins stream text of one name', () => {
    const { cell } = run([stream('a'), stream('b\n'), stream('oops\n', 'stderr'), stream('c')]);
    expect(texts(cell)).toEqual(['stdout:ab\n', 'stderr:oops\n', 'stdout:c']);
  });

  it('shows carriage returns as a terminal does', () => {
    expect(texts(run([stream('10%\r20%\r30%\n')]).cell)).toEqual(['stdout:30%\n']);
    // A progress bar in many parts.
    const parts = run([stream('Load\n'), stream('10%\r'), stream('20%\r')]).cell;
    expect(texts(parts)).toEqual(['stdout:Load\n20%\r']);
    expect(texts(run([stream('30%\n')], parts).cell)).toEqual(['stdout:Load\n30%\n']);
    // The new characters write over the old ones only.
    expect(appendStream('', 'Loading...\rDone\n')).toBe('Doneing...\n');
    expect(appendStream('', 'a\r\nb')).toBe('a\nb');
    // A cursor in the middle of the last line keeps its place for the next text.
    const waiting = appendStream('', 'Loading...\rDone');
    expect(waiting).toBe('Doneing...\rDone');
    expect(appendStream(waiting, '!\n')).toBe('Done!ng...\n');
    // The lines before the last line do not change.
    expect(appendStream('x\r\n', 'ab\rc')).toBe('x\r\ncb\rc');
  });

  it('shows backspaces as a terminal does', () => {
    expect(appendStream('', 'abc\b\bX\n')).toBe('aXc\n');
    expect(appendStream('', '\bx')).toBe('x');
    // A cursor before the end waits for the next text.
    const waiting = appendStream('', 'abc\b');
    expect(waiting).toBe('abc\rab');
    expect(appendStream(waiting, 'Z\n')).toBe('abZ\n');
    expect(texts(run([stream('|\b/\b-\b'), stream('\\\n')]).cell)).toEqual(['stdout:\\\n']);
  });

  it('joins many small chunks fast, and a cursor that waits stays exact', () => {
    const t0 = performance.now();
    let cell = code();
    for (let i = 0; i < 20_000; i++) {
      cell = applyOutput(cell, stream(`row ${i}\n`), { clearNext: false }).cell;
    }
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect(cell.outputs).toHaveLength(1);
    expect(texts(cell)[0]?.endsWith('\nrow 19999\n')).toBe(true);
    // Text with no carriage return after a cursor that waits writes at the cursor.
    expect(texts(run([stream('Loading...\rDone'), stream('!\n')]).cell)).toEqual([
      'stdout:Done!ng...\n',
    ]);
    expect(texts(run([stream('99%\r'), stream('done\n')]).cell)).toEqual(['stdout:done\n']);
  });

  it('shows a stream with no carriage returns or backspaces', () => {
    expect(streamView('plain\ntext')).toBe('plain\ntext');
    expect(streamView('Doneing...\rDone')).toBe('Doneing...');
    expect(streamView('20%\r')).toBe('20%');
    expect(streamView('x\r\ncb\rc')).toBe('x\ncb');
    // A file can hold the text as the kernel sent it.
    const load = parseNotebook(FIXTURE).cells[2]?.outputs[1];
    expect(load?.output_type === 'stream' && streamView(load.text)).toBe(
      '100%|##########| 3/3 [00:00<00:00, 3000.00it/s]\n',
    );
  });

  it('adds results, displays and errors', () => {
    const { cell } = run([
      { type: 'result', msgId: 'm1', count: 3, data: { 'text/plain': '3' } },
      { type: 'display', msgId: 'm1', data: { 'text/plain': 'plot' }, displayId: 'd1' },
      { type: 'error', msgId: 'm1', ename: 'ValueError', evalue: 'bad', traceback: ['tb'] },
    ]);
    expect(cell.outputs).toEqual([
      {
        output_type: 'execute_result',
        data: { 'text/plain': '3' },
        metadata: {},
        execution_count: 3,
      },
      {
        output_type: 'display_data',
        data: { 'text/plain': 'plot' },
        metadata: {},
        displayId: 'd1',
      },
      { output_type: 'error', ename: 'ValueError', evalue: 'bad', traceback: ['tb'] },
    ]);
  });

  it('updates each display of a display id, in all cells', () => {
    const show = (displayId: string, text: string): Output => ({
      type: 'display',
      msgId: 'm1',
      data: { 'text/plain': text },
      displayId,
    });
    const a = run([show('d1', 'one'), show('d2', 'two')]).cell;
    const b = { ...run([show('d1', 'one')]).cell, id: 'k2' };
    const nb: Notebook = { cells: [a, b], metadata: {}, nbformat: 4, nbformatMinor: 5 };
    const next = updateDisplay(nb, 'd1', { 'text/plain': 'new' });
    const data = next.cells.flatMap((c) =>
      c.outputs.map((o) => (o.output_type === 'display_data' ? o.data['text/plain'] : null)),
    );
    expect(data).toEqual(['new', 'two', 'new']);
    expect(updateDisplay(nb, 'nope', {})).toBe(nb);
  });

  it('clears now, or before the next output with wait', () => {
    const before = run([stream('old\n')]).cell;
    const now = run([{ type: 'clear', msgId: 'm1', wait: false }], before);
    expect(now).toEqual({ cell: { ...before, outputs: [] }, clearNext: false });
    const waiting = run([{ type: 'clear', msgId: 'm1', wait: true }], before);
    expect(waiting.clearNext).toBe(true);
    expect(waiting.cell).toBe(before);
    const after = applyOutput(waiting.cell, stream('new\n'), { clearNext: true });
    expect(texts(after.cell)).toEqual(['stdout:new\n']);
    expect(after.clearNext).toBe(false);
  });

  it('sets the count at the end of a run, and other messages change nothing', () => {
    const cell = code();
    const done = applyOutput(
      cell,
      { type: 'done', msgId: 'm1', status: 'ok', count: 7 },
      { clearNext: true },
    );
    expect(done.cell.count).toBe(7);
    expect(done.clearNext).toBe(true);
    const others: Output[] = [
      { type: 'input', msgId: 'm1', code: 'x', count: 7 },
      { type: 'input-request', msgId: 'm1', prompt: 'Name: ', password: false },
      { type: 'input-reply', msgId: 'm1', value: 'Ada' },
      { type: 'update', msgId: 'm1', data: {}, displayId: 'd1' },
      { type: 'restart', msgId: 'm1' },
    ];
    for (const o of others) expect(applyOutput(cell, o, { clearNext: false }).cell).toBe(cell);
  });
});

describe('the helpers', () => {
  it('reads the language and the kernel of a notebook', () => {
    const nb = parseNotebook(FIXTURE);
    expect(nbLanguage(nb)).toBe('python');
    expect(kernelName(nb)).toBe('python3');
    const r = newNotebook({ name: 'ir', displayName: 'R', language: 'R' });
    expect(nbLanguage(r)).toBe('r');
    expect(kernelName(r)).toBe('ir');
    const bare = nbOf('x');
    expect(nbLanguage(bare)).toBe('python');
    expect(kernelName(bare)).toBeNull();
    expect(nbLanguage({ ...bare, metadata: { language_info: { name: 'julia' } } })).toBe('julia');
  });

  it('makes a new notebook with one empty code cell', () => {
    const nb = newNotebook({ name: 'python3', displayName: 'Python 3', language: 'python' });
    expect(nb.cells).toHaveLength(1);
    expect(nb.cells[0]).toMatchObject({ type: 'code', source: '', outputs: [], count: null });
    expect(nb.cells[0]?.id).toMatch(ID);
    const file = JSON.parse(serializeNotebook(nb));
    expect(file.nbformat).toBe(4);
    expect(file.nbformat_minor).toBe(5);
    expect(file.metadata.kernelspec).toEqual({
      display_name: 'Python 3',
      language: 'python',
      name: 'python3',
    });
    expect(serializeNotebook(parseNotebook(serializeNotebook(nb)))).toBe(serializeNotebook(nb));
  });

  it('counts the cells and the outputs', () => {
    const s = stats(parseNotebook(FIXTURE));
    expect(s).toMatchObject({ cells: 10, codeCells: 8, outputs: 6 });
    expect(s.outputBytes).toBeGreaterThan(400);
    const one = withOutput(nbOf('x'), 'c0', 'é☕\n');
    expect(stats(one).outputBytes).toBe(2 + 3 + 1);
  });

  it('writes a script with "# %%" cells and reads it back', () => {
    const cells: Array<[NbCellType, string]> = [
      ['code', 'import os\nx = 1'],
      ['markdown', '# Title\n\nSome *text*\n  indented'],
      ['raw', 'raw text'],
      ['code', ''],
      ['code', 'print(x)'],
    ];
    const base = nbOf(...cells.map(([, source]) => source));
    const nb: Notebook = {
      ...base,
      cells: base.cells.map((c, i) => ({ ...c, type: cells[i]?.[0] ?? 'code' })),
    };
    const script = toScript(nb);
    expect(script).toBe(
      '# %%\nimport os\nx = 1\n\n# %% [markdown]\n# # Title\n#\n# Some *text*\n#   indented\n\n' +
        '# %% [raw]\n# raw text\n\n# %%\n\n# %%\nprint(x)\n',
    );
    const back = fromScript(script, 'python');
    expect(back.cells.map((c) => [c.type, c.source])).toEqual(cells);
    expect(new Set(ids(back)).size).toBe(5);
    expect(nbLanguage(back)).toBe('python');
  });

  it('reads the code before the first mark and the marks with a title', () => {
    const nb = fromScript('import os\n\n#%% Load\nx = 1\n\n# %% [md]\n# Done\n', 'python');
    expect(nb.cells.map((c) => [c.type, c.source])).toEqual([
      ['code', 'import os'],
      ['code', 'x = 1'],
      ['markdown', 'Done'],
    ]);
    expect(fromScript('', 'python').cells.map((c) => c.source)).toEqual(['']);
    const js = fromScript('// %%\nconst a = 1;\n\n// %% [markdown]\n// Hi', 'javascript');
    expect(js.cells.map((c) => [c.type, c.source])).toEqual([
      ['code', 'const a = 1;'],
      ['markdown', 'Hi'],
    ]);
    expect(toScript(js)).toBe('// %%\nconst a = 1;\n\n// %% [markdown]\n// Hi\n');
  });
});

describe('the keys of the command mode', () => {
  const key = (k: string, mods: Partial<Omit<KeyInput, 'key'>> = {}): KeyInput => ({
    key: k,
    shift: false,
    alt: false,
    meta: false,
    ctrl: false,
    ...mods,
  });
  const command = (input: KeyInput, pending: string | null = null) =>
    commandKey(input, 'command', pending);
  const edit = (input: KeyInput) => commandKey(input, 'edit', null);

  it('runs and saves in both modes', () => {
    for (const run of [command, edit]) {
      expect(run(key('Enter', { shift: true })).command).toBe('runNext');
      expect(run(key('Enter', { meta: true })).command).toBe('run');
      expect(run(key('Enter', { ctrl: true })).command).toBe('run');
      expect(run(key('Enter', { alt: true })).command).toBe('runInsert');
      expect(run(key('s', { meta: true })).command).toBe('save');
    }
  });

  it('leaves the other keys to the editor in edit mode', () => {
    expect(edit(key('Escape')).command).toBe('command');
    expect(edit(key('m', { ctrl: true })).command).toBe('command');
    expect(edit(key('_', { ctrl: true, shift: true })).command).toBe('split');
    expect(edit(key('-', { ctrl: true, shift: true })).command).toBe('split');
    for (const k of ['a', 'd', 'Enter', 'ArrowUp', '0'])
      expect(edit(key(k))).toEqual({ command: null, pending: null });
    expect(edit(key('a', { meta: true })).command).toBeNull();
  });

  it('acts on the cells in command mode', () => {
    const cases: Array<[KeyInput, string]> = [
      [key('Enter'), 'edit'],
      [key('a'), 'insertAbove'],
      [key('b'), 'insertBelow'],
      [key('z'), 'undoDelete'],
      [key('y'), 'toCode'],
      [key('m'), 'toMarkdown'],
      [key('r'), 'toRaw'],
      [key('M', { shift: true }), 'merge'],
      [key('c'), 'copy'],
      [key('x'), 'cut'],
      [key('v'), 'paste'],
      [key('V', { shift: true }), 'pasteAbove'],
      [key('c', { meta: true }), 'copy'],
      [key('ArrowUp'), 'focusUp'],
      [key('k'), 'focusUp'],
      [key('ArrowDown'), 'focusDown'],
      [key('j'), 'focusDown'],
      [key('ArrowUp', { shift: true }), 'extendUp'],
      [key('K', { shift: true }), 'extendUp'],
      [key('ArrowDown', { shift: true }), 'extendDown'],
      [key('J', { shift: true }), 'extendDown'],
      [key('ArrowUp', { alt: true }), 'moveUp'],
      [key('ArrowDown', { alt: true }), 'moveDown'],
      [key('a', { meta: true }), 'selectAll'],
      [key('o'), 'toggleOutput'],
      [key('l'), 'toggleLineNumbers'],
      [key('f'), 'find'],
      [key('h'), 'help'],
    ];
    for (const [input, want] of cases) {
      expect(command(input), JSON.stringify(input)).toEqual({ command: want, pending: null });
    }
    // Caps Lock gives an uppercase key with no Shift.
    expect(command(key('M')).command).toBe('toMarkdown');
    expect(command(key('Escape')).command).toBeNull();
    expect(command(key('q')).command).toBeNull();
  });

  it('needs two presses for D,D and I,I and 0,0', () => {
    expect(command(key('d'))).toEqual({ command: null, pending: 'd' });
    expect(command(key('d'), 'd')).toEqual({ command: 'delete', pending: null });
    expect(command(key('D'), 'd')).toEqual({ command: 'delete', pending: null });
    expect(command(key('i'), 'i')).toEqual({ command: 'interrupt', pending: null });
    expect(command(key('0'))).toEqual({ command: null, pending: '0' });
    expect(command(key('0'), '0')).toEqual({ command: 'restart', pending: null });
  });

  it('acts on a key that breaks a pair as a single key', () => {
    expect(command(key('a'), 'd')).toEqual({ command: 'insertAbove', pending: null });
    expect(command(key('i'), 'd')).toEqual({ command: null, pending: 'i' });
    expect(command(key('D', { shift: true }), 'd')).toEqual({ command: null, pending: null });
    expect(command(key('Enter', { shift: true }), 'd')).toEqual({
      command: 'runNext',
      pending: null,
    });
    // A modifier key alone keeps the pending key.
    expect(command(key('Shift', { shift: true }), 'd')).toEqual({ command: null, pending: 'd' });
    expect(edit(key('d'))).toEqual({ command: null, pending: null });
  });

  it('has a help sheet with the keys of each mode', () => {
    expect(KEY_HELP.length).toBeGreaterThan(20);
    for (const mode of ['command', 'edit', 'both'] as const) {
      expect(KEY_HELP.some((h) => h.mode === mode)).toBe(true);
    }
    for (const h of KEY_HELP) {
      expect(h.keys.trim()).not.toBe('');
      expect(h.text.trim()).not.toBe('');
    }
    expect(KEY_HELP.find((h) => h.keys === '⌥↑')?.text).toMatch(/Move/);
  });
});

describe('the images of a Markdown cell', () => {
  it('gives data URLs for the images and skips the rest', () => {
    const urls = attachmentUrls({
      attachments: {
        'chart.png': { 'image/png': ['iVBORw0KGgo', 'AAAANSUhEUg==\n'] },
        'logo.svg': { 'image/svg+xml': '<svg xmlns="http://www.w3.org/2000/svg"/>' },
        'note.txt': { 'text/plain': 'hello' },
        'bad.png': { 'image/png': 'not base64 <script>' },
      },
    });
    expect(urls['chart.png']).toBe('data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==');
    expect(urls['logo.svg']).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(urls['note.txt']).toBeUndefined();
    expect(urls['bad.png']).toBeUndefined();
  });
});
