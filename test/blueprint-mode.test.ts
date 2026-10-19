/**
 * What Blueprint shows (src/moss/blueprint/mode.ts): several files, the
 * outline of a file, or the language server.
 */
import { describe, expect, it } from 'vitest';
import { modeOf, serverEmpty } from '../src/moss/blueprint/mode.ts';
import type { CodeTab } from '../src/moss/store.ts';

const tab = (path: string, binary = false) =>
  ({ id: `r:${path}`, repoId: 'r', path, binary }) as CodeTab;

describe('the mode of Blueprint', () => {
  it('shows the view of several files first', () => {
    expect(modeOf(['a.ts', 'b.ts'], tab('a.ts'), false)).toEqual({
      kind: 'many',
      paths: ['a.ts', 'b.ts'],
    });
  });

  it('outlines a data file, a document and a picture, even when a server runs', () => {
    for (const p of ['a.json', 'README.md', 'schema.sql', 'logo.png', 'Dockerfile', 'a.csv']) {
      expect(modeOf(null, tab(p), false), p).toEqual({ kind: 'file', path: p, pattern: false });
    }
  });

  it('keeps the language server for code that it has symbols for', () => {
    expect(modeOf(null, tab('src/App.tsx'), false)).toEqual({ kind: 'lsp' });
  });

  it('reads code by pattern when the server has nothing to show', () => {
    expect(modeOf(null, tab('src/App.tsx'), true)).toEqual({
      kind: 'file',
      path: 'src/App.tsx',
      pattern: true,
    });
  });

  it('leaves a file with no outline to the language server note', () => {
    expect(modeOf(null, tab('archive.zip'), true)).toEqual({ kind: 'lsp' });
    expect(modeOf(null, null, true)).toEqual({ kind: 'lsp' });
  });

  it('says when the server has nothing', () => {
    expect(serverEmpty({ text: 'x' }, null)).toBe(true);
    expect(serverEmpty(null, 'none')).toBe(true);
    expect(serverEmpty(null, 'failed')).toBe(true);
    expect(serverEmpty(null, 'wait')).toBe(false);
    expect(serverEmpty(null, { members: [] })).toBe(false);
  });
});
