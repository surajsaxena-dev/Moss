import { describe, expect, it } from 'vitest';
import type { WorkspaceSymbolItem } from '../src/moss/gustomodel.ts';
import { mergeSymbols } from '../src/moss/symbols.ts';

const sym = (name: string, line: number): WorkspaceSymbolItem => ({
  name,
  kind: 5,
  container: '',
  path: 'src/a.ts',
  line,
  column: 1,
});

describe('the symbols of the engine', () => {
  it('merges lists in order with each symbol once', () => {
    expect(
      mergeSymbols([sym('A', 1), sym('B', 2)], [sym('B', 2), sym('C', 3), sym('A', 9)]).map(
        (s) => `${s.name}:${s.line}`,
      ),
    ).toEqual(['A:1', 'B:2', 'C:3', 'A:9']);
  });
});
