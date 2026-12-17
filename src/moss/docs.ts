/**
 * The documents of Moss: one CodeMirror state for each open file, and the
 * actions on them (open, save, reload, close, format, go to a definition,
 * blame).
 *
 * - Each editor group (one, or two in a split) has one view, which
 *   shows the file in front of the group. A file shows in one group at a
 *   time. The other files keep their states here, with their undo history
 *   and their cursor.
 * - All IDEs use these states: a file that is open in Soul and in Atman has
 *   one text. A close in one IDE keeps the file open in the other.
 * - The colors come from the theme of the IDE in front, never from the theme
 *   of the desktop.
 * - The "science" engine (Atman) gives the run keys (cell, selection, file) a handler.
 * - A file is read-only without the consent "write", and when it is larger than
 *   8 MB. You can type while it saves: the file stays "not saved" then.
 * - The unsaved edits go to drafts in the kernel (drafts.ts). After a lock,
 *   restoreDraft opens a file again with its draft.
 */
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
} from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
  indentUnit,
} from '@codemirror/language';
import {
  type Diagnostic as CmDiagnostic,
  lintGutter,
  lintKeymap,
  setDiagnostics,
} from '@codemirror/lint';
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search';
import {
  Compartment,
  EditorSelection,
  EditorState,
  type Extension,
  type Text,
  type TransactionSpec,
} from '@codemirror/state';
import {
  crosshairCursor,
  drawSelection,
  dropCursor,
  EditorView,
  GutterMarker,
  gutter,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
  tooltips,
} from '@codemirror/view';
import { type KernelCallError, kernel } from '@engine';
import { allowAccess, neededConsent, useAccess } from '../kernel/access.ts';
import { toast } from '../ui/toast.ts';
import { lspCompletion, lspDefinition, lspFormatEdits, lspHover } from './assist.ts';
import { cellMarks } from './cellMarks.ts';
import { changesOf, offsetOf, positionOf, severityOf, type TextEdit } from './convert.ts';
import { debugLanguageOf } from './debug.ts';
import { devMarks } from './devmarks.ts';
import { type DraftNow, forgetDraft, markKept, scheduleDraft } from './drafts.ts';
import { rebased } from './extensions/history.ts';
import {
  canOf,
  giveTexts,
  hostAsk,
  hostClose,
  hostEdited,
  hostFlush,
  hostOpen,
  hostSaved,
  useHomes,
} from './extensions/host.ts';
import { useExtensions } from './extensions/installed.ts';
import { hostMarks } from './extensions/marks.ts';
import { snippetCompletion } from './extensions/snippets.ts';
import { editParts, fixActions } from './gustomodel.ts';
import { groupsOf } from './ides.ts';
import { replaceSelectionInput } from './input.ts';
import { languageOf, syntaxKey } from './languages.ts';
import {
  type Diagnostic,
  hasServer,
  lspChange,
  lspClose,
  lspOpen,
  lspRequest,
  onServersChanged,
  useLsp,
} from './lsp.ts';
import { themeOf, useMoss } from './moss.ts';
import { currentCell, foldMarker, indentGuides } from './polish.ts';
// Pulse: a request file (.http) shows its request page in the editor.
import { pulseMarks } from './pulse/marks.ts';
import { quickFixKeys } from './quickfix.tsx';
import { reachLens } from './reach.ts';
import { riskMarks } from './riskmarks.ts';
import { signatureHelp } from './signature.ts';
import {
  type CodeTab,
  getTab,
  groupIn,
  logOutput,
  patchTab,
  showTab,
  tabId,
  useCode,
} from './store.ts';
import { symbolKeys } from './symbolkeys.ts';
import { editorTheme } from './theme.ts';

const MAX_BYTES = 8 * 1024 * 1024;

const states = new Map<string, EditorState>();
const saved = new Map<string, Text>();
const changeTimers = new Map<string, number>();

interface Group {
  view: EditorView | null;
  shown: string | null;
}
const groups: [Group, Group] = [
  { view: null, shown: null },
  { view: null, shown: null },
];

/** The group that shows a file now, with its view. */
function groupOf(id: string): (Group & { view: EditorView }) | null {
  for (const g of groups) if (g.shown === id && g.view) return g as Group & { view: EditorView };
  return null;
}

export type RunKind = 'cell' | 'cell-next' | 'selection' | 'file' | 'help';
let runHandler: ((id: string, kind: RunKind) => boolean) | null = null;

/** The editor theme of the IDE in front. */
function currentTheme() {
  return editorTheme(themeOf(useCode.getState().ide));
}

/** Atman runs code with the keys of Spyder: Command-Enter, Shift-Enter, F9 and F5. */
export function setRunHandler(fn: ((id: string, kind: RunKind) => boolean) | null): void {
  runHandler = fn;
}

const languageC = new Compartment();
const readOnlyC = new Compartment();
const themeC = new Compartment();
const completionC = new Compartment();

/** The completions of a file with no language server: those of its language, and your snippets. */
const plainCompletion = (path: string): Extension => [
  autocompletion(),
  EditorState.languageData.of(() => [{ autocomplete: snippetCompletion(path) }]),
];
const blameC = new Compartment();
const vimC = new Compartment();
const marksC = new Compartment();

/** The keys of Vim (vim.ts), and whether the files have them now. */
let vim: typeof import('./vim.ts') | null = null;
let vimOn = false;
const vimOf = (id: string): Extension => (vimOn && vim ? vim.vimKeys(id) : []);

/** The Vim extension came, went, or was turned on or off. */
async function followVim(): Promise<void> {
  const on = useExtensions.getState().list.some((e) => e.enabled && e.parts.vimKeys);
  if (on === vimOn) return;
  vimOn = on;
  if (on) vim ??= await import('./vim.ts');
  for (const id of openIds()) update(id, { effects: vimC.reconfigure(vimOf(id)) });
}

/** A file that Moss has no syntax for gets the one of an extension, or loses it. */
async function followGrammars(): Promise<void> {
  for (const tab of useCode.getState().tabs.filter((t) => isText(t) && !syntaxKey(t.path))) {
    const lang = await languageOf(tab.path);
    update(tab.id, { effects: languageC.reconfigure(lang ?? []) });
  }
}
/** A file that only a debugger of an extension works with gets its breakpoints, or loses them. */
function followDebuggers(): void {
  for (const tab of useCode.getState().tabs.filter((t) => isText(t) && !debugLanguageOf(t.path)))
    update(tab.id, { effects: marksC.reconfigure(devMarks(tab)) });
}
useExtensions.subscribe((s, before) => {
  if (s.list === before.list) return;
  followDebuggers();
  void followVim();
  void followGrammars();
});
const indentC = new Compartment();

/** The indent of a file: the size of a tab, and spaces or tabs. An extension can set it (EditorConfig). */
export interface Indent {
  size: number;
  spaces: boolean;
}

const indentExt = (i: Indent): Extension => [
  indentUnit.of(i.spaces ? ' '.repeat(i.size) : '\t'),
  EditorState.tabSize.of(i.size),
];

export function indentOf(id: string): Indent {
  const s = stateOf(id);
  const unit = s?.facet(indentUnit) ?? '  ';
  return unit.startsWith('\t')
    ? { size: s?.tabSize ?? 4, spaces: false }
    : { size: unit.length, spaces: true };
}

export function setIndent(id: string, i: Partial<Indent>): void {
  const now = indentOf(id);
  const size = Math.max(1, Math.min(16, Math.round(i.size ?? now.size)));
  update(id, { effects: indentC.reconfigure(indentExt({ size, spaces: i.spaces ?? now.spaces })) });
}

/** A key that would change the text: a letter, Enter, Backspace, Delete or Tab, with no command key. */
function changesText(e: KeyboardEvent): boolean {
  if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return false;
  return e.key.length === 1 || ['Enter', 'Backspace', 'Delete', 'Tab'].includes(e.key);
}

/**
 * The editor is read-only while the repo has no consent for changes. `ask` is the
 * repo to ask: a key that would change the text then asks in the question sheet, once at a time.
 */
function readOnlyExt(on: boolean, ask: string | null = null): Extension {
  return [
    EditorState.readOnly.of(on),
    EditorView.editable.of(!on),
    // A read-only file still takes the focus, so its keys work: run a cell, a breakpoint, find.
    on ? EditorView.contentAttributes.of({ tabindex: '0' }) : [],
    on && ask
      ? EditorView.domEventHandlers({
          keydown: (e, v) => {
            if (vimOn && vim ? vim.changesWithVim(v, e) : changesText(e))
              void allowAccess(ask, 'write', 'Typing in a file changes it.');
            return false;
          },
        })
      : [],
  ];
}

/** The repo to ask for changes when you type in this tab, or null (it is read-only for another reason). */
function askOf(tab: CodeTab): string | null {
  return useAccess.getState().repos[tab.repoId]?.write === false && !tab.truncated
    ? tab.repoId
    : null;
}

function canWrite(tab: CodeTab): boolean {
  return useAccess.getState().repos[tab.repoId]?.write === true && !tab.truncated;
}

/** The state of a tab: the live state of the view for a file in front. */
export function stateOf(id: string): EditorState | undefined {
  return groupOf(id)?.view.state ?? states.get(id);
}

/** The view that shows a file now, for example to read its selection. */
export function viewOf(id: string): EditorView | null {
  return groupOf(id)?.view ?? null;
}

/** Change the state of an open file, in front or not. */
export function update(id: string, spec: TransactionSpec): void {
  const g = groupOf(id);
  if (g) g.view.dispatch(spec);
  else {
    const s = states.get(id);
    if (s) states.set(id, s.update(spec).state);
  }
}

/** Change the text of an open file, in front or not. A state with no view has no listener: it is told here. */
export function change(id: string, spec: TransactionSpec): void {
  const shown = groupOf(id) !== null;
  update(id, spec);
  const now = shown ? undefined : states.get(id);
  if (now) onChange(id, now);
}

/** A tab with a text that a language server and the extensions can have. */
const isText = (t: CodeTab): boolean => !t.loading && !t.error && !t.binary && !t.truncated;

giveTexts((repoId) =>
  useCode
    .getState()
    .tabs.filter((t) => t.repoId === repoId && isText(t))
    .flatMap((t) => {
      const doc = stateOf(t.id)?.doc;
      return doc ? [{ path: t.path, doc, dirty: t.dirty }] : [];
    }),
);

/** Send a waiting change of a file to its language server and to the extensions now. */
export function flushChange(id: string): void {
  const open = getTab(id);
  if (open) hostFlush(open.repoId, open.path);
  const t = changeTimers.get(id);
  if (t === undefined) return;
  window.clearTimeout(t);
  changeTimers.delete(id);
  const tab = getTab(id);
  const s = stateOf(id);
  if (tab && s) lspChange(tab.repoId, tab.path, s.doc.toString());
}

/** What the draft of a file holds now (drafts.ts). */
function draftNow(id: string): DraftNow | null {
  const tab = getTab(id);
  const s = stateOf(id);
  if (!tab || !s || tab.binary || tab.truncated || tab.loading) return null;
  return { text: s.doc.toString(), baseSha: tab.isNew ? null : tab.sha, dirty: tab.dirty };
}

function onChange(id: string, state: EditorState): void {
  const base = saved.get(id);
  const dirty = !base || base.length !== state.doc.length || !base.eq(state.doc);
  const tab = getTab(id);
  if (tab && tab.dirty !== dirty) patchTab(id, { dirty });
  if (tab && !tab.binary && !tab.truncated) scheduleDraft(tab.repoId, tab.path, () => draftNow(id));
  if (tab) hostEdited(tab.repoId, tab.path, state.doc);
  if (tab && hasServer(tab.repoId, tab.path)) {
    window.clearTimeout(changeTimers.get(id));
    changeTimers.set(
      id,
      window.setTimeout(() => {
        changeTimers.delete(id);
        const s = stateOf(id);
        if (s) lspChange(tab.repoId, tab.path, s.doc.toString());
      }, 250),
    );
  }
}

function extensions(tab: CodeTab): Extension[] {
  const id = tab.id;
  return [
    // First: it sees a key before the keys of Vim take it.
    readOnlyC.of(readOnlyExt(!canWrite(tab), askOf(tab))),
    vimC.of(vimOf(id)),
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightSpecialChars(),
    history(),
    foldGutter({ markerDOM: foldMarker }),
    drawSelection(),
    // The pane cuts what stands outside it: hover help on the first lines opens below them.
    tooltips({ tooltipSpace: (view) => view.dom.getBoundingClientRect() }),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    indentOnInput(),
    indentC.of(indentUnit.of('  ')),
    bracketMatching(),
    closeBrackets(),
    rectangularSelection(),
    crosshairCursor(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    lintGutter(),
    search({ top: true }),
    keymap.of([
      // The run keys of Atman. Without a handler they do what they do by default.
      { key: 'Mod-Enter', run: () => runHandler?.(id, 'cell') ?? false },
      { key: 'Shift-Enter', run: () => runHandler?.(id, 'cell-next') ?? false },
      { key: 'F9', run: () => runHandler?.(id, 'selection') ?? false },
      { key: 'F5', run: () => runHandler?.(id, 'file') ?? false },
      { key: 'Mod-i', run: () => runHandler?.(id, 'help') ?? false },
      {
        key: 'Mod-s',
        preventDefault: true,
        run: () => {
          void save(id);
          return true;
        },
      },
      {
        key: 'F12',
        run: (v) => {
          void definition(id, v.state.selection.main.head);
          return true;
        },
      },
      {
        key: 'Shift-Alt-f',
        run: () => {
          void format(id);
          return true;
        },
      },
      ...closeBracketsKeymap,
      ...defaultKeymap,
      ...searchKeymap,
      ...historyKeymap,
      ...foldKeymap,
      ...completionKeymap,
      ...lintKeymap,
      indentWithTab,
    ]),
    languageC.of([]),
    themeC.of(currentTheme()),
    completionC.of(plainCompletion(tab.path)),
    blameC.of([]),
    lspHover(tab.repoId, tab.path, () => flushChange(id)),
    replaceSelectionInput,
    cellMarks,
    // The debugger (breakpoints, the line of the pause, values), Reach of Gusto, the risk marks of Gauge and quick fixes.
    marksC.of(devMarks(tab)),
    ...reachLens(tab),
    ...riskMarks(tab),
    ...quickFixKeys(tab),
    // Rename, implementations, callers and callees, and the signature of a call (language servers).
    ...symbolKeys(tab),
    signatureHelp(tab.repoId, tab.path, () => flushChange(id)),
    // Pulse: the request page of a .http file (its decorations, the answer, ⌘↩).
    ...pulseMarks(tab),
    // What your extensions draw and give.
    ...hostMarks(tab),
    indentGuides,
    currentCell(() => (runHandler ? (_view, kind) => void runHandler?.(id, kind) : null)),
    EditorView.domEventHandlers({
      mousedown: (e, v) => {
        if (!(e.metaKey || e.ctrlKey) || e.button !== 0) return false;
        const pos = v.posAtCoords({ x: e.clientX, y: e.clientY });
        if (pos === null) return false;
        e.preventDefault();
        void definition(id, pos);
        return true;
      },
    }),
    EditorView.updateListener.of((u) => {
      if (u.docChanged) onChange(id, u.state);
    }),
  ];
}

/** Show a tab in the view of a group. */
export function attachView(group: 0 | 1, v: EditorView | null, id: string | null): void {
  const g = groups[group];
  // Keep the live state of the file in front, also when the same file shows again:
  // a change that went to the view (for example its language) must stay.
  if (g.view && g.shown) states.set(g.shown, g.view.state);
  // A file shows in one group at a time: the other group lets it go.
  if (id) {
    for (const o of groups) {
      if (o === g || o.shown !== id) continue;
      if (o.view) states.set(id, o.view.state);
      o.shown = null;
    }
  }
  g.view = v;
  g.shown = id;
  if (!v || !id) return;
  const s = states.get(id);
  if (!s) return;
  v.setState(s);
  // The theme and the access can change while a file is not in front.
  const tab = getTab(id);
  v.dispatch({
    effects: [
      themeC.reconfigure(currentTheme()),
      readOnlyC.reconfigure(readOnlyExt(!tab || !canWrite(tab), tab ? askOf(tab) : null)),
    ],
  });
  applyJump(id);
}

function applyJump(id: string): void {
  const tab = getTab(id);
  const view = viewOf(id);
  if (!tab?.jump || !view) return;
  const doc = view.state.doc;
  const line = Math.min(Math.max(1, tab.jump.line), doc.lines);
  const at = Math.min(doc.line(line).from + Math.max(0, tab.jump.column - 1), doc.line(line).to);
  view.dispatch({
    selection: EditorSelection.cursor(at),
    effects: EditorView.scrollIntoView(at, { y: 'center' }),
  });
  patchTab(id, { jump: null });
  view.focus();
}

async function read(repoId: string, path: string) {
  return kernel.call<{
    path: string;
    content: string;
    encoding: 'utf8' | 'base64';
    truncated: boolean;
    sha: string | null;
    size: number;
  }>('fs.read', { repoId, path, maxBytes: MAX_BYTES });
}

/** Show a loaded file in the view of its group, when the IDE in front has it in front. */
function reattach(id: string): void {
  const tab = getTab(id);
  const s = useCode.getState();
  if (!tab?.ides.includes(s.ide)) return;
  const group = groupIn(tab, s.ide);
  const g = groups[group];
  if (g.view && s.groupActive[group] === id) attachView(group, g.view, id);
}

/**
 * Open a file in a tab of the IDE in front, or bring its tab to the front. A
 * line and a column (1-based) show that place.
 */
export async function openFile(
  repoId: string,
  path: string,
  line?: number,
  column?: number,
): Promise<void> {
  const id = tabId(repoId, path);
  const jump = line ? { line, column: column ?? 1, n: Date.now() } : null;
  const existing = getTab(id);
  showTab(id, repoId);
  if (existing) {
    if (jump) {
      patchTab(id, { jump });
      applyJump(id);
    }
    return;
  }
  const tab: CodeTab = {
    id,
    repoId,
    path,
    loading: true,
    error: null,
    binary: false,
    truncated: false,
    sha: null,
    isNew: false,
    dirty: false,
    saving: false,
    conflict: null,
    jump,
    group: groupsOf(useCode.getState().ide) === 2 ? useCode.getState().focus : 0,
    ides: [useCode.getState().ide],
  };
  useCode.setState((s) => ({ tabs: [...s.tabs, tab] }));
  try {
    const r = await read(repoId, path);
    if (r.encoding === 'base64') {
      patchTab(id, { loading: false, binary: true });
      return;
    }
    const loaded = { ...tab, loading: false, truncated: r.truncated, sha: r.sha };
    const state = EditorState.create({ doc: r.content, extensions: extensions(loaded) });
    states.set(id, state);
    saved.set(id, state.doc);
    patchTab(id, { loading: false, truncated: r.truncated, sha: r.sha });
    const lang = await languageOf(path);
    if (lang) update(id, { effects: languageC.reconfigure(lang) });
    reattach(id);
    hostOpen(repoId, { path, doc: stateOf(id)?.doc ?? state.doc, dirty: false });
    await startLsp(id);
  } catch (error) {
    patchTab(id, { loading: false, error: (error as Error).message });
  }
}

/** Open the file in its language server, when the repo allows it. */
export async function startLsp(id: string): Promise<void> {
  const tab = getTab(id);
  const s = stateOf(id);
  if (!tab || !s || tab.binary || tab.truncated) return;
  if (useAccess.getState().repos[tab.repoId]?.write !== true) return;
  if (hasServer(tab.repoId, tab.path)) return;
  if (await lspOpen(tab.repoId, tab.path, s.doc.toString())) fullCompletion(id);
  applyDiagnostics(id);
}

/** The completions of the language server and of your extensions, and your snippets. */
function fullCompletion(id: string): void {
  const tab = getTab(id);
  if (!tab) return;
  update(id, {
    effects: completionC.reconfigure(
      autocompletion({
        override: [
          lspCompletion(tab.repoId, tab.path, () => flushChange(id)),
          snippetCompletion(tab.path),
        ],
      }),
    ),
  });
}

// An extension began or stopped to help with a file: its completions come or go.
useHomes.subscribe((s, before) => {
  if (s.homes === before.homes) return;
  for (const tab of useCode.getState().tabs) {
    const [now, was] = [
      s.homes[tab.repoId]?.can[tab.path],
      before.homes[tab.repoId]?.can[tab.path],
    ];
    if (now === was || !stateOf(tab.id) || hasServer(tab.repoId, tab.path)) continue;
    if (Boolean(now?.Completion) === Boolean(was?.Completion)) continue;
    if (now?.Completion) fullCompletion(tab.id);
    else update(tab.id, { effects: completionC.reconfigure(plainCompletion(tab.path)) });
  }
});

/** Save a file. With "format on save", the language server formats it first. */
export async function save(id: string, overwrite = false): Promise<boolean> {
  const tab = getTab(id);
  if (!tab || tab.loading || tab.binary || tab.saving) return false;
  if (
    useAccess.getState().repos[tab.repoId]?.write !== true &&
    !(await allowAccess(tab.repoId, 'write', 'A save changes the file on disk.'))
  )
    return false;
  // Moss shows only the first part of a very large file: a save would cut the file on disk.
  if (tab.truncated) {
    toast(`Moss shows only the first part of ${tab.path}, so it does not save it.`, {
      tone: 'error',
    });
    return false;
  }
  // A file on disk is saved only against the version that you opened (its SHA-256).
  if (!tab.isNew && !overwrite && !tab.sha) {
    toast(`Read ${tab.path} again before you save it.`, { tone: 'error' });
    return false;
  }
  if (!overwrite) {
    await fixOnSave(id);
    if (useCode.getState().formatOnSave) await format(id, true);
    await beforeSave(id);
  }
  const s = stateOf(id);
  if (!s) return false;
  const text = s.doc.toString();
  patchTab(id, { saving: true });
  try {
    const base = overwrite ? (tab.conflict?.sha ?? null) : tab.sha;
    const r = await kernel.call<{ sha: string }>('fs.write', {
      repoId: tab.repoId,
      path: tab.path,
      content: text,
      ...((tab.conflict?.gone && overwrite) || tab.isNew ? { create: true } : { baseSha: base }),
    });
    saved.set(id, s.doc);
    logOutput(`Saved ${tab.path}${tab.isNew ? ' (a new file)' : ''}.`);
    const dirty = !(stateOf(id)?.doc.eq(s.doc) ?? true);
    patchTab(id, { sha: r.sha, isNew: false, dirty, conflict: null });
    // The saved text needs no draft. A change during the save gets a new draft.
    forgetDraft(tab.repoId, tab.path);
    if (dirty) scheduleDraft(tab.repoId, tab.path, () => draftNow(id));
    hostSaved(tab.repoId, tab.path);
    return true;
  } catch (error) {
    const e = error as KernelCallError;
    logOutput(`The save of ${tab.path} stopped: ${e.message}`);
    if (e.code === 'E_CONFLICT' && tab.isNew) {
      toast(`${tab.path} is on disk now. Moss did not write over it.`, { tone: 'error' });
    } else if (e.code === 'E_CONFLICT') {
      patchTab(id, {
        conflict: { sha: (e.details?.sha as string | undefined) ?? null, gone: false },
      });
    } else if (e.code === 'E_NOT_FOUND') {
      patchTab(id, { conflict: { sha: null, gone: true } });
    } else {
      toast(neededConsent(e) ? 'Allow changes for this repo first.' : e.message, { tone: 'error' });
    }
    return false;
  } finally {
    patchTab(id, { saving: false });
  }
}

/** A wait that ends: an extension that hangs does not hold a save. */
const within = <T>(ms: number, p: Promise<T>): Promise<T | null> =>
  Promise.race([p, new Promise<null>((r) => window.setTimeout(() => r(null), ms))]);

/** The fixes that the project wants at each save ("editor.codeActionsOnSave"), from your extensions. */
async function fixOnSave(id: string): Promise<void> {
  const tab = getTab(id);
  if (!tab) return;
  for (const kind of canOf(tab.repoId, tab.path)?.onSave ?? []) {
    const s = stateOf(id);
    if (!s || !canOf(tab.repoId, tab.path)?.CodeActions) return;
    flushChange(id);
    const r = await within(
      3000,
      hostAsk<unknown[]>(tab.repoId, 'textDocument/codeAction', {
        textDocument: { path: tab.path, external: null },
        range: { start: positionOf(s.doc, 0), end: positionOf(s.doc, s.doc.length) },
        context: { diagnostics: [], only: [kind], triggerKind: 2 },
      }).catch(() => null),
    );
    for (const raw of Array.isArray(r) ? r : []) {
      const item = { ...(raw as object), ext: true };
      const full = (raw as { edit?: unknown }).edit
        ? item
        : await within(
            3000,
            lspRequest(tab.repoId, tab.path, 'codeAction/resolve', { item }).catch(() => null),
          );
      const edit = fixActions([full])[0]?.edit;
      const now = stateOf(id);
      const changes = edit && now ? rebased(now, s.doc, editParts(edit, tab.path).front) : null;
      if (changes && !changes.empty) update(id, { changes, userEvent: 'input.format' });
    }
  }
}

/** Let your extensions change a file before it is written, for example the space at the end of its lines. */
async function beforeSave(id: string): Promise<void> {
  const tab = getTab(id);
  if (!tab || !canOf(tab.repoId, tab.path)) return;
  flushChange(id);
  const doc = stateOf(id)?.doc;
  const edits = await within(
    2500,
    hostAsk<TextEdit[]>(tab.repoId, 'moss/willSave', {
      path: tab.path,
      external: null,
      reason: 1,
    }).catch(() => null),
  );
  const now = stateOf(id);
  if (!edits?.length || !doc || !now) return;
  const changes = rebased(now, doc, edits);
  if (changes && !changes.empty) update(id, { changes, userEvent: 'input.format' });
}

/** Read the file from disk again. Changes in the tab go away. */
export async function reload(id: string): Promise<void> {
  const tab = getTab(id);
  const s = stateOf(id);
  if (!tab || !s) return;
  try {
    const r = await read(tab.repoId, tab.path);
    const head = Math.min(s.selection.main.head, r.content.length);
    update(id, {
      changes: { from: 0, to: s.doc.length, insert: r.content },
      selection: EditorSelection.cursor(head),
    });
    const now = stateOf(id);
    if (now) saved.set(id, now.doc);
    patchTab(id, { sha: r.sha, dirty: false, conflict: null, truncated: r.truncated });
    forgetDraft(tab.repoId, tab.path);
  } catch (error) {
    if ((error as KernelCallError).code === 'E_NOT_FOUND')
      patchTab(id, { conflict: { sha: null, gone: true } });
    else toast((error as Error).message, { tone: 'error' });
  }
}

/**
 * Close a tab of the IDE in front. When the other IDE has the file open too,
 * the file stays open there, with its changes. Else a tab with changes asks
 * first (see ClosePrompt).
 */
export function closeTab(id: string, force = false): void {
  const tab = getTab(id);
  const ide = useCode.getState().ide;
  if (!tab) return;
  const others = tab.ides.filter((i) => i !== ide);
  const last = others.length === 0;
  if (last && tab.dirty && !force) {
    useCode.setState({ closing: id });
    return;
  }
  if (last) {
    window.clearTimeout(changeTimers.get(id));
    changeTimers.delete(id);
    lspClose(tab.repoId, tab.path);
    hostClose(tab.repoId, tab.path);
    states.delete(id);
    saved.delete(id);
    // The changes of the file go away with its last tab.
    forgetDraft(tab.repoId, tab.path);
  }
  for (const g of groups) {
    if (g.shown !== id) continue;
    // The other IDE keeps the text, the undo history and the cursor.
    if (!last && g.view) states.set(id, g.view.state);
    g.shown = null;
  }
  useCode.setState((s) => {
    const group = groupIn(tab, s.ide);
    const tabs = last
      ? s.tabs.filter((t) => t.id !== id)
      : s.tabs.map((t) => (t.id === id ? { ...t, ides: others } : t));
    // The group of the tab shows its neighbor: a file of the same repo.
    const same = s.tabs.filter(
      (t) =>
        t.ides.includes(s.ide) &&
        groupIn(t, s.ide) === group &&
        (t.repoId === tab.repoId || t.id === id),
    );
    const at = same.findIndex((t) => t.id === id);
    const left = same.filter((t) => t.id !== id);
    const next = left[Math.max(0, at - 1)]?.id ?? null;
    const groupActive: [string | null, string | null] = [...s.groupActive];
    if (groupActive[group] === id) groupActive[group] = next;
    const active =
      s.active === id ? (groupActive[s.focus] ?? groupActive[0] ?? groupActive[1]) : s.active;
    return { tabs, active, groupActive, closing: s.closing === id ? null : s.closing };
  });
}

/**
 * Close a file in all IDEs, with no question: the file is gone or has a new
 * name (a remove or a rename in the tree). Its changes go away.
 */
export function closeEverywhere(id: string): void {
  const tab = getTab(id);
  if (!tab) return;
  window.clearTimeout(changeTimers.get(id));
  changeTimers.delete(id);
  lspClose(tab.repoId, tab.path);
  hostClose(tab.repoId, tab.path);
  states.delete(id);
  saved.delete(id);
  forgetDraft(tab.repoId, tab.path);
  for (const g of groups) if (g.shown === id) g.shown = null;
  useCode.setState((s) => {
    const drop = (v: string | null) => (v === id ? null : v);
    const pair = (v: [string | null, string | null]): [string | null, string | null] => [
      drop(v[0]),
      drop(v[1]),
    ];
    const groupActive = pair(s.groupActive);
    const parked = Object.fromEntries(
      Object.entries(s.parked).map(([ide, v]) => [
        ide,
        { ...v, active: drop(v.active), groupActive: pair(v.groupActive) },
      ]),
    );
    return {
      tabs: s.tabs.filter((t) => t.id !== id),
      groupActive,
      parked,
      active:
        s.active === id ? (groupActive[s.focus] ?? groupActive[0] ?? groupActive[1]) : s.active,
      closing: s.closing === id ? null : s.closing,
    };
  });
}

/** Format a file with its language server. */
export async function format(id: string, quiet = false): Promise<void> {
  const tab = getTab(id);
  const s = stateOf(id);
  if (!tab || !s || !canWrite(tab)) return;
  try {
    const edits = await lspFormatEdits(tab.repoId, tab.path, s, () => flushChange(id));
    if (!edits) {
      if (!quiet) toast('Nothing on this Mac formats this file. An extension of its language can.');
      return;
    }
    const now = stateOf(id);
    if (!now || now.doc !== s.doc) return;
    const changes = changesOf(now.doc, edits);
    if (changes.length > 0) update(id, { changes });
  } catch (error) {
    if (!quiet) toast((error as Error).message, { tone: 'error' });
  }
}

/** Go to the definition of the name at a place. */
export async function definition(id: string, pos: number): Promise<void> {
  const tab = getTab(id);
  const s = stateOf(id);
  if (!tab || !s) return;
  try {
    const place = await lspDefinition(tab.repoId, tab.path, s, pos, () => flushChange(id));
    if (!place) {
      toast('Moss found no definition here.');
      return;
    }
    if (place.path) await openFile(tab.repoId, place.path, place.line + 1, place.character + 1);
    else toast(`The definition is in ${place.external ?? 'a file'}, outside the repo.`);
  } catch (error) {
    toast((error as Error).message, { tone: 'error' });
  }
}

function applyDiagnostics(id: string): void {
  const tab = getTab(id);
  const s = stateOf(id);
  if (!tab || !s) return;
  const list: Diagnostic[] = useLsp.getState().diagnostics[id] ?? [];
  const doc = s.doc;
  const out: CmDiagnostic[] = list.map((d) => {
    const from = offsetOf(doc, d.range.start);
    const to = Math.max(from, offsetOf(doc, d.range.end));
    return {
      from,
      to,
      severity: severityOf(d.severity),
      message: d.message,
      ...(d.source ? { source: d.source } : {}),
    };
  });
  update(id, setDiagnostics(s, out));
}

/** The files with a state, in front or not. */
const openIds = (): Set<string> =>
  new Set([...states.keys(), ...groups.map((g) => g.shown).filter((x): x is string => x !== null)]);

/** The theme of the IDE in front, for all files. */
let shownTheme: Extension | null = null;

function applyTheme(): void {
  const theme = currentTheme();
  for (const id of openIds()) update(id, { effects: themeC.reconfigure(theme) });
  // The editors fade into the new colors, as the chrome of Moss does.
  if (
    shownTheme &&
    shownTheme !== theme &&
    !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  ) {
    for (const g of groups)
      g.view?.dom.animate([{ opacity: 0.5 }, { opacity: 1 }], {
        duration: 360,
        easing: 'ease-out',
      });
  }
  shownTheme = theme;
}

/** The access of a repo changed: read-only on or off, and the language servers. */
export function applyAccess(): void {
  for (const tab of useCode.getState().tabs) {
    if (!stateOf(tab.id)) continue;
    update(tab.id, { effects: readOnlyC.reconfigure(readOnlyExt(!canWrite(tab), askOf(tab))) });
    if (canWrite(tab)) void startLsp(tab.id);
    else update(tab.id, { effects: completionC.reconfigure(plainCompletion(tab.path)) });
  }
}

// A server that was just installed (or removed): the files that open without a server try again.
onServersChanged(() => applyAccess());

/** Blame: the last commit of each line, in a gutter. */
class BlameMarker extends GutterMarker {
  readonly text: string;
  readonly title: string;
  constructor(text: string, title: string) {
    super();
    this.text = text;
    this.title = title;
  }
  override eq(other: BlameMarker): boolean {
    return other.text === this.text && other.title === this.title;
  }
  override toDOM(): Node {
    const el = document.createElement('span');
    el.className = 'rumi-blame';
    el.textContent = this.text;
    el.title = this.title;
    return el;
  }
}

export async function showBlame(id: string, on: boolean): Promise<void> {
  const tab = getTab(id);
  if (!tab || !stateOf(id)) return;
  if (!on) {
    update(id, { effects: blameC.reconfigure([]) });
    return;
  }
  if (tab.dirty) {
    toast('Blame shows the saved file. Save your changes first.');
    return;
  }
  try {
    const r = await kernel.call<{
      lines: Array<{ commit: string; line: number }>;
      commits: Record<string, { author: string; time: number; summary: string }>;
    }>('git.blame', { repoId: tab.repoId, path: tab.path }, 60_000);
    const markers = new Map<number, BlameMarker>();
    let last = '';
    for (const l of r.lines) {
      if (l.commit === last) continue;
      last = l.commit;
      const c = r.commits[l.commit];
      const zero = /^0+$/.test(l.commit);
      const who = zero ? 'You' : ((c?.author ?? '').split(' ')[0] ?? '');
      const when = c?.time ? new Date(c.time * 1000).toISOString().slice(0, 10) : '';
      markers.set(
        l.line,
        new BlameMarker(
          zero ? 'not committed' : `${l.commit.slice(0, 7)} ${who}`,
          zero
            ? 'This line is not in a commit yet.'
            : `${c?.summary ?? ''}\n${c?.author ?? ''} · ${when}`,
        ),
      );
    }
    update(id, {
      effects: blameC.reconfigure(
        gutter({
          class: 'cm-blame-gutter',
          lineMarker: (v, line) => markers.get(v.state.doc.lineAt(line.from).number) ?? null,
        }),
      ),
    });
  } catch (error) {
    toast((error as Error).message, { tone: 'error' });
  }
}

/** A tab for a new file. The text is an unsaved edit; the first save makes the file. */
async function openNewFile(repoId: string, path: string, content: string): Promise<void> {
  const id = tabId(repoId, path);
  const tab: CodeTab = {
    id,
    repoId,
    path,
    loading: false,
    error: null,
    binary: false,
    truncated: false,
    sha: null,
    isNew: true,
    dirty: true,
    saving: false,
    conflict: null,
    jump: { line: 1, column: 1, n: Date.now() },
    group: groupsOf(useCode.getState().ide) === 2 ? useCode.getState().focus : 0,
    ides: [useCode.getState().ide],
  };
  const state = EditorState.create({ doc: content, extensions: extensions(tab) });
  states.set(id, state);
  saved.set(id, EditorState.create({ doc: '' }).doc);
  useCode.setState((s) => ({ tabs: [...s.tabs, tab] }));
  showTab(id, repoId);
  scheduleDraft(repoId, path, () => draftNow(id));
  const lang = await languageOf(path);
  if (lang) update(id, { effects: languageC.reconfigure(lang) });
  reattach(id);
  hostOpen(repoId, { path, doc: stateOf(id)?.doc ?? state.doc, dirty: true });
}

/**
 * Put a change that Claude suggests into the editor as an unsaved edit. Each
 * edit replaces its old text, which must be in the file once. You review the
 * change, then save it (Command-S) or undo it (Command-Z).
 */
export async function applySuggestion(
  repoId: string,
  change: { path: string; isNew: boolean; edits: Array<{ old: string; new: string }> },
): Promise<void> {
  const id = tabId(repoId, change.path);
  const exists = `${change.path} is on disk now, so Moss does not replace it. Ask Claude again.`;
  // A tab of a file on disk is not the new file that Claude suggested.
  if (change.isNew && getTab(id) && !getTab(id)?.isNew) throw new Error(exists);
  if (change.isNew && !getTab(id)) {
    let onDisk = true;
    try {
      await read(repoId, change.path);
    } catch (error) {
      if ((error as KernelCallError).code !== 'E_NOT_FOUND') throw error;
      onDisk = false;
    }
    if (!onDisk) {
      await openNewFile(repoId, change.path, change.edits[0]?.new ?? '');
      return;
    }
    // Claude suggested a new file, but a file with this name came since: Rumi does not replace it.
    throw new Error(exists);
  }
  await openFile(repoId, change.path);
  const tab = getTab(id);
  const s = stateOf(id);
  if (!tab || !s || tab.binary || tab.error) {
    throw new Error(tab?.error ?? `Moss cannot open ${change.path} as text.`);
  }
  const before = s.doc.toString();
  let after = before;
  if (change.isNew) after = change.edits[0]?.new ?? '';
  else {
    for (const [i, e] of change.edits.entries()) {
      const at = after.indexOf(e.old);
      if (at < 0 || after.indexOf(e.old, at + 1) >= 0) {
        throw new Error(
          `The file changed after Claude read it: edit ${i + 1} does not fit now. Ask Claude again.`,
        );
      }
      after = after.slice(0, at) + e.new + after.slice(at + e.old.length);
    }
  }
  if (after === before) return;
  const line = replaceText(id, after, 'input.suggestion');
  patchTab(id, { jump: { line, column: 1, n: Date.now() } });
  applyJump(id);
}

/**
 * Put a new text into an open file as one change (one undo step), from the
 * first to the last different character. It returns the line of the first change.
 */
function replaceText(id: string, after: string, userEvent: string): number {
  const s = stateOf(id);
  if (!s) return 1;
  const before = s.doc.toString();
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  while (
    tail < before.length - head &&
    tail < after.length - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  )
    tail++;
  const line = s.doc.lineAt(head).number;
  update(id, {
    changes: {
      from: head,
      to: before.length - tail,
      insert: after.slice(head, after.length - tail),
    },
    userEvent,
  });
  // A state with no view has no update listener: mark the change here.
  const now = stateOf(id);
  if (now) onChange(id, now);
  return line;
}

/**
 * Open a file again with its draft (restore.ts): the text of the draft is an
 * unsaved edit. When the file changed on disk after the edit started, or is
 * gone, the tab shows the conflict, and a save does not write over the disk.
 * It returns false when the file needs no draft or cannot take it.
 */
export async function restoreDraft(
  repoId: string,
  path: string,
  text: string,
  baseSha: string | null,
): Promise<boolean> {
  const id = tabId(repoId, path);
  if (getTab(id)) return false;
  let disk: { content: string; sha: string | null; encoding: string; truncated: boolean } | null =
    null;
  try {
    disk = await read(repoId, path);
  } catch (error) {
    if ((error as KernelCallError).code !== 'E_NOT_FOUND') throw error;
  }
  if (!disk) {
    // The file is gone, or it was a new file: the tab is a new file with the text.
    await openNewFile(repoId, path, text);
    if (baseSha !== null) patchTab(id, { conflict: { sha: null, gone: true } });
    markKept(repoId, path);
    return true;
  }
  if (disk.encoding === 'base64' || disk.truncated) return false;
  if (disk.content === text) {
    forgetDraft(repoId, path);
    return false;
  }
  await openFile(repoId, path);
  const tab = getTab(id);
  if (!tab || tab.binary || tab.error || !stateOf(id)) return false;
  replaceText(id, text, 'input.draft');
  if (baseSha === null || tab.sha !== baseSha)
    // A save goes against the version of the edit, so it stops and asks.
    patchTab(id, { sha: baseSha, conflict: { sha: tab.sha, gone: false } });
  markKept(repoId, path);
  return true;
}

/** When a file changes on disk: reload it, or mark a conflict when the tab has changes. */
export async function checkDisk(repoId: string, paths: string[]): Promise<void> {
  const tabs = useCode
    .getState()
    .tabs.filter((t) => t.repoId === repoId && !t.loading && !t.binary && !t.saving && !t.isNew)
    .filter((t) => paths.length === 0 || paths.includes(t.path));
  for (const tab of tabs) {
    try {
      const r = await read(tab.repoId, tab.path);
      const now = getTab(tab.id);
      if (!now || now.saving || r.sha === now.sha) continue;
      if (now.dirty) patchTab(tab.id, { conflict: { sha: r.sha, gone: false } });
      else await reload(tab.id);
    } catch (error) {
      if ((error as KernelCallError).code === 'E_NOT_FOUND') {
        patchTab(tab.id, { conflict: { sha: null, gone: true } });
      }
    }
  }
}

// Each IDE has its own theme. Its theme "auto" follows the desktop: Dark or Pastel.
useMoss.subscribe((s, before) => {
  if (s.themes !== before.themes || s.desktop !== before.desktop) applyTheme();
});

useCode.subscribe((s, before) => {
  if (s.ide !== before.ide) applyTheme();
});

useAccess.subscribe((s, before) => {
  if (s.repos !== before.repos) applyAccess();
});

useLsp.subscribe((s, before) => {
  if (s.diagnostics === before.diagnostics) return;
  for (const id of Object.keys(s.diagnostics)) {
    if (s.diagnostics[id] !== before.diagnostics[id] && getTab(id)) applyDiagnostics(id);
  }
});

kernel.onEvent((e) => {
  if (e.event !== 'fs.changed') return;
  const d = e.data as { repoId: string; paths: string[] };
  if (useCode.getState().tabs.some((t) => t.repoId === d.repoId)) void checkDisk(d.repoId, d.paths);
});
