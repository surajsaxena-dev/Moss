/**
 * The parts of Moss that all IDEs and all looks use: an editor group (its
 * tabs and its editor view), the bars for a conflict and for a close with
 * changes, the chip of the language server, and the symbols of a file.
 *
 * Each look shows the open files in its own way: tabs in a bar, tabs of
 * pages in a stack (Strata), or no tabs (the tray of Tide and the trail of
 * Constellation show them).
 */

import { EditorView } from '@codemirror/view';
import { openApp } from '@engine';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { create } from 'zustand';
import { useWorld } from '../kernel/world.ts';
import { Wait } from '../ui/fx/index.ts';
import { Glyph } from '../ui/icons.tsx';
import { attachView, closeTab, openFile, reload, save, stateOf } from './docs.ts';
import { EditorMenu } from './EditorMenu.tsx';
import { groupsOf, ideDef } from './ides.ts';
import { languageIdOf } from './langtable.ts';
import { chipOf } from './languages/model.ts';
import { openLanguages } from './languages/ui.ts';
import { Edge } from './layout/index.ts';
import { useLsp } from './lsp.ts';
import { type OutlineItem, outlineOf } from './outline.ts';
import { Paper } from './Paper.tsx';
// Pulse: a request file opens as its request page.
import { isRequestPath } from './pulse/format.ts';
import { RequestPage } from './pulse/Page.tsx';
import { TimeScrubber, useScrub } from './Scrubber.tsx';
import { type CodeTab, focusGroup, groupIn, moveTab, showTab, useCode } from './store.ts';

/** The id of the language server of a file, or null: from the table of the languages (langtable.ts). */
export function languageOfPath(path: string): string | null {
  return languageIdOf(path);
}

export interface CaretPos {
  line: number;
  col: number;
  /** The offset of the caret in the text. */
  head: number;
}

/**
 * The caret of the editor of each group: its line, its column and its
 * offset, the group that changed last, and the time of the last typed text
 * (Tide fades its controls while you type).
 */
export const useCaret = create<{
  pos: [CaretPos, CaretPos];
  group: 0 | 1;
  typedAt: number;
  movedAt: number;
}>(() => ({
  pos: [
    { line: 1, col: 1, head: 0 },
    { line: 1, col: 1, head: 0 },
  ],
  group: 0,
  typedAt: 0,
  movedAt: 0,
}));

/**
 * The editor view of a group. It shows the tab in front; the other tabs keep
 * their states.
 *
 * The view lives in a shadow root. There, CodeMirror puts its styles in a
 * constructable style sheet, which the CSP of the desktop allows. (In the
 * document itself it would write a `<style>` element, which the CSP blocks.)
 */
export function Editor({ tab, group }: { tab: CodeTab; group: 0 | 1 }) {
  const box = useRef<HTMLDivElement | null>(null);
  const view = useRef<EditorView | null>(null);

  useEffect(() => {
    if (!box.current) return;
    const shadow = box.current.shadowRoot ?? box.current.attachShadow({ mode: 'open' });
    const v = new EditorView({
      root: shadow,
      parent: shadow,
      dispatchTransactions: (trs, ev) => {
        ev.update(trs);
        const head = ev.state.selection.main.head;
        const line = ev.state.doc.lineAt(head);
        const typed = trs.some((tr) => tr.docChanged && tr.isUserEvent('input'));
        const deleted = trs.some((tr) => tr.docChanged && tr.isUserEvent('delete'));
        const st = useCaret.getState();
        const old = st.pos[group];
        const col = head - line.from + 1;
        if (old.head === head && old.line === line.number && !typed && !deleted) return;
        const pos: [CaretPos, CaretPos] = [...st.pos];
        pos[group] = { line: line.number, col, head };
        const now = Date.now();
        useCaret.setState({
          pos,
          group,
          movedAt: now,
          ...(typed || deleted ? { typedAt: now } : {}),
        });
      },
    });
    view.current = v;
    return () => {
      attachView(group, null, null);
      v.destroy();
      view.current = null;
    };
  }, [group]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new tab, or the end of its load, shows it
  useEffect(() => {
    if (view.current && stateOf(tab.id)) attachView(group, view.current, tab.id);
  }, [tab.id, tab.loading, group]);

  return (
    <div className="relative min-h-0 flex-1" onFocusCapture={() => focusGroup(group)}>
      <div
        ref={box}
        className="rumi-cm"
        data-testid={group === 0 ? 'code-editor' : 'code-editor-2'}
        data-path={tab.path}
      />
    </div>
  );
}

export function ConflictBar({ tab }: { tab: CodeTab }) {
  if (!tab.conflict) return null;
  return (
    <div className="rumi-code-conflict" role="alert" data-testid="code-conflict">
      <Glyph name="refresh" size={14} />
      <p className="flex-1 text-[12px]">
        {tab.conflict.gone
          ? 'This file is not on disk now. Save it again, or close it.'
          : 'This file changed on disk after you opened it. Reload it (your changes go away), or keep your text and save it over the file.'}
      </p>
      {tab.conflict.gone ? null : (
        <button
          type="button"
          className="rumi-mini-button"
          onClick={() => void reload(tab.id)}
          data-testid="code-reload"
        >
          Reload
        </button>
      )}
      <button
        type="button"
        className="rumi-mini-button"
        onClick={() => void save(tab.id, true)}
        data-testid="code-keep-mine"
      >
        {tab.conflict.gone ? 'Save again' : 'Keep mine'}
      </button>
    </div>
  );
}

export function ClosePrompt() {
  const closing = useCode((s) => s.closing);
  const tab = useCode((s) => s.tabs.find((t) => t.id === s.closing));
  if (!closing || !tab) return null;
  return (
    <div className="rumi-code-conflict" role="alertdialog" aria-label="Unsaved changes">
      <p className="flex-1 text-[12px]">
        Save the changes of <b>{tab.path}</b> before you close it?
      </p>
      <button
        type="button"
        className="rumi-mini-button"
        onClick={async () => {
          if (await save(tab.id)) closeTab(tab.id, true);
        }}
      >
        Save
      </button>
      <button type="button" className="rumi-mini-button" onClick={() => closeTab(tab.id, true)}>
        Do not save
      </button>
      <button
        type="button"
        className="rumi-mini-button"
        onClick={() => useCode.setState({ closing: null })}
      >
        Cancel
      </button>
    </div>
  );
}

/**
 * The name of a language server for people. Moss names no other product:
 * the label of the Java server of the kernel names one, so it shows as the
 * Java language server.
 */
export function serverName(label: string | null | undefined): string | null {
  if (!label) return null;
  return /\bJDT\b/.test(label) ? 'Java language server' : label;
}

export function LspChip({ repoId, tab }: { repoId: string; tab: CodeTab | null }) {
  const status = useLsp((s) => s.status[repoId]);
  const open = useLsp((s) => (tab ? s.open[tab.id] : undefined));
  const why = useLsp((s) => (tab ? s.why[tab.id] : undefined));
  const installs = useLsp((s) => s.installs);
  const lang = tab ? languageOfPath(tab.path) : null;
  const st = status?.find((l) => l.language === lang);
  if (!tab || !lang) return null;
  const chip = chipOf(st, open !== undefined, installs);
  const title = why ?? st?.message ?? chip.text;
  // A chip that has something to get or to read opens the Languages sheet at this language.
  if (chip.opens)
    return (
      <button
        type="button"
        className={`rumi-lsp-chip is-${chip.tone}`}
        title={`${title} Click to see the languages of this repo.`}
        onClick={() => openLanguages(lang)}
        data-testid="code-lsp"
      >
        <ChipText chip={chip} />
      </button>
    );
  return (
    <span className={`rumi-lsp-chip is-${chip.tone}`} title={title} data-testid="code-lsp">
      <ChipText chip={chip} />
    </span>
  );
}

/** The words of the chip of the language server; an orb goes before them while it gets or starts. */
function ChipText({ chip }: { chip: { text: string; tone: string } }) {
  return chip.tone === 'busy' ? <Wait activity="opening">{chip.text}</Wait> : chip.text;
}

/** The outline items around a line: the class, then the function in it. */
export function chainAt(items: OutlineItem[], line: number): OutlineItem[] {
  const stack: OutlineItem[] = [];
  for (const it of items) {
    if (it.line > line) break;
    stack.length = Math.min(stack.length, it.depth);
    stack[it.depth] = it;
  }
  return stack.filter(Boolean);
}

const KIND_MARK: Record<OutlineItem['kind'], string> = { cell: '%', class: 'C', function: 'ƒ' };

/**
 * The jump bar over the editor: the repo, the folders, the file and the
 * symbol at the cursor. A click on the symbol lists all the symbols.
 */
function JumpBar({ tab, group }: { tab: CodeTab; group: 0 | 1 }) {
  const repo = useWorld((s) => s.islands.find((i) => i.repoId === tab.repoId));
  return (
    <nav className="rumi-jump" aria-label="Jump bar" data-testid="moss-jump">
      <span className="rumi-jump-part is-repo">
        <Glyph name="folder" size={12} />
        {repo?.name ?? 'repo'}
      </span>
      <PathParts tab={tab} />
      <SymbolButton tab={tab} group={group} />
    </nav>
  );
}

/** The folders and the name of a file, for a jump bar or a capsule. A click on a folder can search in it. */
export function PathParts({
  tab,
  onFolder,
}: {
  tab: CodeTab;
  /** A click on a folder: for example Go to File in that folder. */
  onFolder?: (folder: string) => void;
}) {
  const parts = tab.path.split('/');
  return (
    <>
      {parts.map((p, i) => {
        const folder = parts.slice(0, i + 1).join('/');
        const last = i === parts.length - 1;
        return (
          <Fragment key={folder}>
            <span className="rumi-jump-sep" aria-hidden />
            {!last && onFolder ? (
              <button
                type="button"
                className="rumi-jump-part is-folder"
                onClick={() => onFolder(folder)}
                title={`Find a file in ${folder}`}
              >
                {p}
              </button>
            ) : (
              <span className={`rumi-jump-part ${last ? 'is-file' : ''}`}>
                {last ? <Paper name={p} size={12} /> : null}
                {p}
              </span>
            )}
          </Fragment>
        );
      })}
    </>
  );
}

/** The symbols of a file: read again a moment after its text or the line of the caret changes. */
export function useSymbols(tab: CodeTab, group: 0 | 1): { items: OutlineItem[]; line: number } {
  const line = useCaret((s) => s.pos[group].line);
  const [items, setItems] = useState<OutlineItem[]>([]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a change of the text or of the line reads the symbols again
  useEffect(() => {
    const t = window.setTimeout(() => {
      const st = stateOf(tab.id);
      setItems(st && st.doc.length < 400_000 ? outlineOf(st.doc.toString(), tab.path) : []);
    }, 250);
    return () => window.clearTimeout(t);
  }, [tab.id, tab.path, tab.dirty, tab.loading, line]);
  return { items, line };
}

/** The symbol at the caret. A click lists all the symbols of the file; a choice goes to its line. */
export function SymbolButton({ tab, group }: { tab: CodeTab; group: 0 | 1 }) {
  const { items, line } = useSymbols(tab, group);
  const [menu, setMenu] = useState(false);
  const box = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    if (!menu) return;
    const down = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setMenu(false);
    };
    document.addEventListener('pointerdown', down, true);
    return () => document.removeEventListener('pointerdown', down, true);
  }, [menu]);

  if (items.length === 0) return null;
  const chain = chainAt(items, line);
  const jump = (it: OutlineItem) => {
    setMenu(false);
    void openFile(tab.repoId, tab.path, it.line);
  };
  return (
    <span ref={box} className="rumi-jump-symbol-box">
      <span className="rumi-jump-sep" aria-hidden />
      <button
        type="button"
        className="rumi-jump-part is-symbol"
        aria-haspopup="menu"
        aria-expanded={menu}
        onClick={() => setMenu((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && menu) {
            e.stopPropagation();
            setMenu(false);
          }
        }}
        data-testid="moss-jump-symbol"
      >
        {chain.length > 0 ? (
          chain.map((c, i) => (
            <Fragment key={`${c.line}:${c.name}`}>
              {i > 0 ? <span className="rumi-jump-sep" aria-hidden /> : null}
              <span className={`rumi-jump-kind is-${c.kind}`} aria-hidden>
                {KIND_MARK[c.kind]}
              </span>
              {c.name}
            </Fragment>
          ))
        ) : (
          <span className="rumi-jump-muted">
            {items.length} {items.length === 1 ? 'symbol' : 'symbols'}
          </span>
        )}
      </button>
      {menu ? (
        <div className="rumi-jump-menu" role="menu" aria-label="Symbols">
          {items.map((it) => (
            <button
              key={`${it.line}:${it.name}`}
              type="button"
              role="menuitem"
              className={chain.includes(it) ? 'is-here' : ''}
              style={{ paddingLeft: 10 + it.depth * 14 }}
              onClick={() => jump(it)}
            >
              <span className={`rumi-jump-kind is-${it.kind}`} aria-hidden>
                {KIND_MARK[it.kind]}
              </span>
              <span className="min-w-0 flex-1 truncate">{it.name}</span>
              <span className="rumi-jump-line">{it.line}</span>
            </button>
          ))}
        </div>
      ) : null}
    </span>
  );
}

/** The bar of the tabs of a group: a row of tabs, or the tabs of pages in a stack (Strata). */
function TabRow({
  tabs,
  activeId,
  group,
  ide,
  stack,
}: {
  tabs: CodeTab[];
  activeId: string | null;
  group: 0 | 1;
  ide: string;
  stack: boolean;
}) {
  const recent = useCode((s) => s.recent);
  // In a stack, a tab steps back by its age: the tab in front, then the newest, and so on.
  const age = (id: string) => {
    if (id === activeId) return 0;
    const i = recent.filter((r) => r !== activeId && tabs.some((t) => t.id === r)).indexOf(id);
    return i < 0 ? 3 : Math.min(3, i + 1);
  };
  return (
    <div className={stack ? 'rumi-stack-tabs' : 'rumi-code-tabbar'}>
      <div className="rumi-file-tabs" role="tablist" aria-label="Open files">
        {tabs.map((t) => (
          <div
            key={t.id}
            className={`rumi-file-tab ${t.id === activeId ? 'is-active' : ''}`}
            data-age={stack ? age(t.id) : undefined}
          >
            <button
              type="button"
              role="tab"
              aria-selected={t.id === activeId}
              onClick={() => showTab(t.id)}
              onAuxClick={(e) => {
                if (e.button === 1) closeTab(t.id);
              }}
              className="flex min-w-0 items-center gap-1.5"
              title={t.path}
              data-testid="code-tab"
            >
              <Paper name={t.path} />
              <span className="truncate">{t.path.split('/').pop()}</span>
              {t.isNew ? <span className="rumi-tab-new">new</span> : null}
              {t.dirty ? (
                <span className="rumi-dirty-dot" role="img" aria-label="Not saved" />
              ) : null}
            </button>
            {groupsOf(ide) === 2 && t.id === activeId ? (
              <button
                type="button"
                className="rumi-file-tab-close"
                aria-label={
                  group === 0 ? `Move ${t.path} to the right` : `Move ${t.path} to the left`
                }
                title={group === 0 ? 'Show on the right side' : 'Show on the left side'}
                onClick={() => moveTab(t.id, group === 0 ? 1 : 0)}
              >
                <Glyph name="split" size={10} />
              </button>
            ) : null}
            <button
              type="button"
              className="rumi-file-tab-close"
              aria-label={`Close ${t.path}`}
              onClick={() => closeTab(t.id)}
            >
              <Glyph name="close" size={10} />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * One editor group: its tabs, its bars and its editor.
 *
 * - tabs "bar": a row of tabs; "stack": the tabs of pages in a stack
 *   (Strata); "none": no tabs (the look shows the open files itself).
 * - jump: the jump bar over the editor.
 * - chip: with no tabs in a split, a small chip names the file of the group.
 * - menu: the menu of the editor (Save, Format, Blame, History, Split) in the corner of the group.
 */
export function EditorGroup({
  group,
  repoId,
  empty,
  tabs: tabStyle = 'bar',
  jump = false,
  chip = false,
  menu = true,
  className = '',
}: {
  group: 0 | 1;
  repoId: string;
  empty: React.ReactNode;
  tabs?: 'bar' | 'stack' | 'none';
  jump?: boolean;
  chip?: boolean;
  menu?: boolean;
  className?: string;
}) {
  const all = useCode((s) => s.tabs);
  const ide = useCode((s) => s.ide);
  const tabs = useMemo(
    () =>
      all.filter((t) => t.repoId === repoId && t.ides.includes(ide) && groupIn(t, ide) === group),
    [all, repoId, group, ide],
  );
  const activeId = useCode((s) => s.groupActive[group]);
  const focus = useCode((s) => s.focus);
  const split = useCode((s) => s.split);
  const tab = tabs.find((t) => t.id === activeId) ?? null;
  const scrub = useScrub((s) => s.tabId);
  return (
    <section
      className={`rumi-code-group ${split && focus === group ? 'is-focused' : ''} ${className}`}
      aria-label={group === 0 ? 'Editor' : 'Editor on the right'}
      onMouseDownCapture={() => focusGroup(group)}
      // A click gives the group the focus, so the keys of the app work in an empty group too.
      tabIndex={-1}
      data-group={group}
    >
      {tabStyle === 'none' ? null : (
        <TabRow
          tabs={tabs}
          activeId={activeId}
          group={group}
          ide={ide}
          stack={tabStyle === 'stack'}
        />
      )}
      {chip && split && tab ? (
        <span className="rumi-group-chip" aria-hidden>
          <Paper name={tab.path} size={11} />
          {tab.path.split('/').pop()}
        </span>
      ) : null}
      {jump && tab && !tab.loading && !tab.binary && !tab.error ? (
        <JumpBar tab={tab} group={group} />
      ) : null}
      {menu && tab && !tab.loading && !tab.binary && !tab.error ? (
        <EditorMenu tab={tab} def={ideDef(ide)} floating />
      ) : null}
      {tab ? <ConflictBar tab={tab} /> : null}
      {tab ? (
        tab.loading ? (
          <p className="rumi-group-note">
            <Wait activity="opening">Opening {tab.path}…</Wait>
          </p>
        ) : tab.error ? (
          <p className="rumi-group-note is-error">{tab.error}</p>
        ) : tab.binary ? (
          <div className="rumi-group-note">
            <p>This file is not text.</p>
            <button
              type="button"
              className="rumi-mini-button mt-2"
              onClick={() => openApp('explorer', { repoId: tab.repoId, path: tab.path })}
            >
              Show it in Files
            </button>
          </div>
        ) : isRequestPath(tab.path) ? (
          // Pulse: the request page, with the file as its editor (its history is in the page).
          <RequestPage tab={tab}>
            <Editor tab={tab} group={group} />
          </RequestPage>
        ) : (
          <div className="relative flex min-h-0 flex-1 flex-col">
            <Editor tab={tab} group={group} />
            {scrub === tab.id ? <TimeScrubber tab={tab} /> : null}
          </div>
        )
      ) : (
        empty
      )}
      {split && group === 1 ? (
        <Edge
          ide={ide}
          pane="split"
          at="start"
          grow={1}
          name="The editor groups"
          className="is-straddle"
          measure={(edge) => edge.parentElement?.previousElementSibling as HTMLElement | null}
        />
      ) : null}
    </section>
  );
}
