/**
 * What an extension asks Moss to do, and the life of the home of the extensions.
 *
 * - The home runs for the project in front, when at least one extension may run its code and the project
 *   allows changes and terminals. It starts again after a change of your extensions.
 * - The extensions know the editors on the screen, with their selections, and the theme.
 * - Each question of an extension ("moss/ask") has its answer here. What draws is in HostLayer.tsx.
 */
import { snippet, startCompletion } from '@codemirror/autocomplete';
import * as edit from '@codemirror/commands';
import { foldAll, unfoldAll } from '@codemirror/language';
import { EditorSelection } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { type KernelCallError, kernel, openUrl } from '@engine';
import { allowAccess, useAccess } from '../../kernel/access.ts';
import { useWorld } from '../../kernel/world.ts';
import { putTerm, setActiveTerm, type TermRow } from '../../terminal/store.ts';
import { viewFor } from '../applyedit.ts';
import { offsetOf, positionOf, type Range, type TextEdit } from '../convert.ts';
import { startProgram } from '../debugkeys.ts';
import {
  change,
  closeEverywhere,
  closeTab,
  format,
  openFile,
  save,
  setIndent,
  stateOf,
  update,
  viewOf,
} from '../docs.ts';
import { ideDef, isIde } from '../ides.ts';
import { launchTarget, loadLaunch } from '../launchjson.ts';
import { getServer, onServersChanged, useLsp } from '../lsp.ts';
import { themeOf, useMoss } from '../moss.ts';
import {
  addCell,
  clearAll,
  interruptKernel,
  runAll,
  runFocus,
  saveNotebook,
  useNotebooks,
} from '../notebook/docs.ts';
import {
  editNotebook,
  followNotebooks,
  saveFor,
  showNotebook,
  syncNotebooks,
} from '../notebook/follow.ts';
import { showSide } from '../pins/store.ts';
import { getTab, showTab, tabId, useCode } from '../store.ts';
import { themeDef } from '../themes.ts';
import {
  dropAll,
  dropNote,
  dropPage,
  type Note,
  type Page,
  putNote,
  putPage,
  type Quick,
  useAsks,
} from './ask.ts';
import { changedSince, rebased } from './history.ts';
import {
  fromYou,
  homeOf,
  hostAsk,
  hostFlush,
  hostTell,
  isOpenInHost,
  type Look,
  mayRise,
  onHost,
  onHostStart,
  patchHome,
  startHost,
  stopHost,
  textAt,
  useHomes,
  youActed,
} from './host.ts';
import { useExtensions } from './installed.ts';
import { keyOf } from './keys.ts';
import type { DecorKind } from './look.ts';
import { type DecorItem, drawn, type How, keepKind, onMoved, wipe, wipeAll } from './marks.ts';
import type { HostEdit } from './notebooks.ts';
import { templateOf } from './snippet.ts';
import { openStore, showDetail } from './store.ts';
import { treeChanged } from './trees.ts';
import { type OwnColor, vscodeColors } from './vscodecolors.ts';

type Params = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const idOf = (repoId: string, p: Params): string | null => {
  const path = str(p.path);
  return path ? tabId(repoId, path) : null;
};

// ---- The theme and the settings that they read ------------------------------------------------------------------

/** The colors that the extensions of a project name themselves. */
const ownColors = new Map<string, OwnColor[]>();

const themeNow = (): string => themeOf(useCode.getState().ide);

function lookFor(repoId: string): Look {
  const theme = themeNow();
  const def = themeDef(theme);
  return {
    theme: def.dark ? 'dark' : 'light',
    colors: vscodeColors(theme, ownColors.get(repoId)),
    settings: {
      'workbench.colorTheme': def.label,
      'editor.tabSize': 2,
      'editor.insertSpaces': true,
      'editor.detectIndentation': false,
      'editor.formatOnSave': useCode.getState().formatOnSave,
      'editor.fontSize': 13,
      'files.autoSave': 'off',
      'files.eol': '\n',
    },
  };
}

/** The names of the colors of VS Code, for what the extensions draw in the text. */
function paintRoot(repoId: string): void {
  const root = document.documentElement.style;
  for (const [k, v] of Object.entries(vscodeColors(themeNow(), ownColors.get(repoId))))
    root.setProperty(`--vscode-${k}`, v);
}

// ---- The editors ------------------------------------------------------------------------------------------------

let how: How = 'keys';
let editorsTimer: number | undefined;

function tellEditors(repoId: string): void {
  const s = useCode.getState();
  const ids = [...new Set([s.groupActive[0], s.groupActive[1], s.active])].filter(
    (x) => x !== null,
  );
  const editors = ids.flatMap((id) => {
    const tab = getTab(id);
    const view = viewOf(id);
    if (!tab || !view || tab.repoId !== repoId || !isOpenInHost(repoId, tab.path)) return [];
    hostFlush(repoId, tab.path);
    const { state, viewport } = view;
    const { main, ranges } = state.selection;
    return [
      {
        path: tab.path,
        external: null,
        // The main one first, as VS Code has it.
        selections: [main, ...ranges.filter((r) => r !== main)].slice(0, 100).map((r) => ({
          anchor: positionOf(state.doc, r.anchor),
          active: positionOf(state.doc, r.head),
        })),
        visible: [
          state.doc.lineAt(viewport.from).number - 1,
          state.doc.lineAt(Math.min(viewport.to, state.doc.length)).number - 1,
        ],
        by: how,
      },
    ];
  });
  const front = s.active ? getTab(s.active) : undefined;
  const active = editors.find((e) => e.path === front?.path && front?.repoId === repoId);
  hostTell(repoId, 'moss/editors', {
    active: active ? { path: active.path, external: null } : null,
    editors,
  });
}

function editorsSoon(repoId: string, by: How, ms = 80): void {
  how = by;
  window.clearTimeout(editorsTimer);
  editorsTimer = window.setTimeout(() => tellEditors(repoId), ms);
}

// ---- What they draw ---------------------------------------------------------------------------------------------

interface Drawn {
  repoId: string;
  id: string;
  key: string;
  items: readonly DecorItem[];
  doc: ReturnType<typeof textAt>;
}

/** What is drawn now, to draw it again in the other theme. */
const drawings = new Map<string, Drawn>();

function draw(d: Drawn): void {
  const state = stateOf(d.id);
  if (!state) return;
  const effect = drawn(state, { ...d, theme: themeNow() });
  if (effect) update(d.id, { effects: effect });
}

function clearDrawings(repoId: string): void {
  for (const [k, d] of drawings) if (d.repoId === repoId) drawings.delete(k);
  for (const tab of useCode.getState().tabs) {
    const state = tab.repoId === repoId ? stateOf(tab.id) : undefined;
    const effects = state ? wipeAll(state) : [];
    if (effects.length) update(tab.id, { effects });
  }
}

// ---- Terminals --------------------------------------------------------------------------------------------------

interface Term {
  repoId: string;
  real: Promise<string | null>;
}

const terms = new Map<string, Term>();
const quote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);

function terminal(repoId: string, p: Params): void {
  const key = `${repoId}:${p.id}`;
  if (p.open) {
    const open = async (): Promise<string | null> => {
      try {
        const r = await kernel.call<{ terminal: TermRow }>('term.open', {
          repoId,
          cols: 100,
          rows: 12,
          shell: 'default',
          ...(str(p.path) ? { cwd: p.path } : {}),
        });
        putTerm(r.terminal);
        // What the extension wants to be set, as you would type it. A space first keeps it out of the history.
        const env = Object.entries((p.env as Record<string, string> | undefined) ?? {});
        const lines = env
          .filter(([k]) => /^[A-Za-z_]\w*$/.test(k))
          .map(([k, v]) => `export ${k}=${quote(v)}`);
        const shell = str(p.shell);
        if (shell && !/\/(zsh|bash|sh|fish)$/.test(shell))
          lines.push(
            ['exec', shell, ...((p.args as string[] | undefined) ?? [])].map(quote).join(' '),
          );
        if (lines.length)
          await kernel.call('term.input', {
            repoId,
            id: r.terminal.id,
            data: ` ${lines.join('; ')}\r`,
          });
        return r.terminal.id;
      } catch (error) {
        hostTell(repoId, 'moss/terminalEnded', { id: p.id, code: null });
        putNote(plain(repoId, 'error', `The terminal did not open: ${(error as Error).message}`));
        return null;
      }
    };
    terms.set(key, { repoId, real: open() });
    return;
  }
  const t = terms.get(key);
  if (!t) return;
  // One after another: the text waits until the terminal is open.
  t.real = t.real.then(async (id) => {
    if (!id) return null;
    if (typeof p.text === 'string')
      await kernel.call('term.input', { repoId, id, data: p.text }).catch(() => {});
    if (p.show) {
      setActiveTerm(repoId, id);
      useCode.setState({ panel: true, panelTab: 'terminal' });
    }
    if (p.close) {
      terms.delete(key);
      await kernel.call('term.close', { repoId, id }).catch(() => {});
      return null;
    }
    return id;
  });
}

kernel.onEvent((e) => {
  if (e.event !== 'term.exit' && e.event !== 'term.closed') return;
  const d = e.data as { id: string; exitCode?: number | null };
  for (const [key, t] of terms)
    void t.real.then((id) => {
      if (id !== d.id || !terms.delete(key)) return;
      hostTell(t.repoId, 'moss/terminalEnded', {
        id: key.slice(t.repoId.length + 1),
        code: d.exitCode ?? null,
      });
    });
});

// ---- Files ------------------------------------------------------------------------------------------------------

const call = (method: string, params: Params) => kernel.call(method, params, 30_000);

interface DocChange {
  kind?: string;
  path?: string | null;
  oldPath?: string | null;
  newPath?: string | null;
  options?: { overwrite?: boolean; ignoreIfExists?: boolean; ignoreIfNotExists?: boolean };
  textDocument?: { path?: string | null };
  edits?: TextEdit[];
}

/** Do the changes of an extension, in their order. A change of a text is an unsaved edit: ⌘Z takes it back. */
async function applyChanges(repoId: string, changes: readonly DocChange[]): Promise<boolean> {
  const front = useCode.getState().active;
  // All or nothing: a file outside the project is not Moss's to change.
  for (const c of changes) {
    const paths =
      c.kind === 'rename' ? [c.oldPath, c.newPath] : [c.kind ? c.path : c.textDocument?.path];
    if (paths.some((p) => !str(p))) return false;
  }
  for (const c of changes) {
    if (c.kind === 'create') {
      const make = { repoId, path: c.path, content: '', create: true };
      try {
        await call('fs.write', make);
      } catch (error) {
        if ((error as KernelCallError).code !== 'E_CONFLICT') throw error;
        if (!c.options?.ignoreIfExists && !c.options?.overwrite) return false;
      }
    } else if (c.kind === 'delete') {
      closeEverywhere(tabId(repoId, c.path as string));
      await call('fs.remove', { repoId, path: c.path }).catch((error) => {
        if (!c.options?.ignoreIfNotExists) throw error;
      });
    } else if (c.kind === 'rename') {
      const [from, to] = [c.oldPath as string, c.newPath as string];
      const open = getTab(tabId(repoId, from)) !== undefined;
      if (open && getTab(tabId(repoId, from))?.dirty && !(await save(tabId(repoId, from))))
        return false;
      await call('fs.rename', { repoId, from, to });
      if (open) {
        closeEverywhere(tabId(repoId, from));
        await openFile(repoId, to);
      }
    } else {
      const path = c.textDocument?.path as string;
      const id = tabId(repoId, path);
      const had = getTab(id) !== undefined;
      if (!had) await openFile(repoId, path);
      const state = stateOf(id);
      if (!state) return false;
      const changes = rebased(state, had ? textAt(repoId, path) : null, c.edits ?? []);
      if (!changes) return false;
      if (!changes.empty) change(id, { changes, userEvent: 'input.extension' });
      hostFlush(repoId, path);
    }
  }
  if (front && useCode.getState().active !== front && getTab(front)) showTab(front);
  return true;
}

async function openPlace(repoId: string, p: Params): Promise<boolean> {
  const path = str(p.path);
  const at = p.selection as Range | undefined;
  if (typeof p.text === 'string') {
    const name = path ?? str(p.external) ?? 'Text';
    putPage({
      id: `text:${name}`,
      repoId,
      title: name.split('/').pop() ?? name,
      ext: null,
      kind: 'text',
      text: p.text,
      language: str(p.language) ?? '',
    });
    return true;
  }
  if (!path) return false;
  await openFile(repoId, path);
  const id = tabId(repoId, path);
  const tab = getTab(id);
  if (!tab || tab.error) return false;
  const view = at ? await viewFor(id) : null;
  if (view && at) {
    const { doc } = view.state;
    const anchor = offsetOf(doc, at.start);
    view.dispatch({
      selection: { anchor, head: offsetOf(doc, at.end) },
      effects: EditorView.scrollIntoView(anchor, { y: 'center' }),
    });
    if (!p.keepFocus) view.focus();
  }
  return true;
}

// ---- Commands of VS Code that extensions run --------------------------------------------------------------------

type Run = (view: EditorView | null, args: readonly unknown[], repoId: string) => unknown;

const inView =
  (fn: (v: EditorView) => unknown): Run =>
  (v) =>
    v ? fn(v) : undefined;
const front =
  (fn: (id: string) => unknown): Run =>
  () => {
    const id = useCode.getState().active;
    return id ? fn(id) : undefined;
  };
/** The notebook in front, when you see one. */
const withFront = (repoId: string, fn: (key: string) => unknown): unknown => {
  const key = useNotebooks.getState().active[repoId];
  return key && ideDef(useCode.getState().ide).engine === 'notebook' ? fn(key) : undefined;
};
const saveNotebooks = async (repoId: string): Promise<void> => {
  for (const d of Object.values(useNotebooks.getState().docs))
    if (d.repoId === repoId && d.dirty) await saveNotebook(d.key);
};
const panel =
  (panelTab: 'terminal' | 'problems' | 'output'): Run =>
  () =>
    useCode.setState({ panel: true, panelTab });

const DO: Record<string, Run> = {
  'editor.action.triggerSuggest': inView(startCompletion),
  'editor.action.formatDocument': front((id) => format(id)),
  'editor.action.commentLine': inView(edit.toggleLineComment),
  'editor.action.blockComment': inView(edit.toggleBlockComment),
  'editor.action.indentLines': inView(edit.indentMore),
  'editor.action.outdentLines': inView(edit.indentLess),
  'editor.action.deleteLines': inView(edit.deleteLine),
  'editor.action.copyLinesDownAction': inView(edit.copyLineDown),
  'editor.action.copyLinesUpAction': inView(edit.copyLineUp),
  'editor.action.moveLinesDownAction': inView(edit.moveLineDown),
  'editor.action.moveLinesUpAction': inView(edit.moveLineUp),
  'editor.action.selectAll': inView(edit.selectAll),
  'editor.action.quickFix': async () => (await import('../quickfix.tsx')).openQuickFix(),
  'editor.action.rename': async () => (await import('../rename.tsx')).openRename(),
  'editor.action.goToImplementation': async () => (await import('../navigate.tsx')).goTo(),
  'editor.foldAll': inView(foldAll),
  'editor.unfoldAll': inView(unfoldAll),
  undo: inView(edit.undo),
  redo: inView(edit.redo),
  cursorLeft: inView(edit.cursorCharLeft),
  cursorRight: inView(edit.cursorCharRight),
  cursorUp: inView(edit.cursorLineUp),
  cursorDown: inView(edit.cursorLineDown),
  cursorHome: inView(edit.cursorLineBoundaryBackward),
  cursorEnd: inView(edit.cursorLineBoundaryForward),
  cursorTop: inView(edit.cursorDocStart),
  cursorBottom: inView(edit.cursorDocEnd),
  deleteLeft: inView(edit.deleteCharBackward),
  deleteRight: inView(edit.deleteCharForward),
  'default:type': (v, [text]) => {
    if (v && typeof text === 'string')
      v.dispatch({ ...v.state.replaceSelection(text), userEvent: 'input.type' });
  },
  'workbench.action.files.save': (_v, _args, repoId) => {
    const id = useCode.getState().active;
    return withFront(repoId, (key) => saveNotebook(key)) ?? (id ? save(id) : undefined);
  },
  'workbench.action.files.saveAll': async (_v, _args, repoId) => {
    for (const t of useCode.getState().tabs) if (t.dirty) await save(t.id);
    await saveNotebooks(repoId);
  },
  'workbench.action.closeActiveEditor': front((id) => closeTab(id)),
  // The commands of notebooks: for the one in front.
  'notebook.save': (_v, _args, repoId) => withFront(repoId, (key) => saveNotebook(key)),
  'notebook.execute': (_v, _args, repoId) => withFront(repoId, (key) => runAll(key)),
  'notebook.cancelExecution': (_v, _args, repoId) =>
    withFront(repoId, (key) => interruptKernel(key)),
  'notebook.clearAllCellsOutputs': (_v, _args, repoId) => withFront(repoId, (key) => clearAll(key)),
  'notebook.cell.execute': (_v, _args, repoId) =>
    withFront(repoId, (key) => void runFocus(key, 'stay')),
  'notebook.cell.insertCodeCellBelow': (_v, _args, repoId) =>
    withFront(repoId, (key) => addCell(key, 'below', 'code')),
  'notebook.cell.insertMarkdownCellBelow': (_v, _args, repoId) =>
    withFront(repoId, (key) => addCell(key, 'below', 'markdown')),
  'workbench.action.quickOpen': () => useCode.setState({ palette: 'files' }),
  'workbench.action.showCommands': () => useCode.setState({ palette: 'commands' }),
  'workbench.action.showAllSymbols': () => useCode.setState({ palette: 'symbols' }),
  'workbench.action.gotoSymbol': () => useCode.setState({ palette: 'outline' }),
  'workbench.action.selectTheme': () => useCode.setState({ palette: 'themes' }),
  'workbench.action.terminal.focus': panel('terminal'),
  'workbench.action.terminal.toggleTerminal': panel('terminal'),
  'workbench.actions.view.problems': panel('problems'),
  'workbench.action.output.show': panel('output'),
  'workbench.view.explorer': () => showSide('files'),
  'workbench.view.search': () => showSide('search'),
  'workbench.view.scm': () => showSide('scm'),
  'workbench.view.extensions': () => openStore(),
  // The settings of an extension are on its page.
  'workbench.action.openSettings': (_v, [query]) => {
    const id = /^@ext:(\S+)/.exec(String(query ?? ''))?.[1];
    openStore({ place: { at: 'installed' } });
    if (id) showDetail(id);
  },
  'workbench.extensions.search': () => openStore(),
  'workbench.extensions.installExtension': (_v, [id]) => {
    openStore();
    if (typeof id === 'string') showDetail(id);
  },
};

// ---- The questions ----------------------------------------------------------------------------------------------

const plain = (repoId: string, level: 'info' | 'error', text: string) => ({
  key: `moss:${text}`,
  repoId,
  ext: null,
  level,
  text,
  detail: null,
  buttons: [],
  modal: false,
  answer: () => {},
});

/** The sites that you let an extension open, for this page of Moss. */
const trusted = new Set<string>();

type Answer = (repoId: string, p: Params, key: string) => Promise<unknown> | unknown;

const ask = (
  repoId: string,
  key: string,
  p: Params,
  text: string,
  button: string,
): Promise<boolean> =>
  new Promise((resolve) => {
    putNote({
      key,
      repoId,
      ext: str(p.ext),
      level: 'info',
      text,
      detail: null,
      buttons: [button],
      modal: false,
      answer: (n) => resolve(n === 0),
    });
  });

const ANSWERS: Record<string, Answer> = {
  message: (repoId, p, key) => {
    const buttons = ((p.buttons as unknown[]) ?? []).map(String).slice(0, 8);
    const wait = buttons.length > 0 || p.modal === true;
    return new Promise((resolve) => {
      // VS Code has ripgrep in it, so an extension that misses it can only ask you. Moss can get it.
      if (!wait && p.level === 'error' && /ripgrep/i.test(String(p.text))) {
        resolve(null);
        offerTool(
          'ripgrep',
          'ripgrep',
          {
            key,
            repoId,
            ext: str(p.ext),
            level: 'info',
            text: 'It searches with ripgrep, and this Mac has none.',
            detail: 'Moss can get one for itself. It changes nothing else on this Mac.',
            buttons: ['Get ripgrep'],
          },
          () => void restart(repoId),
        );
        return;
      }
      putNote({
        key,
        repoId,
        ext: str(p.ext),
        level: p.level === 'error' || p.level === 'warning' ? p.level : 'info',
        text: String(p.text ?? '').slice(0, 4000),
        detail: str(p.detail),
        buttons,
        modal: p.modal === true,
        answer: (n) => {
          if (n !== null) youActed(repoId);
          resolve(n);
        },
      });
      // Nothing to choose: the extension goes on at once.
      if (!wait) resolve(null);
    });
  },
  applyEdit: (repoId, p) =>
    applyChanges(
      repoId,
      ((p.edit as { documentChanges?: DocChange[] } | undefined)?.documentChanges ?? []).slice(
        0,
        2000,
      ),
    ),
  open: openPlace,
  save: (repoId, p) => {
    const id = idOf(repoId, p);
    return id ? save(id) : false;
  },
  close: (repoId, p) => {
    for (const f of (p.files as Params[]) ?? []) {
      const id = idOf(repoId, f);
      if (id) closeTab(id);
    }
    return true;
  },
  snippet: async (repoId, p) => {
    const id = idOf(repoId, p);
    const view = id ? viewOf(id) : null;
    const path = str(p.path);
    if (!view || !path) return false;
    const doc = textAt(repoId, path) ?? view.state.doc;
    const since = changedSince(view.state, doc);
    const at = (p.ranges as Range[])[0];
    if (!since || !at) return false;
    const from = since.mapPos(offsetOf(doc, at.start), 1);
    const to = Math.max(from, since.mapPos(offsetOf(doc, at.end), -1));
    const selected = view.state.sliceDoc(from, to);
    snippet(templateOf(String(p.snippet ?? ''), { path, selected }))(view, null, from, to);
    view.focus();
    return true;
  },
  do: async (repoId, p) => {
    const run = DO[String(p.command)];
    if (!run) return { known: false };
    const id = useCode.getState().active;
    const value = await run(id ? viewOf(id) : null, (p.args as unknown[]) ?? [], repoId);
    return { known: true, value: typeof value === 'object' ? null : (value ?? null) };
  },
  diff: (repoId, p) => {
    putPage({
      id: `diff:${p.title ?? ''}`,
      repoId,
      title: str(p.title) ?? 'Compare',
      ext: null,
      kind: 'diff',
      left: String(p.left ?? ''),
      right: String(p.right ?? ''),
      language: str(p.language) ?? '',
    });
    return true;
  },
  external: async (repoId, p, key) => {
    let url: URL;
    try {
      url = new URL(String(p.url));
    } catch {
      return false;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    // A page of this Mac, for example of Live Server, opens at once.
    const here = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname);
    const site = `${p.ext}\n${url.hostname}`;
    if (!here && !trusted.has(site)) {
      if (!(await ask(repoId, key, p, `Open ${url.hostname} in your browser?`, 'Open')))
        return false;
      trusted.add(site);
    }
    openUrl(url.href);
    return true;
  },
  clipboardWrite: async (repoId, p, key) => {
    const text = String(p.text ?? '');
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // The window gives the clipboard only to a click.
      if (!(await ask(repoId, key, p, 'An extension wants to copy text for you.', 'Copy')))
        return false;
      return navigator.clipboard.writeText(text).then(
        () => true,
        () => false,
      );
    }
  },
  clipboardRead: async (repoId, p, key) => {
    if (!(await ask(repoId, key, p, 'An extension wants to read your clipboard.', 'Allow')))
      return '';
    return navigator.clipboard.readText().catch(() => '');
  },
  // An extension starts its debugger, or a configuration of launch.json by its name.
  debug: async (repoId, p) => {
    const name = str(p.name) ?? 'Debug';
    const key = str(p.key);
    const type = str(p.debugger) ?? '';
    const config = key
      ? { name, type }
      : (await loadLaunch(repoId))?.configs.find((c) => c.name === name && !c.why);
    if (!config) return false;
    const target = { ...launchTarget(config), ...(key ? { wanted: { key, debugger: type } } : {}) };
    return startProgram(repoId, 'debug', ideDef(useCode.getState().ide), target);
  },
  notebook: (repoId, p) => {
    const path = str(p.path);
    return path ? showNotebook(repoId, path, str(p.type)) : false;
  },
  notebookEdit: (repoId, p) => {
    const path = str(p.path);
    return path ? editNotebook(repoId, path, (p.edits as HostEdit[]) ?? []) : false;
  },
  notebookSave: (repoId, p) => {
    const path = str(p.path);
    return path ? saveFor(repoId, path) : false;
  },
  view: (repoId, p) => {
    const view = str(p.view) ?? homeViews(repoId, str(p.container));
    if (view && fromYou(repoId)) showSide(`ext:${view}`);
    return Boolean(view);
  },
  restart: (repoId) => {
    void restart(repoId);
    return true;
  },
};

/** The first view of a group: its icon in VS Code opens all of them. */
const homeViews = (repoId: string, container: string | null): string | null =>
  (container && homeOf(repoId).views.find((v) => v.container === container)?.id) || null;

// ---- What they say ----------------------------------------------------------------------------------------------

onHost((repoId, method, p) => {
  switch (method) {
    case 'moss/ask': {
      const key = `${repoId}:${p.id}`;
      const run = ANSWERS[String(p.kind)];
      void (async () => {
        let value: unknown = null;
        try {
          value = run ? await run(repoId, p, key) : null;
        } catch {
          // The extension hears that it did not work.
        }
        hostTell(repoId, 'moss/answer', { id: p.id, value: value ?? null });
      })();
      return;
    }
    case 'moss/withdraw':
      return dropNote(`${repoId}:${p.id}`);
    case 'moss/quick': {
      const now = useAsks.getState().quick;
      if (p.gone) {
        if (now && now.q.id === p.id && now.repoId === repoId) useAsks.setState({ quick: null });
        return;
      }
      // One list at a time: a new one takes the place of the one before.
      if (now && (now.repoId !== repoId || now.q.id !== p.id))
        hostTell(now.repoId, 'moss/quickEvent', { id: now.q.id, event: 'hide' });
      useAsks.setState({ quick: { repoId, q: p as unknown as Quick } });
      return;
    }
    case 'moss/colors':
      ownColors.set(repoId, (p.colors as OwnColor[]) ?? []);
      if (frontRepo() === repoId) paintRoot(repoId);
      hostTell(repoId, 'moss/theme', themeMessage(repoId));
      return;
    case 'moss/decoration': {
      const key = String(p.key);
      keepKind(repoId, key, p.gone ? null : (p as DecorKind));
      if (!p.gone) return;
      for (const [k, d] of drawings) {
        if (d.repoId !== repoId || d.key !== key) continue;
        drawings.delete(k);
        update(d.id, { effects: wipe(key) });
      }
      return;
    }
    case 'moss/decorate': {
      const id = idOf(repoId, p);
      if (!id) return;
      const d: Drawn = {
        repoId,
        id,
        key: String(p.key),
        items: (p.items as DecorItem[]) ?? [],
        doc: textAt(repoId, p.path as string, p.version as number | undefined),
      };
      if (d.items.length) drawings.set(`${id}#${d.key}`, d);
      else drawings.delete(`${id}#${d.key}`);
      draw(d);
      return;
    }
    case 'moss/editorOptions': {
      const id = idOf(repoId, p);
      if (!id) return;
      const i: { size?: number; spaces?: boolean } = {};
      if (typeof p.tabSize === 'number') i.size = p.tabSize;
      if (typeof p.insertSpaces === 'boolean') i.spaces = p.insertSpaces;
      setIndent(id, i);
      return;
    }
    case 'moss/select': {
      const id = idOf(repoId, p);
      const view = id ? viewOf(id) : null;
      const list = p.selections as Array<{ anchor: Range['start']; active: Range['start'] }>;
      if (!view || !list?.length) return;
      const { doc } = view.state;
      view.dispatch({
        selection: EditorSelection.create(
          list.map((s) => EditorSelection.range(offsetOf(doc, s.anchor), offsetOf(doc, s.active))),
        ),
        scrollIntoView: true,
        userEvent: 'select.extension',
      });
      return;
    }
    case 'moss/reveal': {
      const id = idOf(repoId, p);
      const view = id ? viewOf(id) : null;
      const r = p.range as Range | undefined;
      if (!view || !r) return;
      const at = offsetOf(view.state.doc, r.start);
      const y = p.how === 3 ? 'start' : p.how === 0 ? 'nearest' : 'center';
      view.dispatch({ effects: EditorView.scrollIntoView(at, { y }) });
      return;
    }
    case 'moss/show': {
      const id = idOf(repoId, p);
      if (id && getTab(id)) showTab(id);
      return;
    }
    case 'moss/log':
      if (!p.show) return;
      useAsks.setState({ log: { repoId, ext: String(p.ext ?? ''), channel: String(p.channel) } });
      useCode.setState({ panel: true, panelTab: 'output' });
      return;
    case 'moss/terminal':
      return terminal(repoId, p);
    case 'moss/web': {
      const id = `web:${repoId}:${p.id}`;
      const before = useAsks.getState().pages.find((x) => x.id === id);
      const url = str(p.url) ?? (before?.kind === 'web' ? before.url : null);
      if (p.gone) {
        dropPage(id);
        dropNote(id);
        return;
      }
      if (!url || !/^http:\/\/127\.0\.0\.1:734\d\//.test(url)) return;
      const page: Page = {
        id,
        repoId,
        kind: 'web',
        url,
        title: str(p.title) ?? 'Page',
        ext: str(p.ext),
      };
      if (before) putPage(page, p.reveal === true && fromYou(repoId));
      else if (fromYou(repoId)) putPage(page);
      // A page that nobody asked for (a welcome, the news) does not take room from the editor.
      else
        putNote({
          key: id,
          repoId,
          ext: page.ext,
          level: 'info',
          text: page.title,
          detail: 'It has a page for you.',
          buttons: ['Open it'],
          modal: false,
          brief: true,
          answer: (n) => (n === 0 ? putPage(page) : webEvent(page, 'closed')),
        });
      return;
    }
    case 'moss/tree':
      return treeChanged(repoId, String(p.view));
    case 'moss/host':
      if (p.state === 'failed' && frontRepo() === repoId && mayRise(repoId)) {
        tried.delete(repoId);
        window.setTimeout(follow, 1200);
      }
      return;
  }
});

// ---- What you start ---------------------------------------------------------------------------------------------

/** Run a command of an extension, with the editors as they are now. */
async function begin(repoId: string, method: string, params: Params): Promise<void> {
  window.clearTimeout(editorsTimer);
  tellEditors(repoId);
  syncNotebooks(repoId);
  try {
    await hostAsk(repoId, method, params, 900_000);
  } catch (error) {
    putNote(plain(repoId, 'error', (error as Error).message));
  }
}

export const runCommand = (repoId: string, command: string): Promise<void> =>
  begin(repoId, 'moss/run', { command });

/** Press an item of the status of an extension. */
export const runStatus = (repoId: string, key: string): Promise<void> =>
  begin(repoId, 'moss/runStatus', { key });

/** A key that Moss and the editor did not use: an extension may have it. */
function onKey(e: KeyboardEvent): void {
  const repoId = frontRepo();
  if (e.defaultPrevented || e.repeat || !repoId || homeOf(repoId).state !== 'on') return;
  if (!isIde(useMoss.getState().room) || useAsks.getState().quick) return;
  const key = keyOf(e);
  if (!key || !homeOf(repoId).commands.some((c) => c.key === key)) return;
  // In a terminal the shell owns Control and Option.
  const at = (e.composedPath()[0] ?? e.target) as HTMLElement | null;
  if (!e.metaKey && at?.closest?.('.xterm')) return;
  e.preventDefault();
  void begin(repoId, 'moss/key', { key });
}

/** You closed a page of an extension, or it went behind another one. */
export function webEvent(
  page: { id: string; repoId: string },
  event: 'closed' | 'shown',
  visible = true,
): void {
  hostTell(page.repoId, 'moss/webEvent', { id: page.id.split(':').at(-1), event, visible });
}

// ---- The life of the home -----------------------------------------------------------------------------------------

/** The project in front, as the root of Moss reads it. */
function frontRepo(): string | null {
  return useCode.getState().repoId ?? useWorld.getState().islands[0]?.repoId ?? null;
}

const themeMessage = (repoId: string) => {
  const { theme, colors } = lookFor(repoId);
  return { theme, colors };
};

/** The extensions that the home of a project started with. */
const startedWith = new Map<string, string>();
/** What was true at the last try to start, so that Moss tries again only after a change. */
const tried = new Map<string, string>();
/** You just allowed an extension to run: the project asks for what it needs. */
let eager = false;
let getting = 0;

function follow(): void {
  const { list, loaded } = useExtensions.getState();
  if (!loaded || kernel.state !== 'online') return;
  const on = list.filter((e) => e.enabled);
  const sign = on
    .map((e) => `${e.id}@${e.version}:${e.codeAllowed}`)
    .sort()
    .join(' ');
  const runs = on.some((e) => e.parts.runsCode && e.codeAllowed);
  const repoId = frontRepo();
  for (const id of Object.keys(useHomes.getState().homes)) {
    if (homeOf(id).state !== 'on' || (runs && startedWith.get(id) === sign)) continue;
    // Your extensions changed: the home of before does not know the new ones.
    tried.delete(id);
    void stopHost(id).then(follow);
    return;
  }
  if (!repoId || !runs || !isIde(useMoss.getState().room)) return;
  const access = useAccess.getState().repos[repoId];
  if (!access) return;
  const h = homeOf(repoId);
  if (h.state === 'on' || h.state === 'starting') return;
  const allowed = access.write && access.shell;
  const now = `${sign} ${allowed} ${getting}`;
  // Enigma ended it for another project (it keeps four): it may start again.
  const ended = h.state === 'off' && h.why === null;
  if (tried.get(repoId) === now && !ended) return;
  tried.set(repoId, now);
  if (!allowed) {
    patchHome(repoId, { why: 'consent' });
    if (eager) void allowCode(repoId);
    return;
  }
  startedWith.set(repoId, sign);
  paintRoot(repoId);
  const look = JSON.stringify(lookFor(repoId));
  void startHost(repoId, () => lookFor(repoId)).then(() => {
    // Another IDE came to the front while it started: its theme may be another one.
    if (JSON.stringify(lookFor(repoId)) !== look) themeOrSettings();
    if (homeOf(repoId).why === 'node') offerNode(repoId);
    eager = false;
  });
}

/** Ask for the rights that code needs in a project: changes and terminals. */
export async function allowCode(repoId: string): Promise<boolean> {
  eager = false;
  const why = 'Extensions run code in this project, as a terminal does.';
  return (await allowAccess(repoId, 'write', why)) && (await allowAccess(repoId, 'shell', why));
}

/** An extension may run its code now: start it, and ask for what the project does not allow yet. */
export function runNow(): void {
  eager = true;
  tried.clear();
  follow();
}

/** Start the extensions of a project again. */
export async function restart(repoId: string): Promise<void> {
  tried.delete(repoId);
  await stopHost(repoId);
  patchHome(repoId, { state: 'off', why: 'none' });
  follow();
}

type Offer = Omit<Note, 'modal' | 'answer'>;

/** Offer a program that extensions need, with one button that gets it. */
function offerTool(id: string, label: string, offer: Offer, then: () => void, show = offer): void {
  putNote({
    ...show,
    modal: false,
    answer: (n) => {
      if (n === 0) void getTool(id, label, offer, then);
    },
  });
}

/** Get it. A download that fails says why, and the offer comes back when the dialogs have a pause. */
async function getTool(id: string, label: string, offer: Offer, then: () => void): Promise<void> {
  const got = await getServer(id, label);
  if (got === 'here') then();
  else if (got === 'pause') offerTool(id, label, offer, then);
  else if (got === 'failed')
    offerTool(id, label, offer, then, {
      ...offer,
      level: 'error',
      text: `Moss could not get ${label}.`,
      detail: useLsp.getState().installs[id]?.message ?? null,
      buttons: ['Try again'],
    });
}

const nodeOffer = (repoId: string): Offer => ({
  key: 'moss:node',
  repoId,
  ext: null,
  level: 'info',
  text: 'Extensions with code run in Node.js, and this Mac has none that is new enough.',
  detail: 'Moss can get one for itself. It changes nothing else on this Mac.',
  buttons: ['Get Node.js'],
});

function nodeIsHere(): void {
  getting++;
  follow();
}

export function getNode(repoId: string): Promise<void> {
  return getTool('node', 'Node.js', nodeOffer(repoId), nodeIsHere);
}

let offered = false;
function offerNode(repoId: string): void {
  if (offered) return;
  offered = true;
  offerTool('node', 'Node.js', nodeOffer(repoId), nodeIsHere);
}

onHostStart((repoId) => editorsSoon(repoId, 'command', 0));

/** An extension with code that came a moment ago runs at once: that is why you got it. */
function followList(
  now: ReturnType<typeof useExtensions.getState>,
  before: ReturnType<typeof useExtensions.getState>,
): void {
  const fresh = now.list.some(
    (e) =>
      e.parts.runsCode && e.codeAllowed && e.enabled && !before.list.some((b) => b.id === e.id),
  );
  if (before.loaded && fresh) runNow();
  else follow();
}

let running = false;

/** Follow the project in front, your extensions, the consents, the theme and the editors. */
export function startHosts(): void {
  if (running) return;
  running = true;
  followNotebooks();
  useExtensions.subscribe(followList);
  useAccess.subscribe(follow);
  useWorld.subscribe(follow);
  kernel.onState((s) => {
    if (s !== 'online') return;
    tried.clear();
    follow();
  });
  onServersChanged(() => {
    getting++;
    follow();
  });
  onMoved((repoId, by) => {
    if (homeOf(repoId).state === 'on') editorsSoon(repoId, by);
  });
  useCode.subscribe((s, before) => {
    if (s.repoId !== before.repoId) {
      follow();
      if (s.repoId) paintRoot(s.repoId);
    }
    const repoId = frontRepo();
    if (
      repoId &&
      homeOf(repoId).state === 'on' &&
      (s.active !== before.active || s.groupActive !== before.groupActive)
    )
      editorsSoon(repoId, 'command');
    if (s.formatOnSave !== before.formatOnSave || s.ide !== before.ide) themeOrSettings();
  });
  useMoss.subscribe((s, before) => {
    if (s.room !== before.room) follow();
    if (s.themes !== before.themes || s.desktop !== before.desktop) themeOrSettings();
  });
  useHomes.subscribe((s, before) => {
    for (const [id, h] of Object.entries(before.homes)) {
      const now = s.homes[id];
      if (h.state === 'on' && now?.state !== 'on') {
        clearDrawings(id);
        dropAll(id);
      }
      // A file that opened in the home: the extensions hear which editor shows it.
      else if (now && now.can !== h.can) editorsSoon(id, 'command');
    }
  });
  window.addEventListener('keydown', onKey);
  window.addEventListener('focus', () => focused(true));
  window.addEventListener('blur', () => focused(false));
  follow();
}

function focused(on: boolean): void {
  const repoId = frontRepo();
  if (repoId) hostTell(repoId, 'moss/focus', { focused: on });
}

function themeOrSettings(): void {
  const repoId = frontRepo();
  if (repoId) paintRoot(repoId);
  for (const id of Object.keys(useHomes.getState().homes)) {
    if (homeOf(id).state !== 'on') continue;
    const { theme, colors, settings } = lookFor(id);
    hostTell(id, 'moss/theme', { theme, colors });
    hostTell(id, 'moss/settings', { settings });
  }
  for (const d of drawings.values()) draw(d);
}
