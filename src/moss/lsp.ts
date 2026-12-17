/**
 * The language servers of Moss, on the page side.
 *
 * - A file opens in its server when the repo allows changes (and, for a
 *   server that can run repo code, terminals too). The kernel decides.
 * - The editor sends changes 250 ms after the last key, and sends a waiting
 *   change first before a request (see docs.ts).
 * - Diagnostics come as "lsp.diagnostics" events.
 */
import { kernel, Turns } from '@engine';
import { create } from 'zustand';
import { DIALOG_CAP } from '../kernel/access.ts';
import { toast } from '../ui/toast.ts';

/** A server that Rumi can get: what the dialog and the sheet tell before you press "Get it". */
export interface InstallOffer {
  id: string;
  label: string;
  version: string;
  license: string;
  homepage: string;
  sizeMB: number;
  via: 'download' | 'npm';
  installing: boolean;
}

/** A Java that a server needs and that this computer lacks. */
export interface RuntimeNeed {
  min: number;
  have: string | null;
  offer: InstallOffer | null;
}

export interface LanguageStatus {
  language: string;
  languageLabel: string;
  server: string | null;
  label: string | null;
  runsRepoCode: boolean;
  needs: 'write' | 'shell' | null;
  state: 'off' | 'starting' | 'ready' | 'failed';
  message: string | null;
  found: {
    source: 'path' | 'installed' | 'editor';
    from: string;
    version: string | null;
    /** The id of the recipe of a server that Rumi installed: what lsp.uninstall takes. */
    recipe: string | null;
  } | null;
  install: InstallOffer | null;
  runtime: RuntimeNeed | null;
  hint: string | null;
}

/** The steps of an install, as the kernel tells them. */
export type InstallPhase = 'download' | 'check' | 'unpack' | 'install' | 'done' | 'failed';

export interface InstallProgress {
  id: string;
  label: string;
  phase: InstallPhase;
  bytes: number;
  total: number | null;
  version: string;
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
  /** The installs that run or ended with a failure, by the id of the recipe. A finished install leaves the list. */
  installs: Record<string, InstallProgress>;
}

export const useLsp = create<LspStore>(() => ({
  status: {},
  diagnostics: {},
  open: {},
  why: {},
  installs: {},
}));

/** Called when a server was installed or removed: the editor tries its open files again. */
const changed = new Set<() => void>();
export function onServersChanged(run: () => void): () => void {
  changed.add(run);
  return () => changed.delete(run);
}

const key = (repoId: string, path: string) => `${repoId}:${path}`;

export async function loadLspStatus(repoId: string): Promise<void> {
  try {
    const r = await kernel.call<{ languages: LanguageStatus[] }>('lsp.status', { repoId });
    useLsp.setState((s) => ({ status: { ...s.status, [repoId]: r.languages } }));
  } catch {
    // The status shows again with the next event.
  }
}

/** Read the status of each repo that Moss knows again (after an install or a removal). */
export async function reloadAllStatus(): Promise<void> {
  await Promise.all(Object.keys(useLsp.getState().status).map((repoId) => loadLspStatus(repoId)));
}

/**
 * Get a server of the catalog. The kernel shows its dialog first; a "No" ends it with an error. The
 * progress comes as events, so the sheet and the notes of Blueprint draw the same progress.
 */
export async function getServer(id: string, label = id): Promise<boolean> {
  useLsp.setState((s) => ({
    installs: {
      ...s.installs,
      [id]: { id, label, phase: 'download', bytes: 0, total: null, version: '', message: null },
    },
  }));
  try {
    await kernel.call('lsp.install', { id }, 20 * 60_000);
    useLsp.setState((s) => {
      const installs = { ...s.installs };
      delete installs[id];
      return { installs };
    });
    await reloadAllStatus();
    for (const run of changed) run();
    return true;
  } catch (error) {
    const err = error as { code?: string; message?: string };
    if (err.code === 'E_RATE') toast(DIALOG_CAP, { tone: 'error' });
    useLsp.setState((s) => {
      const installs = { ...s.installs };
      // A "No" in the dialog is not a failure: the row goes back to "Get it". So is a pause of the dialogs.
      if (err.code === 'E_CONFIRM_DENIED' || err.code === 'E_RATE') delete installs[id];
      else
        installs[id] = {
          id,
          label,
          phase: 'failed',
          bytes: 0,
          total: null,
          version: '',
          message: err.message ?? 'The install did not finish.',
        };
      return { installs };
    });
    await reloadAllStatus();
    return false;
  }
}

/** Remove a server that Rumi installed. */
export async function removeServer(id: string): Promise<void> {
  try {
    await kernel.call('lsp.uninstall', { id });
  } catch {
    // The status below shows what is true.
  }
  await reloadAllStatus();
  for (const run of changed) run();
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

/**
 * The messages about one file reach its server in the order that Moss sends them. Enigma runs the
 * calls of a page side by side, so a change waits for the change before it, and a request waits
 * for the changes before it: else the server could keep an older text, or answer for one.
 */
const turns = new Turns();

function inTurn(k: string, send: () => Promise<unknown>): void {
  turns.run(k, send).catch(() => {});
}

/** Give the server the new text of an open file. */
export function lspChange(repoId: string, path: string, text: string): void {
  if (!isOpenInServer(repoId, path)) return;
  inTurn(key(repoId, path), () => kernel.call('lsp.change', { repoId, path, text }));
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
  inTurn(k, () => kernel.call('lsp.close', { repoId, path }));
}

export async function lspRequest<T>(
  repoId: string,
  path: string,
  method: string,
  params: Record<string, unknown>,
): Promise<T | null> {
  if (!isOpenInServer(repoId, path)) return null;
  await turns.settled(key(repoId, path));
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
  } else if (e.event === 'lsp.install') {
    const d = e.data as InstallProgress;
    useLsp.setState((s) => {
      const installs = { ...s.installs };
      if (d.phase === 'done') delete installs[d.id];
      else installs[d.id] = d;
      return { installs };
    });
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
  if (s === 'closed')
    useLsp.setState({ status: {}, diagnostics: {}, open: {}, why: {}, installs: {} });
});
