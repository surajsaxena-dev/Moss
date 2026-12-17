/**
 * The language servers of Moss, on the page side.
 *
 * - A file opens in its server when the repo allows changes (and, for a
 *   server that can run repo code, terminals too). The kernel decides.
 * - The editor sends changes 250 ms after the last key, and sends a waiting
 *   change first before a request (see docs.ts).
 * - Diagnostics come as "lsp.diagnostics" events.
 * - Your extensions (extensions/host.ts) answer the same questions: `lspRequest` joins both answers,
 *   and the problems of a file are the problems of both.
 */
import { kernel, Turns } from '@engine';
import { create } from 'zustand';
import { DIALOG_CAP } from '../kernel/access.ts';
import { toast } from '../ui/toast.ts';
import {
  canOf,
  hostAsk,
  hostCan,
  hostFlush,
  hostTell,
  isOpenInHost,
  onHost,
  onHostStart,
  useHomes,
} from './extensions/host.ts';
import { fromExt, isFromExt, joined, joinProblems } from './extensions/join.ts';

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
  /** The diagnostics of each file, by "repoId:path": those of its server and of your extensions. */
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

/** The problems of each file by who found them: the language server, or your extensions. */
const own = new Map<string, Diagnostic[]>();
const ext = new Map<string, Diagnostic[]>();

function putProblems(k: string): void {
  const list = joinProblems(own.get(k) ?? [], ext.get(k) ?? []);
  useLsp.setState((s) => {
    const diagnostics = { ...s.diagnostics };
    if (list.length || own.has(k)) diagnostics[k] = list;
    else delete diagnostics[k];
    return { diagnostics };
  });
}

/** The problems of the server of a file. The extensions hear them too: Error Lens shows them. */
function putOwn(repoId: string, path: string, list: Diagnostic[] | null): void {
  const k = key(repoId, path);
  if (list) own.set(k, list);
  else own.delete(k);
  putProblems(k);
  hostTell(repoId, 'moss/problems', { path, external: null, diagnostics: list ?? [] });
}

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
 * progress comes as events, so the sheet and the notes of Blueprint draw the same progress. The answer:
 * it is here, you said "No", the dialogs have a pause, or it failed (the reason is in `installs`).
 */
export async function getServer(
  id: string,
  label = id,
): Promise<'here' | 'no' | 'pause' | 'failed'> {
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
    return 'here';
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
    if (err.code === 'E_CONFIRM_DENIED') return 'no';
    return err.code === 'E_RATE' ? 'pause' : 'failed';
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

/** True when the language server of Moss has the file. */
export function hasServer(repoId: string, path: string): boolean {
  return key(repoId, path) in useLsp.getState().open;
}

/** The parts of a language that an extension can give, beside lists of commands and the like. */
const HELPS = [
  'Completion',
  'Hover',
  'Definition',
  'CodeActions',
  'Symbols',
  'References',
  'Format',
];

/** True when something answers questions about the file: its language server, or an extension. */
export function isOpenInServer(repoId: string, path: string): boolean {
  return hasServer(repoId, path) || HELPS.some((f) => hostCan(repoId, path, f));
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
      return { open: { ...s.open, [k]: r.server }, why };
    });
    putOwn(repoId, path, r.diagnostics);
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
  if (!hasServer(repoId, path)) return;
  inTurn(key(repoId, path), () => kernel.call('lsp.change', { repoId, path, text }));
}

export function lspClose(repoId: string, path: string): void {
  const k = key(repoId, path);
  if (!hasServer(repoId, path)) return;
  useLsp.setState((s) => {
    const open = { ...s.open };
    delete open[k];
    return { open };
  });
  putOwn(repoId, path, null);
  inTurn(k, () => kernel.call('lsp.close', { repoId, path }));
}

async function askServer(
  repoId: string,
  path: string,
  method: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  await turns.settled(key(repoId, path));
  const r = await kernel.call<{ result: unknown }>(
    'lsp.request',
    { repoId, path, method, params },
    40_000,
  );
  return r.result;
}

/** What an extension must give for a question, so that Moss asks it. */
const NEEDS: Record<string, string> = {
  'textDocument/completion': 'Completion',
  'textDocument/hover': 'Hover',
  'textDocument/signatureHelp': 'SignatureHelp',
  'textDocument/definition': 'Definition',
  'textDocument/typeDefinition': 'TypeDefinition',
  'textDocument/implementation': 'Implementation',
  'textDocument/references': 'References',
  'textDocument/documentHighlight': 'Highlight',
  'textDocument/documentSymbol': 'Symbols',
  'textDocument/formatting': 'formatter',
  'textDocument/rangeFormatting': 'formatter',
  'textDocument/codeAction': 'CodeActions',
  'textDocument/prepareRename': 'Rename',
  'textDocument/rename': 'Rename',
  'textDocument/prepareCallHierarchy': 'CallHierarchy',
};

/** When one answer came, the other one has this long: a slow extension does not hold your typing. */
const PATIENCE = 900;

const late = (ms: number) =>
  new Promise<null>((resolve) => {
    window.setTimeout(() => resolve(null), ms);
  });

/**
 * Ask about a file: its language server, your extensions, or both. It fails only when no answer came
 * and at least one of them failed.
 */
export async function lspRequest<T>(
  repoId: string,
  path: string,
  method: string,
  params: Record<string, unknown>,
): Promise<T | null> {
  const toExt = () => {
    hostFlush(repoId, path);
    return hostAsk<unknown>(repoId, method, { ...params, textDocument: { path, external: null } });
  };
  // An item goes back to who gave it.
  if (params.item !== undefined) {
    if (!isFromExt(params.item)) return (await askServer(repoId, path, method, params)) as T | null;
    return fromExt(await toExt()) as T | null;
  }
  const feature = NEEDS[method];
  const asksExt =
    isOpenInHost(repoId, path) &&
    (feature === undefined ? method === 'workspace/symbol' : hostCan(repoId, path, feature));
  const asksServer =
    hasServer(repoId, path) && !(feature === 'formatter' && asksExt && canOf(repoId, path));
  if (!asksServer && !asksExt) return null;
  if (!asksExt) return (await askServer(repoId, path, method, params)) as T | null;
  if (!asksServer) return joined(method, null, await toExt()) as T | null;
  const a = askServer(repoId, path, method, params);
  const b = toExt();
  // The first one that has something sets the clock for the other.
  const some = (p: Promise<unknown>) =>
    p.then((v) => {
      const items = (v as { items?: unknown[] } | null)?.items ?? v;
      if (!v || (Array.isArray(items) && !items.length)) throw new Error('empty');
    });
  const limit = Promise.any([some(a), some(b)]).then(
    () => late(PATIENCE),
    () => null,
  );
  const [x, y] = await Promise.allSettled([Promise.race([a, limit]), Promise.race([b, limit])]);
  const value = (r: PromiseSettledResult<unknown>) => (r.status === 'fulfilled' ? r.value : null);
  if (x.status === 'rejected' && (y.status === 'rejected' || y.value === null)) throw x.reason;
  return joined(method, value(x), value(y)) as T | null;
}

onHost((repoId, method, p) => {
  if (method !== 'textDocument/publishDiagnostics' || typeof p.path !== 'string') return;
  const list = (p.diagnostics as Diagnostic[]).map((d) => ({
    ...d,
    source: d.source ?? null,
    code: d.code === undefined || d.code === null ? null : String(d.code),
  }));
  const k = key(repoId, p.path);
  if (list.length) ext.set(k, list);
  else ext.delete(k);
  putProblems(k);
});

// New extensions know nothing of the problems that the servers found before.
onHostStart((repoId) => {
  for (const [k, diagnostics] of own)
    if (k.startsWith(`${repoId}:`) && diagnostics.length)
      hostTell(repoId, 'moss/problems', {
        path: k.slice(repoId.length + 1),
        external: null,
        diagnostics,
      });
});

// The extensions of a project ended: what they found goes with them.
useHomes.subscribe((s, before) => {
  if (s.homes === before.homes) return;
  for (const repoId of Object.keys(before.homes)) {
    if (before.homes[repoId]?.state !== 'on' || s.homes[repoId]?.state === 'on') continue;
    for (const k of [...ext.keys()])
      if (k.startsWith(`${repoId}:`)) {
        ext.delete(k);
        putProblems(k);
      }
  }
});

kernel.onEvent((e) => {
  if (e.event === 'lsp.diagnostics') {
    const d = e.data as { repoId: string; path: string; diagnostics: Diagnostic[] };
    if (hasServer(d.repoId, d.path)) putOwn(d.repoId, d.path, d.diagnostics);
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
      for (const k of [...own.keys()])
        if (k.startsWith(`${d.repoId}:`)) {
          own.delete(k);
          putProblems(k);
        }
    }
    void loadLspStatus(d.repoId);
  }
});

kernel.onState((s) => {
  if (s !== 'closed') return;
  own.clear();
  ext.clear();
  useLsp.setState({ status: {}, diagnostics: {}, open: {}, why: {}, installs: {} });
});
