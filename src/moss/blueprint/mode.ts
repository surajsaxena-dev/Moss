/**
 * What Blueprint shows for the file in front: the view of several selected
 * files, the outline of a file (a data file, a document, a picture, or code
 * that has no language server), or the view of the language server.
 *
 * - Two or more selected files: always the view of several files.
 * - A JSON, YAML, TOML, Markdown, SQL, CSS, Dockerfile, .http, CSV, notebook,
 *   image or PDF file: its outline, even when a server runs for it.
 * - Code: the language server when it has symbols. Without a server (or while
 *   it has nothing) the outline by pattern shows, and the note about the
 *   server stays under it, so "Get it" is still there.
 */
import { useMany } from '../files/store.ts';
import type { CodeTab } from '../store.ts';
import { outlineKindOf } from './outline.ts';

export type BlueprintMode =
  | { kind: 'many'; paths: string[] }
  | { kind: 'file'; path: string; pattern: boolean }
  | { kind: 'lsp' };

/** True for a state of the language server model in which it has nothing to show. */
export function serverEmpty(
  note: unknown,
  shown: 'none' | 'wait' | 'failed' | object | null,
): boolean {
  return note !== null || shown === 'none' || shown === 'failed' || shown === null;
}

export function modeOf(many: string[] | null, tab: CodeTab | null, empty: boolean): BlueprintMode {
  if (many) return { kind: 'many', paths: many };
  if (!tab) return { kind: 'lsp' };
  const k = outlineKindOf(tab.path);
  if (k === null) return { kind: 'lsp' };
  if (k !== 'symbols') return { kind: 'file', path: tab.path, pattern: false };
  return empty && !tab.binary ? { kind: 'file', path: tab.path, pattern: true } : { kind: 'lsp' };
}

export function useBlueprintMode(
  repoId: string,
  tab: CodeTab | null,
  note: unknown,
  shown: 'none' | 'wait' | 'failed' | object | null,
): BlueprintMode {
  const many = useMany(repoId);
  return modeOf(many, tab, serverEmpty(note, shown));
}
