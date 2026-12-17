/**
 * The keys of Vim in the files of Moss. They are on while the Vim extension (vscodevim.vim) is on: its
 * own code does not run (enigma-ext, package.rs), because it needs each key before the editor has it.
 * docs.ts loads this module the first time that the keys are on.
 *
 * The keys come from @replit/codemirror-vim. This module gives them the files of Moss (:w, :q, gd, gt),
 * the folds, and the mode of each file for the status chip.
 */
import { moveCompletionSelection } from '@codemirror/autocomplete';
import { foldAll, foldCode, toggleFold, unfoldAll, unfoldCode } from '@codemirror/language';
import { type Extension, Prec } from '@codemirror/state';
import { type Command, type EditorView, keymap, ViewPlugin } from '@codemirror/view';
import { getCM, Vim, vim } from '@replit/codemirror-vim';
import { toast } from '../ui/toast.ts';
import { closeTab, definition, save } from './docs.ts';
import { getTab, groupIn, ideTabs, patchTab, showTab, useCode } from './store.ts';

// Searches and ":s" read the patterns of Vim (\\<word\\>), not those of JavaScript.
Vim.setOption('pcre', false);

/** The file that each view with the keys shows. */
const files = new WeakMap<EditorView, string>();

/** The editor, as the engine of the keys gives it to a command. */
const viewIn = (cm: unknown): EditorView => (cm as { cm6: EditorView }).cm6;

/** A command of the ":" line. `force` is its "!". */
function line(name: string, short: string, run: (id: string, force: boolean) => unknown): void {
  Vim.defineEx(name, short, (cm, { argString = '' }) => {
    const id = files.get(viewIn(cm));
    const rest = argString.trim();
    if (!id) return;
    if (rest && rest !== '!') toast(`Moss has :${short} for the file in front, with no name.`);
    else void run(id, rest === '!');
  });
}

const saveAndClose = async (id: string, force: boolean) => {
  if (await save(id, force)) closeTab(id);
};
line('write', 'w', save);
line('quit', 'q', closeTab);
line('wq', 'wq', saveAndClose);
line('xit', 'x', saveAndClose);

/** Keys of the normal mode that the engine does not have. */
function keys(
  of: string,
  name: string,
  run: (view: EditorView, count: number | null) => unknown,
): void {
  Vim.defineAction(name, (cm, { repeat, repeatIsExplicit }) => {
    void run(viewIn(cm), repeatIsExplicit ? repeat : null);
  });
  Vim.mapCommand(of, 'action', name, {}, { context: 'normal' });
}

/** The next or the previous file of the group, or the file with a number. */
function step(view: EditorView, by: 1 | -1, count: number | null): void {
  const tab = getTab(files.get(view) ?? '');
  if (!tab) return;
  const s = useCode.getState();
  const group = groupIn(tab, s.ide);
  const row = ideTabs(s).filter((t) => t.repoId === tab.repoId && groupIn(t, s.ide) === group);
  const at = row.findIndex((t) => t.id === tab.id);
  const to =
    by === 1 && count ? row[count - 1] : row.at((at + by * (count ?? 1)) % Math.max(1, row.length));
  if (to) showTab(to.id);
}

keys('gd', 'mossDefinition', (view) =>
  definition(files.get(view) ?? '', view.state.selection.main.head),
);
keys('gt', 'mossNextFile', (view, count) => step(view, 1, count));
keys('gT', 'mossLastFile', (view, count) => step(view, -1, count));
const folds: ReadonlyArray<readonly [string, string, Command]> = [
  ['za', 'mossFold', toggleFold],
  ['zc', 'mossFoldClose', foldCode],
  ['zo', 'mossFoldOpen', unfoldCode],
  ['zM', 'mossFoldAll', foldAll],
  ['zR', 'mossFoldNone', unfoldAll],
];
for (const [of, name, run] of folds) keys(of, name, run);

/** The first keys of the commands that change the text, in the normal mode and in the visual mode. */
const CHANGES = 'iIaAoOsScCxXdDpPrRJ~.';

/** True when a key starts a change of the text: a read-only file asks then, not at each move. */
export function changesWithVim(view: EditorView, e: KeyboardEvent): boolean {
  if (e.metaKey || e.ctrlKey || e.altKey || e.key.length !== 1) return false;
  const waiting = getCM(view)?.state.vim?.inputState.keyBuffer.length ?? 0;
  return waiting === 0 && CHANGES.includes(e.key);
}

/** Tell the status chip the mode of a file. */
const tellMode = (id: string) =>
  ViewPlugin.define((view) => {
    files.set(view, id);
    const tell = (mode: string | null) => patchTab(id, { vim: mode });
    tell('normal');
    getCM(view)?.on('vim-mode-change', (e: { mode: string; subMode?: string }) =>
      tell(e.subMode ? `${e.mode} ${e.subMode === 'linewise' ? 'line' : 'block'}` : e.mode),
    );
    return { destroy: () => tell(null) };
  });

/** The keys for a file. They go before all other keys of its editor. */
export const vimKeys = (id: string): Extension => [
  vim(),
  tellMode(id),
  Prec.highest(
    keymap.of([
      { key: 'Ctrl-n', run: moveCompletionSelection(true) },
      { key: 'Ctrl-p', run: moveCompletionSelection(false) },
    ]),
  ),
];
