/**
 * Quick fixes with a preview. Option-Return (Gusto, the key of IntelliJ
 * IDEA) or Command-. (Soul, the key of VS Code) opens a small list at the
 * caret: the actions of the language server for the line. The change of the
 * action under the cursor shows before it applies.
 *
 * - The request sends the problems of the line ("textDocument/codeAction").
 *   An action with no edit gets its edit from "codeAction/resolve".
 * - The edits of the file in front apply through the editor, so Command-Z
 *   takes them back. The edits of other files apply only when the repo
 *   allows changes: Rumi opens each file and applies its edits there. You
 *   save the files yourself.
 * - Rumi never runs a command of the language server, and it does not make,
 *   rename or delete files for a fix.
 * - A fix applies only to the text that it was made for. After a change,
 *   open the list again.
 */

import { type Extension, Prec, type Text } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import { type CSSProperties, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { create } from 'zustand';
import { useAccess } from '../kernel/access.ts';
import { Wait } from '../ui/fx/index.ts';
import { Glyph } from '../ui/icons.tsx';
import { toast } from '../ui/toast.ts';
// Assistant panels: the actions on the line or the selection.
import { actOnSelection, SELECTION_ITEMS } from './ai/index.tsx';
import { applyEditParts } from './applyedit.ts';
import { positionOf } from './convert.ts';
import { flushChange, viewOf } from './docs.ts';
import { hostAsk, hostFlush } from './extensions/host.ts';
import {
  type EditParts,
  editParts,
  editPreview,
  type FixAction,
  fixActions,
  lineDiagnostics,
  type Preview,
  touchedLines,
  type WorkspaceEdit,
} from './gustomodel.ts';
import { ideDef, type Keymap } from './ides.ts';
import { isOpenInServer, lspRequest, useLsp } from './lsp.ts';
import { type CodeTab, getTab, showTab, useCode } from './store.ts';

interface FixStore {
  open: boolean;
  tabId: string | null;
  /** The text that the actions are for. */
  doc: Text | null;
  /** The line of the caret (0-based). */
  line: number;
  /** The place of the caret on the screen when the list opened. */
  place: { left: number; top: number; bottom: number } | null;
  loading: boolean;
  actions: FixAction[];
  index: number;
  /** The edits that "codeAction/resolve" gave, by the index of the action. */
  resolved: Record<number, WorkspaceEdit | null>;
  resolving: Record<number, boolean>;
  /** A note instead of the list (no server, no action), or a note over it. */
  note: string | null;
  applying: boolean;
}

const CLOSED: Omit<FixStore, 'open'> = {
  tabId: null,
  doc: null,
  line: 0,
  place: null,
  loading: false,
  actions: [],
  index: 0,
  resolved: {},
  resolving: {},
  note: null,
  applying: false,
};

export const useQuickFix = create<FixStore>(() => ({ open: false, ...CLOSED }));

export function closeQuickFix(focusEditor = true): void {
  const id = useQuickFix.getState().tabId;
  useQuickFix.setState({ open: false, ...CLOSED });
  if (focusEditor && id) viewOf(id)?.focus();
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The problems of a line as the server knows them: no empty fields. */
function contextDiagnostics(tab: CodeTab, line: number): Array<Record<string, unknown>> {
  const list = useLsp.getState().diagnostics[tab.id] ?? [];
  return lineDiagnostics(list, line).map((d) => ({
    range: d.range,
    severity: d.severity,
    message: d.message,
    ...(d.source ? { source: d.source } : {}),
    ...(d.code ? { code: d.code } : {}),
  }));
}

/** Open the quick fixes of the line of the caret of a file (the file in front when no id). */
export async function openQuickFix(id: string | null = useCode.getState().active): Promise<void> {
  const tab = id ? getTab(id) : undefined;
  const view = id ? viewOf(id) : null;
  if (!tab || !view || !id) return;
  const state = view.state;
  const sel = state.selection.main;
  const line = state.doc.lineAt(sel.head);
  const at = view.coordsAtPos(sel.head);
  useQuickFix.setState({
    open: true,
    ...CLOSED,
    tabId: id,
    doc: state.doc,
    line: line.number - 1,
    place: at ? { left: at.left, top: at.top, bottom: at.bottom } : null,
    loading: true,
  });
  if (!isOpenInServer(tab.repoId, tab.path)) {
    useQuickFix.setState({
      loading: false,
      note: 'Quick fixes come from the language server of this computer. No server has this file open.',
    });
    return;
  }
  try {
    flushChange(id);
    const r = await lspRequest<unknown>(tab.repoId, tab.path, 'textDocument/codeAction', {
      range: { start: positionOf(state.doc, sel.from), end: positionOf(state.doc, sel.to) },
      context: { diagnostics: contextDiagnostics(tab, line.number - 1), triggerKind: 1 },
    });
    const s = useQuickFix.getState();
    if (!s.open || s.tabId !== id || s.doc !== state.doc) return;
    const actions = fixActions(r);
    useQuickFix.setState({
      loading: false,
      actions,
      note: actions.length === 0 ? 'No quick fix for this line.' : null,
    });
  } catch (e) {
    if (useQuickFix.getState().tabId === id)
      useQuickFix.setState({
        loading: false,
        note: `The language server did not answer: ${message(e)}`,
      });
  }
}

/** Ask the server for the edit of an action that came with no edit. */
async function resolve(index: number): Promise<void> {
  const s = useQuickFix.getState();
  const action = s.actions[index];
  const tab = s.tabId ? getTab(s.tabId) : undefined;
  if (!action?.resolvable || !tab || index in s.resolved || s.resolving[index]) return;
  useQuickFix.setState((x) => ({ resolving: { ...x.resolving, [index]: true } }));
  let edit: WorkspaceEdit | null = null;
  try {
    const r = await lspRequest<unknown>(tab.repoId, tab.path, 'codeAction/resolve', {
      item: action.raw,
    });
    edit = fixActions([r])[0]?.edit ?? null;
  } catch {
    edit = null;
  }
  if (useQuickFix.getState().tabId !== tab.id) return;
  useQuickFix.setState((x) => ({
    resolved: { ...x.resolved, [index]: edit },
    resolving: { ...x.resolving, [index]: false },
  }));
}

/** The edit of an action: its own, or the one that the server gave later. */
function editOf(s: FixStore, index: number): WorkspaceEdit | null {
  const a = s.actions[index];
  if (!a) return null;
  return a.edit ?? s.resolved[index] ?? null;
}

/** The key of what an extension does itself for an action, or null. A language server gets no command. */
function extKey(a: FixAction | undefined): string | null {
  const key = (a?.raw.data as { key?: unknown } | undefined)?.key;
  return a?.raw.ext === true && typeof key === 'string' ? key : null;
}

/** Let the extension of an action do its part. */
function runExt(tab: CodeTab, key: string): void {
  hostFlush(tab.repoId, tab.path);
  hostAsk(tab.repoId, 'moss/accept', { key }, 900_000).catch((e) =>
    toast(message(e), { tone: 'error' }),
  );
}

/** Apply the action under the cursor. */
export async function applyQuickFix(index = useQuickFix.getState().index): Promise<void> {
  const s = useQuickFix.getState();
  const tab = s.tabId ? getTab(s.tabId) : undefined;
  const action = s.actions[index];
  if (!tab || !action || s.applying) return;
  if (action.disabled) {
    useQuickFix.setState({ note: action.disabled });
    return;
  }
  const edit = editOf(s, index);
  if (!edit) {
    if (action.resolvable && !(index in s.resolved)) await resolve(index);
    if (!editOf(useQuickFix.getState(), index)) {
      const key = extKey(action);
      if (key) {
        closeQuickFix(true);
        runExt(tab, key);
        return;
      }
      useQuickFix.setState({
        note: action.command
          ? 'This action runs a command of the language server. Moss does not run it.'
          : 'This action has no change to apply.',
      });
      return;
    }
    return applyQuickFix(index);
  }
  const view = viewOf(tab.id);
  if (!view || view.state.doc !== s.doc) {
    useQuickFix.setState({
      note: 'The file changed after the list opened. Open the quick fixes again.',
    });
    return;
  }
  const parts = editParts(edit, tab.path);
  if (getTab(tab.id)?.truncated) {
    useQuickFix.setState({
      note: 'Moss shows only the first part of this large file, so it does not apply a fix to it.',
    });
    return;
  }
  const write = useAccess.getState().repos[tab.repoId]?.write === true;
  if (!write) {
    useQuickFix.setState({ note: 'Allow changes for this repo first. Then apply the fix.' });
    return;
  }
  if (parts.front.length === 0 && parts.others.length === 0) {
    useQuickFix.setState({
      note:
        parts.fileOps > 0
          ? 'This fix makes, renames or deletes files. Moss does not apply it.'
          : 'This fix has no change for the files of the repo.',
    });
    return;
  }
  useQuickFix.setState({ applying: true });
  const done = await applyEditParts(tab, view, parts, 'input.quickfix');
  if (parts.others.length > 0) {
    showTab(tab.id);
    const words = `${done.files} ${done.files === 1 ? 'file' : 'files'}`;
    toast(
      done.missed > 0
        ? `The fix changed ${words}. Moss could not open ${done.missed} more: their changes did not apply.`
        : `The fix changed ${words}. Save them to keep the change.`,
      done.missed > 0 ? { tone: 'error' } : {},
    );
  }
  closeQuickFix(true);
  const key = extKey(action);
  if (key) runExt(tab, key);
}

function keymapIs(k: Keymap): boolean {
  return ideDef(useCode.getState().ide).keymap === k;
}

/** The keys of quick fixes in the editor: Option-Return in Gusto, Command-. in Soul. */
export function quickFixKeys(tab: CodeTab): Extension[] {
  return [
    Prec.high(
      keymap.of([
        {
          key: 'Alt-Enter',
          run: () => {
            if (!keymapIs('intellij')) return false;
            void openQuickFix(tab.id);
            return true;
          },
        },
        {
          key: 'Mod-.',
          run: () => {
            if (!keymapIs('vscode')) return false;
            void openQuickFix(tab.id);
            return true;
          },
        },
      ]),
    ),
  ];
}

const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/** The preview of the action under the cursor. */
function usePreview(s: FixStore, tab: CodeTab | undefined) {
  const edit = editOf(s, s.index);
  return useMemo(() => {
    if (!tab || !edit || !s.doc) return null;
    const parts: EditParts = editParts(edit, tab.path);
    const front: Preview | null =
      parts.front.length > 0 ? editPreview(s.doc.toString(), parts.front) : null;
    return { parts, front };
  }, [edit, tab, s.doc]);
}

/** The list of quick fixes over the IDE, at the caret. */
export function QuickFixLayer(_props: { repoId: string }) {
  const s = useQuickFix();
  const tab = s.tabId ? getTab(s.tabId) : undefined;
  const layer = useRef<HTMLDivElement | null>(null);
  const card = useRef<HTMLDivElement | null>(null);
  const [box, setBox] = useState<CSSProperties | null>(null);
  const preview = usePreview(s, tab);
  const active = s.actions[s.index];

  // The card stands under the caret, or over it when there is no room under it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new content of the card changes its height, so the card measures again
  useLayoutEffect(() => {
    if (!s.open) {
      setBox(null);
      return;
    }
    if (!layer.current || !card.current) return;
    const r = layer.current.getBoundingClientRect();
    const c = card.current.getBoundingClientRect();
    const place = s.place ?? {
      left: r.left + r.width / 2 - 230,
      top: r.top + 120,
      bottom: r.top + 120,
    };
    const left = Math.max(8, Math.min(place.left - r.left - 14, r.width - c.width - 8));
    const below = place.bottom - r.top + 6;
    const top =
      below + c.height > r.height - 8 ? Math.max(8, place.top - r.top - c.height - 6) : below;
    setBox({ left, top });
  }, [s.open, s.place, s.actions, s.note, s.loading, preview]);

  // The card takes the focus when it has its place (a hidden card cannot take it).
  const placed = box !== null;
  useEffect(() => {
    if (s.open && placed) card.current?.focus({ preventScroll: true });
  }, [s.open, placed]);

  // A click outside, a scroll of the editor, or another file in front closes the card.
  useEffect(() => {
    if (!s.open) return;
    const down = (e: PointerEvent) => {
      if (!card.current?.contains(e.target as Node)) closeQuickFix(false);
    };
    const view = s.tabId ? viewOf(s.tabId) : null;
    const scroll = () => closeQuickFix(false);
    document.addEventListener('pointerdown', down, true);
    view?.scrollDOM.addEventListener('scroll', scroll, { passive: true });
    const off = useCode.subscribe((c, b) => {
      if (c.ide !== b.ide || c.active !== b.active) closeQuickFix(false);
    });
    return () => {
      document.removeEventListener('pointerdown', down, true);
      view?.scrollDOM.removeEventListener('scroll', scroll);
      off();
    };
  }, [s.open, s.tabId]);

  // The action under the cursor gets its edit, when the server gives it later.
  useEffect(() => {
    if (s.open && active?.resolvable && !(s.index in s.resolved)) void resolve(s.index);
  }, [s.open, s.index, active, s.resolved]);

  if (!s.open) return null;

  const move = (d: number) =>
    useQuickFix.setState((x) => ({
      index: Math.max(0, Math.min(x.actions.length - 1, x.index + d)),
      note: x.loading || x.actions.length === 0 ? x.note : null,
    }));
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeQuickFix(true);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      move(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      move(-1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      void applyQuickFix();
    } else if (e.key === 'Tab') {
      e.preventDefault();
    }
  };

  const loadingEdit = !!active && !editOf(s, s.index) && s.resolving[s.index] === true;
  const commandOnly = !!active && !editOf(s, s.index) && !active.resolvable && !!active.command;
  return (
    <div ref={layer} className="gusto-fix-layer">
      <div
        ref={card}
        className="gusto-fix"
        style={box ?? { visibility: 'hidden' }}
        role="dialog"
        aria-label={`Quick fixes for line ${s.line + 1}`}
        tabIndex={-1}
        onKeyDown={onKey}
        data-testid="quickfix"
      >
        <header className="gusto-fix-head">
          <span className="gusto-fix-bulb" aria-hidden>
            <Glyph name="bulb" size={13} />
          </span>
          <span className="gusto-fix-title">Quick fixes</span>
          <span className="gusto-fix-where">
            {tab ? fileName(tab.path) : ''} · line {s.line + 1}
          </span>
        </header>
        {s.loading ? (
          <p className="gusto-fix-note">
            <Wait activity="reading">Asking the language server…</Wait>
          </p>
        ) : null}
        {s.actions.length > 0 ? (
          <div className="gusto-fix-list" role="listbox" aria-label="Actions">
            {s.actions.map((a, i) => (
              <div
                // biome-ignore lint/suspicious/noArrayIndexKey: the list of one request does not change its order
                key={`${i}:${a.title}`}
                role="option"
                tabIndex={-1}
                aria-selected={i === s.index}
                className={`gusto-fix-item ${i === s.index ? 'is-active' : ''} ${a.disabled ? 'is-disabled' : ''}`}
                onMouseEnter={() => useQuickFix.setState({ index: i })}
                onClick={() => {
                  useQuickFix.setState({ index: i });
                  void applyQuickFix(i);
                }}
                onKeyDown={onKey}
                data-testid={`quickfix-item-${i}`}
              >
                <span className={`gusto-fix-kind ${a.preferred ? 'is-preferred' : ''}`} aria-hidden>
                  {a.command && !a.edit && !a.resolvable
                    ? '›'
                    : a.kind?.startsWith('refactor')
                      ? '↻'
                      : '✦'}
                </span>
                <span className="gusto-fix-label">{a.title}</span>
                {i === s.index ? <kbd className="rumi-moss-kbd">↩</kbd> : null}
              </div>
            ))}
          </div>
        ) : null}
        {/* Assistant panels: Explain, Fix, Write a test, or ask about the line or the selection. */}
        <section className="gusto-fix-ai" aria-label="Ask the assistant">
          {SELECTION_ITEMS.map((x) => (
            <button
              type="button"
              key={x.act}
              className="gusto-fix-ai-btn"
              onClick={() => {
                closeQuickFix(false);
                actOnSelection(x.act);
              }}
            >
              {x.title}
            </button>
          ))}
        </section>
        {active ? (
          <section className="gusto-fix-preview" aria-label="Preview of the change">
            {active.disabled ? (
              <p className="gusto-fix-note">{active.disabled}</p>
            ) : commandOnly ? (
              <p className="gusto-fix-note">
                This action runs a command of the language server. Moss does not run it.
              </p>
            ) : loadingEdit ? (
              <p className="gusto-fix-note">
                <Wait activity="reading">Asking for the change…</Wait>
              </p>
            ) : preview ? (
              <PreviewView path={tab?.path ?? ''} front={preview.front} parts={preview.parts} />
            ) : (
              <p className="gusto-fix-note">
                {extKey(active)
                  ? 'The extension does this itself.'
                  : 'This action has no change to show.'}
              </p>
            )}
          </section>
        ) : null}
        {s.note && !s.loading ? (
          <p className={`gusto-fix-note ${s.actions.length > 0 ? 'is-warn' : ''}`} role="status">
            {s.note}
          </p>
        ) : null}
        <footer className="gusto-fix-foot">
          <button
            type="button"
            className="rumi-moss-button is-primary gusto-fix-apply"
            disabled={!active || !!active.disabled || commandOnly || s.applying}
            onClick={() => void applyQuickFix()}
            data-testid="quickfix-apply"
          >
            Apply <kbd className="rumi-moss-kbd">↩</kbd>
          </button>
          <span className="gusto-fix-hint">
            <kbd className="rumi-moss-kbd">↑↓</kbd> choose ·{' '}
            <kbd className="rumi-moss-kbd">esc</kbd> close
          </span>
        </footer>
      </div>
    </div>
  );
}

/**
 * The preview of an edit: the lines of the file in front, and the other files with their number of lines.
 * `noun` is what the edit is called in the words ("fix", "rename"). With `renames`, the renames of files
 * are a part of the edit, so they show as that and not as something that Rumi leaves out.
 */
export function PreviewView({
  path,
  front,
  parts,
  noun = 'fix',
  renames = false,
}: {
  path: string;
  front: Preview | null;
  parts: EditParts;
  noun?: string;
  renames?: boolean;
}) {
  return (
    <>
      {front ? (
        <>
          <p className="gusto-fix-file">
            <span>{fileName(path)}</span>
            <span className="gusto-fix-count">
              {front.removed > 0 ? <span className="is-old">−{front.removed}</span> : null}
              {front.added > 0 ? <span className="is-new">+{front.added}</span> : null}
            </span>
          </p>
          <div className="gusto-fix-diff" data-testid="quickfix-preview">
            {front.hunks.map((h, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: the hunks are in a fixed order
              <div key={i} className="gusto-fix-hunk">
                {h.map((l, j) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: the lines are in a fixed order
                  <div key={j} className={`gusto-fix-line is-${l.kind}`}>
                    <span className="gusto-fix-no">{l.kind === 'new' ? '' : l.line}</span>
                    <span className="gusto-fix-sign" aria-hidden>
                      {l.kind === 'old' ? '−' : l.kind === 'new' ? '+' : ''}
                    </span>
                    <code>{l.text || ' '}</code>
                  </div>
                ))}
              </div>
            ))}
            {front.more ? <p className="gusto-fix-more">The change has more lines.</p> : null}
          </div>
        </>
      ) : null}
      {parts.others.length > 0 ? (
        <div className="gusto-fix-others">
          <p className="gusto-fix-sub">
            {parts.others.length === 1
              ? `This ${noun} changes 1 other file. Moss opens it and applies the change.`
              : `This ${noun} changes ${parts.others.length} other files. Moss opens them and applies the change.`}
          </p>
          <ul>
            {parts.others.map((o) => {
              const n = touchedLines(o.edits);
              return (
                <li key={o.path} title={o.path}>
                  <span className="gusto-fix-other-name">{fileName(o.path)}</span>
                  <span className="gusto-fix-other-lines">
                    {n} {n === 1 ? 'line' : 'lines'}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
      {renames && parts.renames.length > 0 ? (
        <div className="gusto-fix-others">
          <p className="gusto-fix-sub">
            {parts.renames.length === 1
              ? `This ${noun} also renames a file. Moss saves the files first.`
              : `This ${noun} also renames ${parts.renames.length} files. Moss saves the files first.`}
          </p>
          <ul>
            {parts.renames.map((r) => (
              <li key={`${r.from}>${r.to}`} title={`${r.from} → ${r.to}`}>
                <span className="gusto-fix-other-name">
                  {fileName(r.from)} → {fileName(r.to)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {parts.outside + parts.fileOps - (renames ? parts.renames.length : 0) > 0 ? (
        <p className="gusto-fix-note is-warn">
          Moss does not apply the parts of this {noun} that{' '}
          {renames ? 'make or delete files' : 'make, rename or delete files'}, or that change files
          outside the repo.
        </p>
      ) : null}
    </>
  );
}
