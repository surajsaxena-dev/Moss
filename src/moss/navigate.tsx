/**
 * Go to the implementation or to the type definition of the name at the
 * caret. One place opens at once. Several places show in a short list at
 * the caret: ↑↓ choose, ↩ opens, esc closes.
 *
 * The language server answers; a place outside the repo shows as a note,
 * because Moss opens only the files of the repo.
 */
import { type KeyboardEvent, useEffect, useRef } from 'react';
import { create } from 'zustand';
import { Glyph } from '../ui/icons.tsx';
import { toast } from '../ui/toast.ts';
import { CaretCard, type CaretPlace, caretPlace } from './CaretCard.tsx';
import { type Place, placesOf, positionOf } from './convert.ts';
import { flushChange, openFile, viewOf } from './docs.ts';
import { isOpenInServer, lspRequest } from './lsp.ts';
import { getTab, useCode } from './store.ts';

export type GoKind = 'implementation' | 'typeDefinition';

const METHOD = {
  implementation: 'textDocument/implementation',
  typeDefinition: 'textDocument/typeDefinition',
} as const;

const WORDS: Record<GoKind, { one: string; many: string }> = {
  implementation: { one: 'implementation', many: 'Implementations' },
  typeDefinition: { one: 'type definition', many: 'Type definitions' },
};

interface PickStore {
  open: boolean;
  tabId: string | null;
  kind: GoKind;
  name: string;
  place: CaretPlace | null;
  items: Array<Place & { path: string }>;
  index: number;
}

const CLOSED: Omit<PickStore, 'open'> = {
  tabId: null,
  kind: 'implementation',
  name: '',
  place: null,
  items: [],
  index: 0,
};

export const usePick = create<PickStore>(() => ({ open: false, ...CLOSED }));

export function closePick(focusEditor = true): void {
  const id = usePick.getState().tabId;
  usePick.setState({ open: false, ...CLOSED });
  if (focusEditor && id) viewOf(id)?.focus();
}

/** The places of a list that are files of the repo, without a place twice. */
export function repoPlaces(places: readonly Place[]): Array<Place & { path: string }> {
  const seen = new Set<string>();
  const out: Array<Place & { path: string }> = [];
  for (const p of places) {
    if (!p.path) continue;
    const key = `${p.path}:${p.line}:${p.character}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...p, path: p.path });
  }
  return out;
}

/** Go to the implementation or the type definition of the name at the caret of a file. */
export async function goTo(
  id: string | null = useCode.getState().active,
  kind: GoKind = 'implementation',
): Promise<void> {
  const tab = id ? getTab(id) : undefined;
  const view = id ? viewOf(id) : null;
  if (!tab || !view || !id) return;
  const words = WORDS[kind];
  if (!isOpenInServer(tab.repoId, tab.path)) {
    toast(`The ${words.one} comes from a language server. No server has this file open.`);
    return;
  }
  const state = view.state;
  const head = state.selection.main.head;
  try {
    flushChange(id);
    const r = await lspRequest<unknown>(tab.repoId, tab.path, METHOD[kind], {
      position: positionOf(state.doc, head),
    });
    const all = placesOf(r);
    const items = repoPlaces(all);
    if (items.length === 0) {
      toast(
        all.length > 0
          ? `The ${words.one} is in a file outside the repo.`
          : `Moss found no ${words.one} here.`,
      );
      return;
    }
    const first = items[0];
    if (items.length === 1 && first) {
      await openFile(tab.repoId, first.path, first.line + 1, first.character + 1);
      return;
    }
    const word = state.wordAt(head);
    usePick.setState({
      open: true,
      ...CLOSED,
      tabId: id,
      kind,
      name: word ? state.sliceDoc(word.from, word.to) : '',
      place: caretPlace(id),
      items: items.slice(0, 60),
    });
  } catch (error) {
    toast((error as Error).message, { tone: 'error' });
  }
}

async function choose(index: number): Promise<void> {
  const s = usePick.getState();
  const tab = s.tabId ? getTab(s.tabId) : undefined;
  const item = s.items[index];
  if (!tab || !item) return;
  closePick(false);
  await openFile(tab.repoId, item.path, item.line + 1, item.character + 1);
}

const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const folderOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

/** The list of places over the IDE, at the caret. */
export function PickLayer() {
  const s = usePick();
  const list = useRef<HTMLDivElement | null>(null);

  // The row that is chosen stays in view.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the index moves the row into view
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [s.index]);

  if (!s.open) return null;

  const move = (d: number) =>
    usePick.setState((x) => ({
      index: Math.max(0, Math.min(x.items.length - 1, x.index + d)),
    }));
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closePick(true);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      move(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      move(-1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      void choose(s.index);
    } else if (e.key === 'Tab') {
      e.preventDefault();
    }
  };
  const words = WORDS[s.kind];
  return (
    <CaretCard
      place={s.place}
      tabId={s.tabId}
      label={words.many}
      testId="pick"
      width={440}
      onClose={closePick}
      onKeyDown={onKey}
      rerun={s.items.length}
    >
      <header className="gusto-fix-head">
        <span className="gusto-fix-bulb" aria-hidden>
          <Glyph name="seek" size={13} />
        </span>
        <span className="gusto-fix-title">{words.many}</span>
        <span className="gusto-fix-where">
          {s.name ? `${s.name} · ` : ''}
          {s.items.length}
        </span>
      </header>
      <div
        ref={list}
        className="gusto-fix-list rumi-lsp-places"
        role="listbox"
        aria-label={words.many}
      >
        {s.items.map((p, i) => (
          <div
            key={`${p.path}:${p.line}:${p.character}`}
            role="option"
            tabIndex={-1}
            aria-selected={i === s.index}
            className={`gusto-fix-item ${i === s.index ? 'is-active' : ''}`}
            onMouseEnter={() => usePick.setState({ index: i })}
            onClick={() => void choose(i)}
            onKeyDown={onKey}
            title={`${p.path}:${p.line + 1}`}
            data-testid={`pick-item-${i}`}
          >
            <span className="gusto-fix-label">
              <b>{fileName(p.path)}</b>
              {folderOf(p.path) ? <small>{folderOf(p.path)}</small> : null}
            </span>
            <span className="rumi-lsp-line">{p.line + 1}</span>
            {i === s.index ? <kbd className="rumi-moss-kbd">↩</kbd> : null}
          </div>
        ))}
      </div>
      <footer className="gusto-fix-foot">
        <span className="gusto-fix-hint">
          <kbd className="rumi-moss-kbd">↑↓</kbd> choose · <kbd className="rumi-moss-kbd">esc</kbd>{' '}
          close
        </span>
      </footer>
    </CaretCard>
  );
}
