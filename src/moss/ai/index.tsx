/**
 * The assistant panels in Moss: a pane of every look (it docks like the others), the presence
 * in the editor, the commands of the palette (⌃⌘A opens the panel), and the
 * actions on a selection (Ask about the selection, Explain, Fix, Write a test).
 */
import { type ReactNode, useEffect, useMemo } from 'react';
import { viewOf } from '../docs.ts';
import { ExtraPanes } from '../layout/Dock.tsx';
import type { Command } from '../Palette.tsx';
import { getTab, useCode } from '../store.ts';
import { AiPanel } from './AiPanel.tsx';
import { PresenceLayer } from './Presence.tsx';
import {
  type AiView,
  ask,
  closeAi,
  newSession,
  openAi,
  setSelection,
  toggleAi,
  useAi,
} from './store.ts';

export { askAbout, openAi } from './store.ts';
export { AssistantSettings } from './Usage.tsx';

/** The selection of the editor in front, or null. */
function editorSelection() {
  const id = useCode.getState().active;
  const tab = id ? getTab(id) : undefined;
  const view = id ? viewOf(id) : null;
  if (!tab || !view) return null;
  const doc = view.state.doc;
  const main = view.state.selection.main;
  // No selection: the line of the caret.
  const from = main.empty ? doc.lineAt(main.head).from : main.from;
  const to = main.empty ? doc.lineAt(main.head).to : main.to;
  if (from === to) return null;
  return {
    repoId: tab.repoId,
    selection: {
      path: tab.path,
      from: doc.lineAt(from).number,
      to: doc.lineAt(to).number,
      text: doc.sliceString(from, to).slice(0, 20_000),
    },
  };
}

export type SelectionAct = 'ask' | 'explain' | 'fix' | 'test';

const ACT_WORDS: Record<Exclude<SelectionAct, 'ask'>, string> = {
  explain: 'Explain the selected code.',
  fix: 'Find what is wrong in the selected code and propose a fix.',
  test: 'Write a test for the selected code. Propose it as a change.',
};

/** Ask about the selection: the panel opens with the selection as a chip; the others ask at once. */
export function actOnSelection(act: SelectionAct): boolean {
  const s = editorSelection();
  if (!s) return false;
  setSelection(s.selection);
  openAi('chat');
  if (act !== 'ask') void ask(s.repoId, ACT_WORDS[act]);
  else
    window.setTimeout(
      () => document.querySelector<HTMLTextAreaElement>('[data-testid="ai-input"]')?.focus(),
      60,
    );
  return true;
}

/** The items that the selection and quick-fix menus add. */
export const SELECTION_ITEMS: ReadonlyArray<{ act: SelectionAct; title: string }> = [
  { act: 'ask', title: 'Ask about the selection' },
  { act: 'explain', title: 'Explain' },
  { act: 'fix', title: 'Fix' },
  { act: 'test', title: 'Write a test' },
];

export function aiCommands(repoId: string | null): Command[] {
  const view = (v: AiView) => () => openAi(v);
  return [
    { id: 'moss-ai-open', title: 'Assistant: Open or Close', keys: '⌃⌘A', run: toggleAi },
    {
      id: 'moss-ai-new',
      title: 'Assistant: New Session',
      run: () => {
        openAi('chat');
        if (repoId) void newSession(repoId);
      },
    },
    { id: 'moss-ai-sessions', title: 'Assistant: Sessions', run: view('sessions') },
    { id: 'moss-ai-changes', title: 'Assistant: Changes to Write', run: view('changes') },
    { id: 'moss-ai-modes', title: 'Assistant: The Four Modes', run: view('modes') },
    { id: 'moss-ai-relay', title: 'Assistant: Relay (Plan, Write, Review)', run: view('relay') },
    { id: 'moss-ai-duet', title: 'Assistant: Duet (Ask Two)', run: view('duet') },
    { id: 'moss-ai-proof', title: 'Assistant: Proof Run', run: view('proof') },
    { id: 'moss-ai-security', title: 'Assistant: Security Check', run: view('security') },
    { id: 'moss-ai-outbox', title: 'Assistant: What Leaves Your Mac', run: view('outbox') },
    { id: 'moss-ai-brief', title: 'Assistant: One Brief for All', run: view('brief') },
    { id: 'moss-ai-accounts', title: 'Assistant: Accounts', run: view('accounts') },
    ...SELECTION_ITEMS.map((x) => ({
      id: `moss-ai-sel-${x.act}`,
      title: `Assistant: ${x.title}`,
      run: () => void actOnSelection(x.act),
    })),
  ];
}

/**
 * The assistant as a pane of every look: it docks at the right at first, and you can move it
 * like any pane (layout/Dock.tsx). ⌃⌘A opens or closes it.
 */
export function AiPanes({ repoId, children }: { repoId: string; children: ReactNode }) {
  const open = useAi((s) => s.open);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.metaKey && !e.shiftKey && !e.altKey && e.code === 'KeyA') {
        e.preventDefault();
        toggleAi();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const panes = useMemo(
    () => ({
      ai: {
        node: <AiPanel repoId={repoId} />,
        open,
        name: 'Assistant',
        close: closeAi,
        reopen: () => openAi(),
      },
    }),
    [repoId, open],
  );
  return <ExtraPanes.Provider value={panes}>{children}</ExtraPanes.Provider>;
}

export { PresenceLayer };
