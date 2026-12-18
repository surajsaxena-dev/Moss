/**
 * The code of your extensions, on the page side: the link to their home.
 *
 * Enigma runs the extensions of each project in Node.js (enigma-ext, host/): one process for all of
 * them, and one of its own for an extension that keeps your sign-in. The screens see one home, and
 * Enigma gives each question to the process that owns its answer. This module starts it for the
 * project in front, gives it the open texts in the order of your changes, and keeps what it says: which
 * extensions run, their commands, their status items and their problems.
 *
 * It knows no editor and no view. `lsp.ts` joins the answers with those of the language servers,
 * `marks.ts` draws in the text, `answers.ts` does what an extension asks for, and `HostLayer.tsx` shows it.
 */
import type { Text } from '@codemirror/state';
import { kernel, Turns } from '@engine';
import { create } from 'zustand';
import { isNotebook } from '../notebook/kinds.ts';

/** What the extensions can do for a file now: "Hover", "Completion", "Format" and more. */
export interface Can {
  readonly [feature: string]: unknown;
  readonly completionTriggers?: readonly string[];
  readonly signatureTriggers?: readonly string[];
  /** The extension that formats the file. */
  readonly formatter?: string;
  /** The kinds of "editor.codeActionsOnSave" that are on in this project. */
  readonly onSave?: readonly string[];
}

export interface ExtState {
  state: 'starting' | 'on' | 'failed';
  error?: string;
  ms?: number;
}

/** An icon: a name of VS Code (`id`), or a picture (`data`). */
export interface ExtIcon {
  id?: string;
  data?: string | null;
}

export interface StatusItem {
  key: string;
  ext?: string;
  name?: string;
  text: string;
  icon?: string;
  busy: boolean;
  detail?: string;
  tooltip?: string;
  level?: 'error' | 'warning';
  command: boolean;
  label?: string;
}

export interface ExtCommand {
  id: string;
  title: string;
  group: string;
  ext: string;
  key?: string;
}

/** A view of an extension: a tree, or a page. It can stand among your pins. */
export interface ExtView {
  id: string;
  name: string;
  container: string;
  /** The name of the group that it belongs to. */
  group: string;
  web: boolean;
  ext: string;
}

export interface Work {
  id: number;
  ext?: string;
  title?: string;
  message?: string;
  percent?: number;
  loud: boolean;
  stop: boolean;
}

/** A kernel that an extension gives, for the notebooks of a type ("*": of each one). */
export interface HostKernel {
  id: string;
  type: string;
  label: string;
  description?: string;
  ext: string;
  languages: string[];
  /** The notebooks that the extension wants it for. */
  first: Array<{ path: string | null }>;
}

export interface Home {
  state: 'off' | 'starting' | 'on' | 'failed';
  /** Why nothing runs: no extension with code, no consent for terminals, or no Node.js. */
  why: 'none' | 'consent' | 'node' | null;
  message: string | null;
  exts: Readonly<Record<string, ExtState>>;
  status: readonly StatusItem[];
  commands: readonly ExtCommand[];
  views: readonly ExtView[];
  work: readonly Work[];
  kernels: readonly HostKernel[];
  /** What the extensions can do, by the path of an open file. */
  can: Readonly<Record<string, Can>>;
}

const OFF: Home = {
  state: 'off',
  why: 'none',
  message: null,
  exts: {},
  status: [],
  commands: [],
  views: [],
  work: [],
  kernels: [],
  can: {},
};

export const useHomes = create<{ homes: Readonly<Record<string, Home>> }>(() => ({ homes: {} }));

export const homeOf = (repoId: string): Home => useHomes.getState().homes[repoId] ?? OFF;

export function patchHome(repoId: string, p: Partial<Home> | ((h: Home) => Partial<Home>)): void {
  useHomes.setState((s) => {
    const h = s.homes[repoId] ?? OFF;
    return { homes: { ...s.homes, [repoId]: { ...h, ...(typeof p === 'function' ? p(h) : p) } } };
  });
}

// ---- What others give, and what they hear -----------------------------------------------------------------

export interface OpenText {
  path: string;
  doc: Text;
  dirty: boolean;
}

/** The open texts of a project (docs.ts). */
let textsOf: (repoId: string) => OpenText[] = () => [];
export function giveTexts(fn: typeof textsOf): void {
  textsOf = fn;
}

type Heard = (repoId: string, method: string, params: Record<string, unknown>) => void;
const ears = new Set<Heard>();
/** Hear what the extensions say. */
export function onHost(fn: Heard): () => void {
  ears.add(fn);
  return () => ears.delete(fn);
}

// ---- The messages, in their order --------------------------------------------------------------------------

/** The messages of a project go one after another: Enigma runs the calls of a page side by side. */
const turns = new Turns();

const running = (repoId: string): boolean => homeOf(repoId).state === 'on';

export function hostTell(repoId: string, method: string, params: Record<string, unknown>): void {
  if (!running(repoId)) return;
  turns
    .run(repoId, () => kernel.call('ext.host.tell', { repoId, method, params }))
    .catch(() => {
      // The home ended: its event says so.
    });
}

/** What you start yourself: a command, a key, a press on something that an extension shows. */
const YOURS = new Set([
  'moss/run',
  'moss/runStatus',
  'moss/runBranch',
  'moss/accept',
  'moss/key',
  'moss/webview',
  'moss/notebookRun',
]);
const going = new Map<string, number>();
const acted = new Map<string, number>();

/** You did something with an extension a moment ago. */
export const youActed = (repoId: string): void => void acted.set(repoId, Date.now());

/**
 * True when what an extension shows now comes from you: a command of yours runs, you pressed something a
 * moment ago, or you are in one of its pages. All the rest must not take room from the editor.
 */
export const fromYou = (repoId: string): boolean =>
  (going.get(repoId) ?? 0) > 0 ||
  Date.now() - (acted.get(repoId) ?? 0) < 8000 ||
  document.activeElement?.classList.contains('mh-frame') === true;

export async function hostAsk<T>(
  repoId: string,
  method: string,
  params: Record<string, unknown>,
  time = 25_000,
): Promise<T | null> {
  if (!running(repoId)) return null;
  await turns.settled(repoId);
  const yours = YOURS.has(method);
  if (yours) going.set(repoId, (going.get(repoId) ?? 0) + 1);
  try {
    const r = await kernel.call<{ result: T | null }>(
      'ext.host.ask',
      { repoId, method, params },
      time,
    );
    return r.result;
  } finally {
    if (yours) {
      going.set(repoId, (going.get(repoId) ?? 1) - 1);
      youActed(repoId);
    }
  }
}

/** Wait until no extension starts any more, at most for a moment: a format just after Moss opened. */
export async function hostReady(repoId: string, most = 8000): Promise<void> {
  const busy = () => {
    const h = homeOf(repoId);
    return h.state === 'starting' || Object.values(h.exts).some((e) => e.state === 'starting');
  };
  if (!busy()) return;
  await new Promise<void>((done) => {
    const off = useHomes.subscribe(() => !busy() && end());
    const t = window.setTimeout(end, most);
    function end() {
      off();
      window.clearTimeout(t);
      done();
    }
  });
  // What they can do for the open files comes a moment after.
  await new Promise((done) => window.setTimeout(done, 250));
}

const place = (path: string) => ({ path, external: null });

// ---- The open texts ----------------------------------------------------------------------------------------

/** What the home has of a text: its version there, and the texts that it had, the newest last. */
interface Given {
  version: number;
  had: Array<{ version: number; doc: Text }>;
}

const given = new Map<string, Given>();
const waiting = new Map<string, number>();
const keyOf = (repoId: string, path: string) => `${repoId}:${path}`;

/** A small wait, so that fast typing is one change. Long texts wait longer. */
const WAIT = 70;
const WAIT_LONG = 300;
const LONG = 400_000;

export function isOpenInHost(repoId: string, path: string): boolean {
  return running(repoId) && given.has(keyOf(repoId, path));
}

export const canOf = (repoId: string, path: string): Can | null => homeOf(repoId).can[path] ?? null;

/** True when an extension gives this for a file. */
export const hostCan = (repoId: string, path: string, feature: string): boolean =>
  isOpenInHost(repoId, path) && Boolean(canOf(repoId, path)?.[feature]);

/** The text that the home had at a version, for places that it named then. */
export function textAt(repoId: string, path: string, version?: number): Text | null {
  const had = given.get(keyOf(repoId, path))?.had;
  if (!had?.length) return null;
  if (version === undefined) return had.at(-1)?.doc ?? null;
  return had.find((h) => h.version === version)?.doc ?? null;
}

export function hostOpen(repoId: string, t: OpenText): void {
  const key = keyOf(repoId, t.path);
  // The extensions know a notebook as its cells, not as a text (notebooks.ts).
  if (!running(repoId) || given.has(key) || isNotebook(t.path)) return;
  given.set(key, { version: 1, had: [{ version: 1, doc: t.doc }] });
  const text = t.doc.toString();
  hostTell(repoId, 'textDocument/didOpen', {
    textDocument: { ...place(t.path), text, version: 1 },
  });
  if (t.dirty)
    hostTell(repoId, 'textDocument/didChange', {
      textDocument: { ...place(t.path), version: 1 },
      contentChanges: [{ text }],
    });
  wantCan(repoId);
}

/** A text changed: its home gets it in a moment, or at once with `hostFlush`. */
export function hostEdited(repoId: string, path: string, doc: Text): void {
  const key = keyOf(repoId, path);
  if (!running(repoId) || !given.has(key)) return;
  window.clearTimeout(waiting.get(key));
  waiting.set(
    key,
    window.setTimeout(() => hostFlush(repoId, path), doc.length > LONG ? WAIT_LONG : WAIT),
  );
}

export function hostFlush(repoId: string, path: string): void {
  const key = keyOf(repoId, path);
  const t = waiting.get(key);
  if (t === undefined) return;
  window.clearTimeout(t);
  waiting.delete(key);
  const now = textsOf(repoId).find((x) => x.path === path);
  if (now) send(repoId, now);
}

function send(repoId: string, t: OpenText): void {
  const g = given.get(keyOf(repoId, t.path));
  if (!g) return;
  const last = g.had.at(-1)?.doc;
  if (!last?.eq(t.doc)) {
    g.version++;
    g.had = [...g.had.slice(-7), { version: g.version, doc: t.doc }];
  }
  hostTell(repoId, 'textDocument/didChange', {
    textDocument: { ...place(t.path), version: g.version },
    contentChanges: [{ text: t.doc.toString() }],
  });
}

/** A text is on the disk now. */
export function hostSaved(repoId: string, path: string): void {
  if (!isOpenInHost(repoId, path)) return;
  hostFlush(repoId, path);
  hostTell(repoId, 'textDocument/didSave', { textDocument: place(path) });
}

export function hostClose(repoId: string, path: string): void {
  const key = keyOf(repoId, path);
  window.clearTimeout(waiting.get(key));
  waiting.delete(key);
  if (!given.delete(key)) return;
  hostTell(repoId, 'textDocument/didClose', { textDocument: place(path) });
  patchHome(repoId, (h) => {
    const can = { ...h.can };
    delete can[path];
    return { can };
  });
}

function forget(repoId: string): void {
  for (const key of [...given.keys()])
    if (key.startsWith(`${repoId}:`)) {
      given.delete(key);
      window.clearTimeout(waiting.get(key));
      waiting.delete(key);
    }
}

// ---- What the extensions can do ----------------------------------------------------------------------------

const timers = new Map<string, number>();
function soon(key: string, run: () => void, ms: number): void {
  if (timers.has(key)) return;
  timers.set(
    key,
    window.setTimeout(() => {
      timers.delete(key);
      run();
    }, ms),
  );
}

/** Ask again what they can do for the open files: an extension started, or a file opened. */
function wantCan(repoId: string): void {
  soon(
    `can:${repoId}`,
    () => {
      for (const { path } of textsOf(repoId)) {
        if (!isOpenInHost(repoId, path)) continue;
        hostAsk<Can>(repoId, 'moss/can', place(path)).then(
          (can) => {
            if (!can || !isOpenInHost(repoId, path)) return;
            const before = canOf(repoId, path);
            if (JSON.stringify(before) !== JSON.stringify(can))
              patchHome(repoId, (h) => ({ can: { ...h.can, [path]: can } }));
          },
          () => {},
        );
      }
    },
    40,
  );
}

export function wantCommands(repoId: string): void {
  soon(
    `commands:${repoId}`,
    () => {
      hostAsk<ExtCommand[]>(repoId, 'moss/listCommands', {}).then(
        (commands) => commands && patchHome(repoId, { commands }),
        () => {},
      );
      hostAsk<ExtView[]>(repoId, 'moss/views', {}).then(
        (views) => {
          if (views && JSON.stringify(views) !== JSON.stringify(homeOf(repoId).views))
            patchHome(repoId, { views });
        },
        () => {},
      );
    },
    60,
  );
}

// ---- Start and end ------------------------------------------------------------------------------------------

/** What Moss itself gives: its theme in the names of VS Code, and its editor settings. */
export interface Look {
  theme: 'dark' | 'light';
  colors: Record<string, string>;
  settings: Record<string, unknown>;
}

const starts = new Map<string, Promise<void>>();
/** The times of the crashes of a home: one that falls again and again stays down. */
const falls = new Map<string, number[]>();

export function startHost(repoId: string, look: () => Look): Promise<void> {
  const now = starts.get(repoId);
  if (now) return now;
  const run = (async () => {
    if (homeOf(repoId).state !== 'on') patchHome(repoId, { state: 'starting', message: null });
    try {
      const r = await kernel.call<{ state: 'on' | 'off'; why?: Home['why'] }>(
        'ext.host.start',
        { repoId, ...look() },
        60_000,
      );
      forget(repoId);
      if (r.state === 'off') {
        patchHome(repoId, { ...OFF, why: r.why ?? 'none' });
        return;
      }
      patchHome(repoId, { state: 'on', why: null, message: null, can: {} });
      for (const t of textsOf(repoId)) hostOpen(repoId, t);
      for (const fn of fresh) fn(repoId);
      wantCommands(repoId);
    } catch (error) {
      forget(repoId);
      patchHome(repoId, { ...OFF, state: 'failed', why: null, message: (error as Error).message });
    } finally {
      starts.delete(repoId);
    }
  })();
  starts.set(repoId, run);
  return run;
}

const fresh = new Set<(repoId: string) => void>();
/** Runs when a home knows the open texts, for the rest that it must know (the editors, the problems). */
export function onHostStart(fn: (repoId: string) => void): void {
  fresh.add(fn);
}

/** End the home of a project. */
export async function stopHost(repoId: string): Promise<void> {
  await starts.get(repoId);
  if (homeOf(repoId).state === 'off') return;
  forget(repoId);
  patchHome(repoId, { ...OFF });
  await kernel.call('ext.host.stop', { repoId }).catch(() => {});
}

/** True when a home that fell may start again: twice in five minutes, then it waits for you. */
export function mayRise(repoId: string, now = Date.now()): boolean {
  const list = (falls.get(repoId) ?? []).filter((t) => now - t < 300_000);
  list.push(now);
  falls.set(repoId, list);
  return list.length <= 2;
}

const text = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/** Keep what the home says about itself. The rest goes to who listens. */
function keep(repoId: string, method: string, p: Record<string, unknown>): void {
  switch (method) {
    case 'moss/host':
      if (p.state === 'failed') {
        forget(repoId);
        patchHome(repoId, { ...OFF, state: 'failed', why: null, message: text(p.message) ?? null });
      } else if (p.state === 'off' && !starts.has(repoId)) {
        forget(repoId);
        patchHome(repoId, { ...OFF, why: homeOf(repoId).why });
      }
      return;
    case 'moss/state': {
      const id = String(p.id).toLowerCase();
      const state = p.state as ExtState['state'];
      patchHome(repoId, (h) => ({
        exts: {
          ...h.exts,
          [id]: { state, error: text(p.error), ms: typeof p.ms === 'number' ? p.ms : undefined },
        },
      }));
      wantCommands(repoId);
      wantCan(repoId);
      return;
    }
    case 'moss/features':
      wantCan(repoId);
      return;
    case 'moss/commands':
      wantCommands(repoId);
      return;
    case 'moss/status':
      patchHome(repoId, { status: (p.items as StatusItem[]) ?? [] });
      return;
    case 'moss/notebookKernels':
      patchHome(repoId, { kernels: (p.kernels as HostKernel[]) ?? [] });
      return;
    case 'moss/progress': {
      const { done, ...rest } = p as unknown as Work & { done?: boolean };
      patchHome(repoId, (h) => {
        const before = h.work.find((w) => w.id === rest.id);
        const others = h.work.filter((w) => w.id !== rest.id);
        const one = Object.fromEntries(
          Object.entries(rest).filter(([, v]) => v !== undefined && v !== null),
        );
        return { work: done ? others : [...others, { ...before, ...one } as Work] };
      });
      return;
    }
  }
}

kernel.onEvent((e) => {
  if (e.event !== 'ext.host') return;
  const { repoId, method, params } = e.data as {
    repoId: string;
    method: string;
    params: Record<string, unknown>;
  };
  keep(repoId, method, params ?? {});
  for (const fn of ears) fn(repoId, method, params ?? {});
});

kernel.onState((s) => {
  if (s !== 'closed' && s !== 'online') return;
  // A new link: the page starts the home again and opens its texts in it.
  for (const repoId of Object.keys(useHomes.getState().homes)) forget(repoId);
  useHomes.setState({ homes: {} });
});
