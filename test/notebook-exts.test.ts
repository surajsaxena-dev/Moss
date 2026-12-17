/** Notebooks of extensions, on the page side: which files they are, and what goes to them and comes back. */
import { describe, expect, it } from 'vitest';
import type { HostKernel } from '../src/moss/extensions/host.ts';
import type { Installed, NotebookPart } from '../src/moss/extensions/model.ts';
import {
  cellOut,
  cellsIn,
  type HostOutput,
  kernelOf,
  outputsIn,
  outputsOut,
  withEdits,
} from '../src/moss/extensions/notebooks.ts';
import {
  isNotebook,
  JUPYTER,
  notebookKinds,
  notebookType,
  openAs,
  otherKinds,
  setKinds,
} from '../src/moss/notebook/kinds.ts';
import {
  type NbCell,
  type Notebook,
  newNotebook,
  parseNotebook,
  serializeNotebook,
  withLanguages,
} from '../src/moss/notebook/model.ts';
import { drawerOf } from '../src/moss/notebook/parts.tsx';

const book = (type: string, files: string[], option = false): NotebookPart => ({
  type,
  label: type,
  files,
  option,
});
const ext = (parts: object, more: object = {}) =>
  ({ id: 'a.b', name: 'B', enabled: true, codeAllowed: true, parts, ...more }) as Installed;
const has = (notebooks: NotebookPart[]) => ({ runsCode: true, notebooks });

describe('The files of notebooks', () => {
  it('are the ones of Jupyter and of the extensions that run', () => {
    const rest = ext(has([book('rest', ['*.restbook'])]));
    setKinds([rest]);
    expect(notebookType('a/b.ipynb')).toBe(JUPYTER);
    expect(notebookType('a/calls.RESTBOOK')).toBe('rest');
    expect(isNotebook('a/b.rs')).toBe(false);
    expect(notebookKinds()[0]).toMatchObject({ ending: '.restbook', takes: true });
    setKinds([{ ...rest, codeAllowed: false }]);
    expect(isNotebook('a/calls.restbook')).toBe(false);
  });

  it('do not take a file that Moss opens itself, until you say so', () => {
    setKinds([
      ext(has([book('runme', ['*.{md,mdx}']), book('calls', ['*.http', '*.calls'])])),
      ext(has([book('asked', ['*.deck'], true)])),
    ]);
    expect(isNotebook('README.md')).toBe(false);
    expect(isNotebook('x.http')).toBe(false);
    expect(isNotebook('x.deck')).toBe(false);
    expect(otherKinds('README.md').map((k) => k.type)).toEqual(['runme']);
    openAs('README.md', 'runme');
    expect(notebookType('README.md')).toBe('runme');
    expect(otherKinds('README.md')).toEqual([]);
    openAs('README.md', null);
    expect(isNotebook('README.md')).toBe(false);
    setKinds([]);
  });
});

const OWN = 'application/vnd.code.notebook.';
const item = (mime: string, text: string) => ({ mime, text });

describe('The outputs of an extension', () => {
  it('become the ones of Moss: streams join, an error is an error, the rest is one bundle', () => {
    const list: HostOutput[] = [
      { items: [item(`${OWN}stdout`, 'a\n'), item(`${OWN}stdout`, 'b')], metadata: '{}' },
      { items: [item(`${OWN}stdout`, 'c')], metadata: '{}' },
      { items: [item(`${OWN}stderr`, 'oh')], metadata: '{}' },
      {
        items: [item(`${OWN}error`, '{"name":"TypeError","message":"No","stack":"at x"}')],
        metadata: '{}',
      },
      {
        items: [
          item('application/vnd.x+json', '{"path":"a"}'),
          item('text/plain', '3'),
          { mime: 'image/png', bytes: 'AAEC' },
        ],
        metadata: '{"a":1}',
      },
      {
        items: [item('text/plain', '4')],
        metadata: '{"outputType":"execute_result","executionCount":2,"metadata":{"b":2}}',
      },
    ];
    const out = outputsIn(list);
    expect(out).toEqual([
      { output_type: 'stream', name: 'stdout', text: 'a\nbc' },
      { output_type: 'stream', name: 'stderr', text: 'oh' },
      {
        output_type: 'error',
        ename: 'TypeError',
        evalue: 'No',
        traceback: ['TypeError: No', 'at x'],
      },
      {
        output_type: 'display_data',
        data: {
          'application/vnd.x+json': { path: 'a' },
          'text/plain': '3',
          'image/png': 'AAEC',
        },
        metadata: { a: 1 },
      },
      {
        output_type: 'execute_result',
        data: { 'text/plain': '4' },
        metadata: { b: 2 },
        execution_count: 2,
      },
    ]);
    // And back, with the same kinds.
    expect(outputsIn(outputsOut(out))).toEqual(
      out.map((o) =>
        o.output_type === 'error'
          ? { ...o, traceback: ['TypeError: No', ...o.traceback.slice(1)] }
          : o,
      ),
    );
  });

  it('go to a renderer only when Moss does not show their kind', () => {
    const list = [
      ext({ renderers: [{ id: 'r', kinds: ['text/html', 'application/vnd.x+json', 'model/*'] }] }),
    ];
    expect(drawerOf(list, { 'text/html': '<b>1</b>', 'text/plain': '1' })).toBeNull();
    expect(drawerOf(list, { 'text/html': '<b>1</b>', 'application/vnd.x+json': {} })).toMatchObject(
      { renderer: 'r', mime: 'application/vnd.x+json' },
    );
    expect(drawerOf(list, { 'model/stl': 'x' })?.mime).toBe('model/stl');
    const off = [{ ...(list[0] as Installed), enabled: false }];
    expect(drawerOf(off, { 'model/stl': 'x' })).toBeNull();
  });
});

const cell = (id: string, more: Partial<NbCell> = {}): NbCell => ({
  ...{ id, type: 'code', source: id, outputs: [], count: null, metadata: {} },
  ...more,
});
const nbOf = (cells: NbCell[], metadata = {}): Notebook => ({
  ...{ cells, metadata, nbformat: 4, nbformatMinor: 5 },
});

describe('The cells on their way', () => {
  it('go whole the first time, and then with what changed', () => {
    const a = cell('a', { language: 'sums' });
    const nb = nbOf([a]);
    expect(cellOut(nb, a, undefined, false)).toEqual({
      ...{ id: 'a', kind: 'code', language: 'sums', text: 'a', outputs: [], metadata: '{}' },
    });
    expect(cellOut(nb, a, a, false)).toEqual({ id: 'a' });
    expect(cellOut(nb, { ...a, source: 'b' }, a, false)).toEqual({ id: 'a', text: 'b' });
    // The number of a run is no change for them.
    expect(cellOut(nb, { ...a, count: 4 }, a, false)).toEqual({ id: 'a' });
    expect(cellOut(nb, { ...a, type: 'markdown' }, a, false)).toEqual({
      id: 'a',
      kind: 'markdown',
    });
  });

  it('have their language where their kind of notebook keeps it', () => {
    const mixed = [cell('a', { language: 'sql' }), cell('b'), cell('c', { type: 'markdown' })];
    expect(withLanguages(nbOf(mixed), false, 'js').cells.map((c) => c.language)).toEqual([
      'sql',
      'sql',
      undefined,
    ]);
    expect(withLanguages(nbOf([cell('a')]), false, 'js').cells[0]?.language).toBe('js');
    // In a Jupyter notebook: in the metadata, and only when it is another one than that of the notebook.
    const python = newNotebook({ name: 'python3', displayName: 'Python 3', language: 'python' });
    const in3 = withLanguages(
      { ...python, cells: [...mixed, cell('d', { language: 'python' })] },
      true,
      '',
    );
    expect(in3.cells.map((c) => c.language)).toEqual([undefined, undefined, undefined, undefined]);
    expect(in3.cells[0]?.metadata).toEqual({ vscode: { languageId: 'sql' } });
    expect(in3.cells[3]?.metadata).toEqual({});
    expect(withLanguages(in3, true, '')).toBe(in3);
    expect(parseNotebook(serializeNotebook(in3)).cells[0]?.metadata).toEqual(
      in3.cells[0]?.metadata,
    );
  });

  it('take the edits of an extension at the places that it named', () => {
    const nb = nbOf(['a', 'b', 'c'].map((id) => cell(id, { language: 'sums' })));
    const d = { key: 'k', repoId: 'r', path: 'p', type: 'sums', nb, dirty: false, kernel: null };
    const one = (id: string) => ({ id, kind: 'code' as const, text: id, language: 'sums' });
    const next = withEdits(d, nb, [
      { from: 0, to: 1, cells: [one('x')] },
      { cell: 1, metadata: '{"seen":true}' },
      { from: 3, to: 3, cells: [one('y')] },
      { from: 3, to: 3, cells: [one('z')] },
      { metadata: '{"title":"T"}' },
    ]);
    expect(next.cells.map((c) => c.id)).toEqual(['x', 'b', 'c', 'y', 'z']);
    expect(next.cells[1]?.metadata).toEqual({ seen: true });
    expect(next.metadata).toEqual({ title: 'T' });
    expect(withEdits(d, nb, [{ from: 0, to: 3, cells: [] }]).cells).toHaveLength(1);
  });

  it('come from a Jupyter kernel with the metadata one level deeper', () => {
    const [c] = cellsIn([{ id: 'a', metadata: '{"id":"a","metadata":{"tags":["x"]}}' }], JUPYTER);
    expect(c?.metadata).toEqual({ tags: ['x'] });
  });
});

describe('The kernel of a notebook', () => {
  const k = (id: string, type: string, first: string[] = []): HostKernel => ({
    ...{ id, type, label: id, ext: 'E', languages: [] },
    first: first.map((path) => ({ path })),
  });
  const all = [k('any', '*'), k('sums', 'sums'), k('best', 'sums', ['b.sums']), k('jl', JUPYTER)];
  const of = (type: string, path: string, kernel: string | null = null) =>
    kernelOf({ type, path, kernel }, all)?.id ?? null;

  it('is yours, else the one that its extension wants, else one of its kind', () => {
    expect(of('sums', 'a.sums')).toBe('sums');
    expect(of('sums', 'b.sums')).toBe('best');
    expect(of('sums', 'b.sums', 'any')).toBe('any');
    expect(of('sums', 'b.sums', 'gone')).toBe('best');
    expect(of('other', 'c')).toBe('any');
  });

  it('is the one of Moss for a Jupyter notebook, until you choose one', () => {
    expect(of(JUPYTER, 'a.ipynb')).toBeNull();
    expect(of(JUPYTER, 'a.ipynb', 'jl')).toBe('jl');
  });
});
