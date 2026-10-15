/**
 * The language servers of Moss, on the page side.
 *
 * - A file opens in its server when the repo allows changes (and, for a
 *   server that can run repo code, terminals too). The kernel decides.
 * - The editor sends changes 250 ms after the last key, and sends a waiting
 *   change first before a request (see docs.ts).
 * - Diagnostics come as "lsp.diagnostics" events.
 */
import { kernel } from '@rumi/app-sdk';
import { create } from 'zustand';

export interface LanguageStatus {
  language: string;
  server: string | null;
  label: string | null;
  runsRepoCode: boolean;
  needs: 'write' | 'shell' | null;
  state: 'off' | 'starting' | 'ready' | 'failed';
  message: string | null;
}

export interface Diagnostic {
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
  severity: number;
  message: string;
  source: string | null;
  code: string | null;
}

interface LspStore {
  /** The language servers of each repo. */
  status: Record<string, LanguageStatus[]>;
  /** The diagnostics of each file, by "repoId:path". */
  diagnostics: Record<string, Diagnostic[]>;
  /** The files that are open in a server, by "repoId:path", with the server id. */
  open: Record<string, string>;
  /** Why a file has no server, by "repoId:path". */
  why: Record<string, string>;
}

export const useLsp = create<LspStore>(() => ({ status: {}, diagnostics: {}, open: {}, why: {} }));

const key = (repoId: string, path: string) => `${repoId}:${path}`;

export async function loadLspStatus(repoId: string): Promise<void> {
  try {
    const r = await kernel.call<{ languages: LanguageStatus[] }>('lsp.status', { repoId });
    useLsp.setState((s) => ({ status: { ...s.status, [repoId]: r.languages } }));
  } catch {
    // The status shows again with the next event.
  }
}

export function isOpenInServer(repoId: string, path: string): boolean {
  return key(repoId, path) in useLsp.getState().open;
}

export async function lspOpen(repoId: string, path: string, text: string): Promise<boolean> {
  const k = key(repoId, path);
  try {
    const r = await kernel.call<{ server: string; diagnostics: Diagnostic[] }>(
      'lsp.open',
      { repoId, path, text },
      130_000,
    );
    useLsp.setState((s) => {
      const why = { ...s.why };
      delete why[k];
      return {
        open: { ...s.open, [k]: r.server },
        why,
        diagnostics: { ...s.diagnostics, [k]: r.diagnostics },
      };
    });
    void loadLspStatus(repoId);
    return true;
  } catch (error) {
    useLsp.setState((s) => ({ why: { ...s.why, [k]: (error as Error).message } }));
    return false;
  }
}

/** Give the server the new text of an open file. */
export function lspChange(repoId: string, path: string, text: string): void {
  if (!isOpenInServer(repoId, path)) return;
  kernel.call('lsp.change', { repoId, path, text }).catch(() => {});
}

export function lspClose(repoId: string, path: string): void {
  const k = key(repoId, path);
  if (!isOpenInServer(repoId, path)) return;
  useLsp.setState((s) => {
    const open = { ...s.open };
    const diagnostics = { ...s.diagnostics };
    delete open[k];
    delete diagnostics[k];
    return { open, diagnostics };
  });
  kernel.call('lsp.close', { repoId, path }).catch(() => {});
}

export async function lspRequest<T>(
  repoId: string,
  path: string,
  method: string,
  params: Record<string, unknown>,
): Promise<T | null> {
  if (!isOpenInServer(repoId, path)) return null;
  const r = await kernel.call<{ result: T | null }>(
    'lsp.request',
    { repoId, path, method, params },
    40_000,
  );
  return r.result;
}

kernel.onEvent((e) => {
  if (e.event === 'lsp.diagnostics') {
    const d = e.data as { repoId: string; path: string; diagnostics: Diagnostic[] };
    const k = key(d.repoId, d.path);
    if (!(k in useLsp.getState().open)) return;
    useLsp.setState((s) => ({ diagnostics: { ...s.diagnostics, [k]: d.diagnostics } }));
  } else if (e.event === 'lsp.state') {
    const d = e.data as { repoId: string };
    void loadLspStatus(d.repoId);
  } else if (e.event === 'repo.access') {
    // A consent that ends closes the files in their servers in the kernel.
    const d = e.data as { repoId: string; write: boolean };
    if (!d.write) {
      useLsp.setState((s) => ({
        open: Object.fromEntries(
          Object.entries(s.open).filter(([k]) => !k.startsWith(`${d.repoId}:`)),
        ),
      }));
    }
    void loadLspStatus(d.repoId);
  }
});

kernel.onState((s) => {
  if (s === 'closed') useLsp.setState({ status: {}, diagnostics: {}, open: {}, why: {} });
});
