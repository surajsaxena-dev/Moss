/**
 * Rename a symbol, with a preview. F2 (or ⇧F6) opens a card at the caret
 * with the name in a field. Enter asks the language server for the change
 * and shows it: the lines of the file in front, and the other files with
 * their number of lines. Enter again applies it; Esc goes back, then closes.
 *
 * - It needs a language server that has the file open, and the consent
 *   "write" for the repo: a rename changes files.
 * - The edits go through the editors, so ⌘Z takes them back. Moss does not
 *   save the files that a rename changed, except for a rename that moves a
 *   file (the rename of a Java class moves its file): the files are saved
 *   first, so the move keeps what you see.
 * - Rumi never runs a command of the server.
 */

import type { Text } from '@codemirror/state';
import { type KeyboardEvent, useEffect, useMemo, useRef } from 'react';
import { create } from 'zustand';
import { useAccess } from '../kernel/access.ts';
import { Wait } from '../ui/fx/index.ts';
import { Glyph } from '../ui/icons.tsx';
import { toast } from '../ui/toast.ts';
import { applyEditParts } from './applyedit.ts';
import { CaretCard, type CaretPlace, caretPlace } from './CaretCard.tsx';
import { positionOf } from './convert.ts';
import { flushChange, viewOf } from './docs.ts';
import { type EditParts, editParts, editPreview, type WorkspaceEdit } from './gustomodel.ts';
import { isOpenInServer, lspRequest } from './lsp.ts';
import { cleanName, renameTarget, wordAround } from './lspedit.ts';
import { PreviewView } from './quickfix.tsx';
import { getTab, showTab, useCode } from './store.ts';

interface RenameStore {
  open: boolean;
  step: 'name' | 'preview';
  tabId: string | null;
  doc: Text | null;
  /** The name in the file: its place and its text. */
  from: number;
  to: number;
  old: string;
  /** The text of the field. */
  name: string;
  place: CaretPlace | null;
  loading: boolean;
  edit: WorkspaceEdit | null;
  note: string | null;
  applying: boolean;
}

const CLOSED: Omit<RenameStore, 'open'> = {
  step: 'name',
  tabId: null,
  doc: null,
  from: 0,
  to: 0,
  old: '',
  name: '',
  place: null,
  loading: false,
  edit: null,
  note: null,
  applying: false,
};

export const useRename = create<RenameStore>(() => ({ open: false, ...CLOSED }));

export function closeRename(focusEditor = true): void {
  const id = useRename.getState().tabId;
  useRename.setState({ open: false, ...CLOSED });
  if (focusEditor && id) viewOf(id)?.focus();
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A workspace edit from the answer of the server, or null. */
function asEdit(v: unknown): WorkspaceEdit | null {
  const e = v as WorkspaceEdit | null;
  if (!e || typeof e !== 'object') return null;
  if (Array.isArray(e.documentChanges)) return e;
  if (e.changes && typeof e.changes === 'object') return e;
  return null;
}

/** The number of edits of all the files of an edit. */
function editCount(parts: EditParts): number {
  return parts.front.length + parts.others.reduce((n, o) => n + o.edits.length, 0);
}

/** Open the rename card at the caret of a file (the file in front when no id). */
export async function openRename(id: string | null = useCode.getState().active): Promise<void> {
  const tab = id ? getTab(id) : undefined;
  const view = id ? viewOf(id) : null;
  if (!tab || !view || !id) return;
  const state = view.state;
  const head = state.selection.main.head;
  useRename.setState({
    open: true,
    ...CLOSED,
    tabId: id,
    doc: state.doc,
    place: caretPlace(id),
    loading: true,
  });
  if (!isOpenInServer(tab.repoId, tab.path)) {
    useRename.setState({
      loading: false,
      note: 'A rename comes from the language server of this computer. No server has this file open.',
    });
    return;
  }
  if (useAccess.getState().repos[tab.repoId]?.write !== true) {
    useRename.setState({
      loading: false,
      note: 'Allow changes for this repo first. A rename changes files.',
    });
    return;
  }
  flushChange(id);
  let target = null as ReturnType<typeof wordAround>;
  try {
    const r = await lspRequest<unknown>(tab.repoId, tab.path, 'textDocument/prepareRename', {
      position: positionOf(state.doc, head),
    });
    target = renameTarget(r, state.doc, head);
    if (!target) {
      if (useRename.getState().tabId === id)
        useRename.setState({ loading: false, note: 'Nothing here can be renamed.' });
      return;
    }
  } catch {
    // A server without "prepareRename" can still rename: take the word at the caret.
    target = wordAround(state.doc, head);
  }
  if (useRename.getState().tabId !== id || useRename.getState().doc !== state.doc) return;
  if (!target) {
    useRename.setState({ loading: false, note: 'Put the caret in a name, then try again.' });
    return;
  }
  useRename.setState({
    loading: false,
    from: target.from,
    to: target.to,
    old: target.text,
    name: target.text,
  });
}

/** Ask the server for the change of the new name and show it. */
async function showChange(): Promise<void> {
  const s = useRename.getState();
  const tab = s.tabId ? getTab(s.tabId) : undefined;
  if (!tab || !s.doc || s.loading) return;
  const name = cleanName(s.name);
  if (!name) {
    useRename.setState({ note: 'Type the new name.' });
    return;
  }
  if (name === s.old) {
    useRename.setState({ note: 'This is the name now. Type another name.' });
    return;
  }
  useRename.setState({ loading: true, note: null, name });
  try {
    flushChange(tab.id);
    const r = await lspRequest<unknown>(tab.repoId, tab.path, 'textDocument/rename', {
      position: positionOf(s.doc, s.from),
      newName: name,
    });
    const now = useRename.getState();
    if (now.tabId !== tab.id || now.doc !== s.doc) return;
    const edit = asEdit(r);
    const parts = edit ? editParts(edit, tab.path) : null;
    if (!edit || !parts || editCount(parts) === 0) {
      useRename.setState({
        loading: false,
        note: 'The language server found nothing to change for this name.',
      });
      return;
    }
    useRename.setState({ loading: false, step: 'preview', edit });
  } catch (e) {
    if (useRename.getState().tabId === tab.id)
      useRename.setState({
        loading: false,
        note: `The language server did not rename: ${message(e)}`,
      });
  }
}

/** Apply the change that shows. */
export async function applyRename(): Promise<void> {
  const s = useRename.getState();
  const tab = s.tabId ? getTab(s.tabId) : undefined;
  if (!tab || !s.edit || s.applying) return;
  const view = viewOf(tab.id);
  if (!view || view.state.doc !== s.doc) {
    useRename.setState({ note: 'The file changed after the card opened. Open rename again.' });
    return;
  }
  if (tab.truncated) {
    useRename.setState({
      note: 'Moss shows only the first part of this large file, so it does not rename in it.',
    });
    return;
  }
  if (useAccess.getState().repos[tab.repoId]?.write !== true) {
    useRename.setState({ note: 'Allow changes for this repo first. Then rename.' });
    return;
  }
  const parts = editParts(s.edit, tab.path);
  useRename.setState({ applying: true, note: null });
  const done = await applyEditParts(tab, view, parts, 'input.rename', { renames: true });
  // The file in front comes back to the front after the other files opened, unless its file has a new name.
  if (parts.others.length > 0 && !done.renamed.some((r) => r.from === tab.path)) showTab(tab.id);
  const words = `${done.files} ${done.files === 1 ? 'file' : 'files'}`;
  if (done.problem) {
    toast(`Renamed ${s.old} to ${s.name} in ${words}. ${done.problem}`, { tone: 'error' });
  } else if (done.missed > 0) {
    toast(
      `Renamed ${s.old} to ${s.name} in ${words}. Moss could not open ${done.missed} more: their changes did not apply.`,
      { tone: 'error' },
    );
  } else if (done.renamed.length > 0) {
    toast(`Renamed ${s.old} to ${s.name} in ${words}, and moved the file to its new name.`);
  } else if (parts.others.length > 0) {
    toast(`Renamed ${s.old} to ${s.name} in ${words}. Save them to keep the change.`);
  }
  closeRename(true);
}

/** The preview of the change: the lines of the file in front. */
function usePreview(s: RenameStore, path: string | undefined) {
  return useMemo(() => {
    if (!s.edit || !s.doc || !path) return null;
    const parts = editParts(s.edit, path);
    const front = parts.front.length > 0 ? editPreview(s.doc.toString(), parts.front) : null;
    return { parts, front };
  }, [s.edit, s.doc, path]);
}

const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/** The rename card over the IDE, at the caret. */
export function RenameLayer() {
  const s = useRename();
  const tab = s.tabId ? getTab(s.tabId) : undefined;
  const input = useRef<HTMLInputElement | null>(null);
  const preview = usePreview(s, tab?.path);
  const ready = s.open && !s.loading && s.old !== '' && s.step === 'name';

  // The field has the focus, with the whole name selected, when the card is ready.
  useEffect(() => {
    if (ready) {
      input.current?.focus({ preventScroll: true });
      input.current?.select();
    }
  }, [ready]);

  if (!s.open) return null;

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (s.step === 'preview') useRename.setState({ step: 'name', edit: null, note: null });
      else closeRename(true);
    } else if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      e.stopPropagation();
      if (s.step === 'name') void showChange();
      else void applyRename();
    } else if (e.key === 'Tab') {
      e.preventDefault();
    }
  };

  const changes = preview ? editCount(preview.parts) : 0;
  const filesCount = preview
    ? (preview.parts.front.length > 0 ? 1 : 0) + preview.parts.others.length
    : 0;
  return (
    <CaretCard
      place={s.place}
      tabId={s.tabId}
      label="Rename"
      testId="rename"
      width={430}
      onClose={closeRename}
      onKeyDown={onKey}
      rerun={`${s.step}:${s.note}:${s.loading}:${filesCount}`}
    >
      <header className="gusto-fix-head">
        <span className="gusto-fix-bulb" aria-hidden>
          <Glyph name="edit" size={13} />
        </span>
        <span className="gusto-fix-title">Rename</span>
        <span className="gusto-fix-where">{s.old ? s.old : tab ? fileName(tab.path) : ''}</span>
      </header>
      {s.loading ? (
        <p className="gusto-fix-note">
          <Wait activity="reading">Asking the language server…</Wait>
        </p>
      ) : null}
      {s.old !== '' && s.step === 'name' ? (
        <div className="rumi-lsp-field">
          <input
            ref={input}
            type="text"
            value={s.name}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            aria-label="New name"
            disabled={s.loading}
            onChange={(e) => useRename.setState({ name: e.target.value, note: null })}
            data-testid="rename-input"
          />
          <p className="gusto-fix-note">
            Type the new name. <kbd className="rumi-moss-kbd">↩</kbd> shows what changes.
          </p>
        </div>
      ) : null}
      {s.step === 'preview' && preview ? (
        <section className="gusto-fix-preview" aria-label="Preview of the rename">
          <p className="gusto-fix-file" data-testid="rename-summary">
            <span>
              {s.old} → {s.name}
            </span>
            <span className="gusto-fix-count">
              <span>
                {changes} {changes === 1 ? 'change' : 'changes'} in {filesCount}{' '}
                {filesCount === 1 ? 'file' : 'files'}
              </span>
            </span>
          </p>
          <PreviewView
            path={tab?.path ?? ''}
            front={preview.front}
            parts={preview.parts}
            noun="rename"
            renames
          />
        </section>
      ) : null}
      {s.note && !s.loading ? (
        <p className="gusto-fix-note is-warn" role="status" data-testid="rename-note">
          {s.note}
        </p>
      ) : null}
      <footer className="gusto-fix-foot">
        {s.step === 'preview' ? (
          <button
            type="button"
            className="rumi-moss-button is-primary gusto-fix-apply"
            disabled={s.applying}
            onClick={() => void applyRename()}
            data-testid="rename-apply"
          >
            Rename <kbd className="rumi-moss-kbd">↩</kbd>
          </button>
        ) : (
          <button
            type="button"
            className="rumi-moss-button is-primary gusto-fix-apply"
            disabled={s.loading || s.old === ''}
            onClick={() => void showChange()}
            data-testid="rename-preview"
          >
            Preview <kbd className="rumi-moss-kbd">↩</kbd>
          </button>
        )}
        <span className="gusto-fix-hint">
          <kbd className="rumi-moss-kbd">esc</kbd> {s.step === 'preview' ? 'back' : 'close'}
        </span>
      </footer>
    </CaretCard>
  );
}
