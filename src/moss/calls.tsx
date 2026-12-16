/**
 * Callers and callees: who calls the function at the caret, and what it
 * calls. The language server answers ("call hierarchy"). The card has two
 * lists. ↑↓ choose, ↩ opens the place, → makes the chosen function the one
 * in the middle, ← goes back, esc closes.
 */

import { type KeyboardEvent, useEffect, useRef } from 'react';
import { create } from 'zustand';
import { Wait } from '../ui/fx/index.ts';
import { Glyph } from '../ui/icons.tsx';
import { toast } from '../ui/toast.ts';
import { CaretCard, type CaretPlace, caretPlace } from './CaretCard.tsx';
import { positionOf } from './convert.ts';
import { flushChange, openFile, viewOf } from './docs.ts';
import { isOpenInServer, lspRequest } from './lsp.ts';
import { type CallEntry, callEntries, callRoot, kindWord } from './lspedit.ts';
import { getTab, useCode } from './store.ts';

interface CallsStore {
  open: boolean;
  tabId: string | null;
  place: CaretPlace | null;
  root: CallEntry | null;
  /** The functions that were in the middle before: ← goes back. */
  trail: CallEntry[];
  incoming: CallEntry[];
  outgoing: CallEntry[];
  loading: boolean;
  note: string | null;
  /** The row that is chosen: the callers first, then the callees. */
  index: number;
}

const CLOSED: Omit<CallsStore, 'open'> = {
  tabId: null,
  place: null,
  root: null,
  trail: [],
  incoming: [],
  outgoing: [],
  loading: false,
  note: null,
  index: 0,
};

export const useCalls = create<CallsStore>(() => ({ open: false, ...CLOSED }));

export function closeCalls(focusEditor = true): void {
  const id = useCalls.getState().tabId;
  useCalls.setState({ open: false, ...CLOSED });
  if (focusEditor && id) viewOf(id)?.focus();
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Read the callers and the callees of a function. */
async function load(tabId: string, root: CallEntry, trail: CallEntry[]): Promise<void> {
  const tab = getTab(tabId);
  if (!tab) return;
  useCalls.setState({ root, trail, loading: true, note: null, index: 0 });
  try {
    const [inc, out] = await Promise.all([
      lspRequest<unknown>(tab.repoId, tab.path, 'callHierarchy/incomingCalls', { item: root.raw }),
      lspRequest<unknown>(tab.repoId, tab.path, 'callHierarchy/outgoingCalls', { item: root.raw }),
    ]);
    const s = useCalls.getState();
    if (s.tabId !== tabId || s.root !== root) return;
    useCalls.setState({
      loading: false,
      incoming: callEntries(inc, 'in'),
      outgoing: callEntries(out, 'out'),
    });
  } catch (e) {
    if (useCalls.getState().tabId === tabId)
      useCalls.setState({
        loading: false,
        incoming: [],
        outgoing: [],
        note: `The language server did not answer: ${message(e)}`,
      });
  }
}

/** Open the callers and callees of the function at the caret of a file (the file in front when no id). */
export async function openCalls(id: string | null = useCode.getState().active): Promise<void> {
  const tab = id ? getTab(id) : undefined;
  const view = id ? viewOf(id) : null;
  if (!tab || !view || !id) return;
  if (!isOpenInServer(tab.repoId, tab.path)) {
    toast('Callers and callees come from a language server. No server has this file open.');
    return;
  }
  const state = view.state;
  flushChange(id);
  try {
    const r = await lspRequest<unknown>(tab.repoId, tab.path, 'textDocument/prepareCallHierarchy', {
      position: positionOf(state.doc, state.selection.main.head),
    });
    const root = callRoot(r);
    if (!root) {
      toast('Put the caret in the name of a function or a method, then try again.');
      return;
    }
    useCalls.setState({ open: true, ...CLOSED, tabId: id, place: caretPlace(id) });
    await load(id, root, []);
  } catch (error) {
    toast((error as Error).message, { tone: 'error' });
  }
}

function rowAt(s: CallsStore, index: number): CallEntry | undefined {
  return index < s.incoming.length ? s.incoming[index] : s.outgoing[index - s.incoming.length];
}

async function openRow(index: number): Promise<void> {
  const s = useCalls.getState();
  const tab = s.tabId ? getTab(s.tabId) : undefined;
  const row = rowAt(s, index);
  if (!tab || !row) return;
  if (!row.path) {
    toast(`${row.name} is in a file outside the repo.`);
    return;
  }
  closeCalls(false);
  await openFile(tab.repoId, row.path, row.line + 1, row.character + 1);
}

function drill(index: number): void {
  const s = useCalls.getState();
  const row = rowAt(s, index);
  if (!row || !s.tabId || !s.root) return;
  void load(s.tabId, row, [...s.trail, s.root]);
}

function back(): void {
  const s = useCalls.getState();
  const prev = s.trail[s.trail.length - 1];
  if (!prev || !s.tabId) return;
  void load(s.tabId, prev, s.trail.slice(0, -1));
}

const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1);

function Row({ row, index, active }: { row: CallEntry; index: number; active: boolean }) {
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the card has the keys (↑↓ and ↩)
    <div
      role="option"
      tabIndex={-1}
      aria-selected={active}
      className={`gusto-fix-item ${active ? 'is-active' : ''}`}
      onMouseEnter={() => useCalls.setState({ index })}
      onClick={() => void openRow(index)}
      title={row.path ? `${row.path}:${row.line + 1}` : 'A file outside the repo'}
      data-testid={`calls-row-${index}`}
    >
      <span className="gusto-fix-kind" aria-hidden>
        {kindWord(row.kind).charAt(0)}
      </span>
      <span className="gusto-fix-label">
        <b>{row.name}</b>
        {row.path ? <small>{fileName(row.path)}</small> : null}
      </span>
      <span className="rumi-lsp-line">{row.path ? row.line + 1 : ''}</span>
      <button
        type="button"
        className="rumi-lsp-drill"
        aria-label={`Show the callers and callees of ${row.name}`}
        title="Show the callers and callees of this one"
        onClick={(e) => {
          e.stopPropagation();
          drill(index);
        }}
        data-testid={`calls-drill-${index}`}
      >
        ›
      </button>
    </div>
  );
}

/** The callers and callees over the IDE, at the caret. */
export function CallsLayer() {
  const s = useCalls();
  const list = useRef<HTMLDivElement | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the index moves the row into view
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [s.index]);

  if (!s.open) return null;

  const total = s.incoming.length + s.outgoing.length;
  const move = (d: number) =>
    useCalls.setState((x) => ({
      index: Math.max(0, Math.min(Math.max(0, total - 1), x.index + d)),
    }));
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeCalls(true);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      move(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      move(-1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      drill(s.index);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      back();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      void openRow(s.index);
    } else if (e.key === 'Tab') {
      e.preventDefault();
    }
  };
  return (
    <CaretCard
      place={s.place}
      tabId={s.tabId}
      label="Callers and callees"
      testId="calls"
      width={500}
      onClose={closeCalls}
      onKeyDown={onKey}
      rerun={`${s.loading}:${s.incoming.length}:${s.outgoing.length}:${s.note}`}
    >
      <header className="gusto-fix-head">
        <span className="gusto-fix-bulb" aria-hidden>
          <Glyph name="flow" size={13} />
        </span>
        <span className="gusto-fix-title">Callers and callees</span>
        <span className="gusto-fix-where">{s.root?.name ?? ''}</span>
      </header>
      {s.trail.length > 0 ? (
        <button type="button" className="rumi-lsp-back" onClick={back} data-testid="calls-back">
          ‹ {s.trail[s.trail.length - 1]?.name}
        </button>
      ) : null}
      {s.loading ? (
        <p className="gusto-fix-note">
          <Wait activity="reading">Asking the language server…</Wait>
        </p>
      ) : null}
      <div ref={list} className="rumi-lsp-calls">
        {!s.loading ? (
          <>
            <p className="gusto-fix-sub rumi-lsp-sub" data-testid="calls-callers">
              Called by · {s.incoming.length}
            </p>
            <div className="gusto-fix-list" role="listbox" aria-label="Callers">
              {s.incoming.map((row, i) => (
                <Row
                  key={`in:${row.path}:${row.line}:${row.name}`}
                  row={row}
                  index={i}
                  active={s.index === i}
                />
              ))}
              {s.incoming.length === 0 ? (
                <p className="gusto-fix-note">Nothing calls it here.</p>
              ) : null}
            </div>
            <p className="gusto-fix-sub rumi-lsp-sub" data-testid="calls-callees">
              Calls · {s.outgoing.length}
            </p>
            <div className="gusto-fix-list" role="listbox" aria-label="Callees">
              {s.outgoing.map((row, i) => (
                <Row
                  key={`out:${row.path}:${row.line}:${row.name}`}
                  row={row}
                  index={s.incoming.length + i}
                  active={s.index === s.incoming.length + i}
                />
              ))}
              {s.outgoing.length === 0 ? (
                <p className="gusto-fix-note">It calls nothing here.</p>
              ) : null}
            </div>
          </>
        ) : null}
      </div>
      {s.note && !s.loading ? (
        <p className="gusto-fix-note is-warn" role="status">
          {s.note}
        </p>
      ) : null}
      <footer className="gusto-fix-foot">
        <span className="gusto-fix-hint">
          <kbd className="rumi-moss-kbd">↑↓</kbd> choose · <kbd className="rumi-moss-kbd">↩</kbd>{' '}
          open · <kbd className="rumi-moss-kbd">→</kbd> go in ·{' '}
          <kbd className="rumi-moss-kbd">←</kbd> back · <kbd className="rumi-moss-kbd">esc</kbd>{' '}
          close
        </span>
      </footer>
    </CaretCard>
  );
}
