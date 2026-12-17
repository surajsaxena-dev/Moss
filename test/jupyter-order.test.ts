/**
 * The runs of a kernel reach it in the order of the page (src/moss/jupyter.ts), and the cells of
 * one Run go together (src/moss/notebook/docs.ts). Enigma runs the calls of a page side by side;
 * here it is slowest with the first run, so without the order a later run would start first.
 */
import { describe, expect, it, vi } from 'vitest';

const arrived: string[] = [];

vi.mock('@engine', async () => ({
  Turns: (await import('../src/engine/turns.ts')).Turns,
  onTaskStop: () => () => {},
  openApp: () => {},
  kernel: {
    state: 'online',
    onEvent: () => () => {},
    onState: () => () => {},
    call: async (name: string, args: { code?: string }) => {
      if (name === 'fs.read')
        return { content: NOTEBOOK, encoding: 'utf8', truncated: false, sha: 'sha' };
      if (name !== 'jupyter.execute') return {};
      await new Promise((r) => setTimeout(r, args.code === 'x = 1' ? 30 : 1));
      arrived.push(args.code ?? '');
      return { msgId: `m${arrived.length}` };
    },
  },
}));
vi.mock('../src/ui/toast.ts', () => ({ toast: () => {} }));

const code = (source: string) => ({
  cell_type: 'code',
  source,
  metadata: {},
  outputs: [],
  execution_count: null,
});
const NOTEBOOK = JSON.stringify({
  cells: [code('x = 1'), code('y = x + 1'), code('print(y)')],
  metadata: { kernelspec: { name: 'python3', display_name: 'Python 3', language: 'python' } },
  nbformat: 4,
  nbformat_minor: 5,
});

(globalThis as { window?: unknown }).window ??= globalThis;

const { execute, useJupyter } = await import('../src/moss/jupyter.ts');
const { docOf, nbKey, openNotebook, runCells, useNotebooks } = await import(
  '../src/moss/notebook/docs.ts'
);

const session = {
  id: 'k_aaaaaaaaaa',
  repoId: 'r_aaaaaaaaaa',
  specId: 'python3',
  displayName: 'Python 3',
  language: 'python',
  implementation: 'ipython',
  state: 'idle' as const,
  pid: 1,
  startedAt: '2026-12-16T00:00:00Z',
  variables: false,
  banner: null,
  message: null,
};

describe('the order of the runs of a kernel', () => {
  it('runs code in the order you send it, though the engine is slow with the first', async () => {
    arrived.length = 0;
    await Promise.all([execute(session, 'x = 1'), execute(session, 'print(x)')]);
    expect(arrived).toEqual(['x = 1', 'print(x)']);
  });

  it('keeps the cells of one Run together: a Run during them comes after', async () => {
    arrived.length = 0;
    useJupyter.setState((s) => ({ sessions: { ...s.sessions, [session.id]: session } }));
    const key = nbKey(session.repoId, 'a.ipynb');
    await openNotebook(session.repoId, 'a.ipynb');
    useNotebooks.setState((s) => ({
      docs: { ...s.docs, [key]: { ...s.docs[key], session: session.id } as never },
    }));
    const ids = docOf(key)?.nb?.cells.map((c) => c.id) ?? [];
    expect(ids).toHaveLength(3);
    // Run the first two cells, and at once the third on its own.
    await Promise.all([runCells(key, ids.slice(0, 2)), runCells(key, ids.slice(2))]);
    expect(arrived).toEqual(['x = 1', 'y = x + 1', 'print(y)']);
  });
});
