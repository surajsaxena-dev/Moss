/**
 * Apply the edits of a language server (a quick fix, a rename) to the files
 * of the repo.
 *
 * - The edits of the file in front go through its editor view, so ⌘Z takes
 *   them back. The edits of other files go through the view of each file:
 *   Moss opens it and applies the edits there.
 * - A rename of a file (a rename of a Java class renames its file) happens
 *   only when the caller asks for it, after the files that changed are saved.
 *   The files move on the disk with `fs.rename`, and an editor that showed a
 *   moved file shows the new file.
 * - Rumi never makes or deletes files for a fix, and it never runs a command
 *   of a server.
 */
import type { EditorView } from '@codemirror/view';
import { kernel } from '@rumi/app-sdk';
import { changesOf } from './convert.ts';
import { closeEverywhere, openFile, save, stateOf, viewOf } from './docs.ts';
import type { EditParts } from './gustomodel.ts';
import { type CodeTab, getTab, tabId } from './store.ts';

/** Wait until a file shows in an editor view (a few frames at most). */
export async function viewFor(id: string): Promise<EditorView | null> {
  for (let i = 0; i < 40; i++) {
    const v = viewOf(id);
    if (v) return v;
    await new Promise((r) => window.setTimeout(r, 25));
  }
  return null;
}

export interface ApplyResult {
  /** The files that changed in an editor (the one in front counts). */
  files: number;
  /** The files that Rumi could not open: their edits did not apply. */
  missed: number;
  /** The ids of the tabs that changed. */
  changed: string[];
  /** The files that moved on the disk. */
  renamed: Array<{ from: string; to: string }>;
  /** A rename that did not work, in words, or null. */
  problem: string | null;
}

/**
 * Apply the parts of an edit. `view` shows `tab` (the file in front). With `renames`, the changed files are
 * saved and the renames of the edit happen after that.
 */
export async function applyEditParts(
  tab: CodeTab,
  view: EditorView,
  parts: EditParts,
  userEvent: string,
  options: { renames?: boolean } = {},
): Promise<ApplyResult> {
  const result: ApplyResult = { files: 0, missed: 0, changed: [], renamed: [], problem: null };
  if (parts.front.length > 0) {
    view.dispatch({
      changes: changesOf(view.state.doc, parts.front),
      userEvent,
      scrollIntoView: true,
    });
    result.files++;
    result.changed.push(tab.id);
  }
  for (const o of parts.others) {
    const id = tabId(tab.repoId, o.path);
    await openFile(tab.repoId, o.path);
    const v = await viewFor(id);
    const st = stateOf(id);
    const other = getTab(id);
    // A file that shows only in part (very large) or that did not load gets no edit.
    if (!v || !st || !other || other.error || other.binary || other.truncated || other.loading) {
      result.missed++;
      continue;
    }
    v.dispatch({ changes: changesOf(v.state.doc, o.edits), userEvent });
    result.files++;
    result.changed.push(id);
  }
  if (options.renames && parts.renames.length > 0 && result.missed === 0) {
    // The files move with what is on the disk: save first.
    for (const id of result.changed) {
      if (!(await save(id))) {
        result.problem = 'Moss could not save a changed file, so it did not rename any file.';
        return result;
      }
    }
    for (const r of parts.renames) {
      const oldId = tabId(tab.repoId, r.from);
      const wasOpen = getTab(oldId) !== undefined;
      const line = viewOf(oldId)?.state.doc.lineAt(
        viewOf(oldId)?.state.selection.main.head ?? 0,
      ).number;
      try {
        await kernel.call('fs.rename', { repoId: tab.repoId, from: r.from, to: r.to });
      } catch (error) {
        result.problem = `Moss could not rename ${r.from}: ${(error as Error).message}`;
        break;
      }
      closeEverywhere(oldId);
      if (wasOpen) await openFile(tab.repoId, r.to, line);
      result.renamed.push(r);
    }
  }
  return result;
}
