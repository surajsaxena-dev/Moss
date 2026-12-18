/**
 * The classes, functions and methods of a repo by name (`fs.symbols`). The
 * engine keeps an index of them in memory and reads a file again when it
 * changes, so a query answers in a few milliseconds and needs no language
 * server. Find Anything and "#" and "@" of Go to File ask it.
 */
import { kernel } from '@engine';
import type { WorkspaceSymbolItem } from './gustomodel.ts';

export interface SymbolAnswer {
  /** The best matches first; with a path and no query, in the order of the lines. */
  symbols: WorkspaceSymbolItem[];
  /** More symbols match than came. */
  more: boolean;
  /** The repo has more code files than the index reads. */
  partial: boolean;
}

/** The symbols of a repo that match a query, or the symbols of one file (`path`). */
export function findSymbols(
  repoId: string,
  query: string,
  opts: { path?: string; kinds?: readonly number[]; max?: number } = {},
): Promise<SymbolAnswer> {
  return kernel.call<SymbolAnswer>(
    'fs.symbols',
    {
      repoId,
      query: query.trim().slice(0, 200),
      ...(opts.path ? { path: opts.path } : {}),
      ...(opts.kinds ? { kinds: [...opts.kinds] } : {}),
      ...(opts.max ? { max: opts.max } : {}),
    },
    40_000,
  );
}

const warmed = new Set<string>();

/** Build the index of a repo ahead, once, so the first query does not wait for it. */
export function warmSymbols(repoId: string): void {
  if (warmed.has(repoId)) return;
  warmed.add(repoId);
  findSymbols(repoId, '').catch(() => warmed.delete(repoId));
}

/** Lists of symbols as one list, in order, with each symbol once. */
export function mergeSymbols(
  ...lists: ReadonlyArray<readonly WorkspaceSymbolItem[]>
): WorkspaceSymbolItem[] {
  const seen = new Set<string>();
  const out: WorkspaceSymbolItem[] = [];
  for (const list of lists)
    for (const s of list) {
      const key = `${s.path}:${s.line}:${s.column}:${s.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(s);
    }
  return out;
}
