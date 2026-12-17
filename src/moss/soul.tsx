/**
 * The parts of the "workbench" engine (Soul, the VS Code way of work). Each
 * look of Moss places them in its own way (Tide.tsx, Strata.tsx,
 * Constellation.tsx); the parts and their keys stay the same.
 *
 * - The side views: Files (⇧⌘E), Search (⇧⌘F), Source Control (⌃⇧G) and
 *   Problems; Run and Docs open their apps.
 * - The panel: Terminal (⌃`), Problems and Output (⌘J shows or hides it).
 * - The status: branch, problems, save, line and column, language server,
 *   format on save, format, blame, save, and the lock of changes.
 */

import { kernel, openApp } from '@engine';
import type { ITheme } from '@xterm/xterm';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { RepoAccess } from '../kernel/access.ts';
import { putTerm, setActiveTerm, type TermRow, useTerms } from '../terminal/store.ts';
import { XtermView } from '../terminal/XtermView.tsx';
import { Orb } from '../ui/fx/index.ts';
import { Glyph, type GlyphName } from '../ui/icons.tsx';
import { toast } from '../ui/toast.ts';
import { Blueprint } from './Blueprint.tsx';
import { NeedsConsent } from './bar/Needs.tsx';
import { DebugPanel } from './DebugPanel.tsx';
import { DebugSide } from './DebugSide.tsx';
import { openFile } from './docs.ts';
import { languageOfPath } from './Editor.tsx';
import { FlamePanel } from './Flame.tsx';
import { guardBeforeCommit } from './Guard.tsx';
import { useRepoGit } from './git/store.ts';
import { type IdeDef, ideDef } from './ides.ts';
import { languageLabel } from './langtable.ts';
import { foldedByWindow, opened } from './layout/fit.ts';
import { useLsp } from './lsp.ts';
import { themeOf, useMoss } from './moss.ts';
import { ProblemsPanel, SearchPanel } from './Panels.tsx';
import { Paper } from './Paper.tsx';
import { type CodeTab, moveTab, type PanelTab, type SoulSide, unsplit, useCode } from './store.ts';
import { TestLanes } from './TestLanes.tsx';
import { CodeTree, type LinkMark } from './Tree.tsx';
import { terminalColors } from './themes.ts';

function hasWebgl(): boolean {
  try {
    const gl = document.createElement('canvas').getContext('webgl2');
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
    return gl !== null;
  } catch {
    return false;
  }
}

// The status line says TypeScript for the language of TypeScript and JavaScript files; the rest use the table.
const LANGUAGE_NAMES: Record<string, string> = { typescript: 'TypeScript' };

/** The name of the language of a file, for the status: "TypeScript", "Python", or the extension. */
export function languageName(path: string): string {
  const id = languageOfPath(path);
  if (id) return LANGUAGE_NAMES[id] ?? languageLabel(id);
  const ext = path.includes('.') ? path.split('.').pop() : '';
  return ext ? ext.toUpperCase() : 'Plain text';
}

/** The terminal colors of an IDE. */
export function useIdeTerminal(ide: string): ITheme {
  const theme = useMoss((s) => themeOf(ide, s));
  return terminalColors(theme);
}

/** The terminals of the repo, in the colors of the IDE. */
export function PanelTerminal({
  repoId,
  access,
  colors,
}: {
  repoId: string;
  access: RepoAccess | undefined;
  colors: ITheme;
}) {
  const all = useTerms((s) => s.terms);
  const activeId = useTerms((s) => s.active[repoId]);
  const [opening, setOpening] = useState(false);
  const webgl = useMemo(hasWebgl, []);
  const terms = useMemo(
    () =>
      Object.values(all)
        .filter((t) => t.repoId === repoId && t.kind !== 'task')
        .sort((a, b) => a.startedAt.localeCompare(b.startedAt)),
    [all, repoId],
  );
  const active = terms.find((t) => t.id === activeId) ?? terms.at(-1) ?? null;

  const open = async () => {
    setOpening(true);
    try {
      const r = await kernel.call<{ terminal: TermRow }>('term.open', {
        repoId,
        cols: 100,
        rows: 12,
        shell: 'default',
        truecolor: webgl,
      });
      putTerm(r.terminal);
      setActiveTerm(repoId, r.terminal.id);
    } catch (e) {
      toast((e as Error).message, { tone: 'error' });
    } finally {
      setOpening(false);
    }
  };

  if (access && !access.shell)
    return <NeedsConsent repoId={repoId} scope="shell" why="A terminal starts a shell as you." />;
  return (
    <div className="flex min-h-0 flex-1">
      <div className="rumi-moss-term min-w-0 flex-1">
        {active ? (
          <XtermView key={active.id} repoId={repoId} id={active.id} colors={colors} />
        ) : (
          <div className="flex h-full items-center justify-center">
            <button
              type="button"
              className="rumi-moss-button"
              onClick={() => void open()}
              disabled={opening}
            >
              <Glyph name="terminal" size={13} /> New terminal
            </button>
          </div>
        )}
      </div>
      <ul className="rumi-moss-terms" aria-label="Terminals">
        {terms.map((t) => (
          <li key={t.id}>
            <button
              type="button"
              className={t.id === active?.id ? 'is-active' : ''}
              onClick={() => setActiveTerm(repoId, t.id)}
              title={t.command?.line ?? t.shell}
            >
              {t.state !== 'exited' && t.command ? (
                <Orb activity="running" size={20} />
              ) : (
                <span className={`rumi-term-dot is-${t.state === 'exited' ? 'off' : 'idle'}`} />
              )}
              {t.shell}
            </button>
          </li>
        ))}
        <li>
          <button
            type="button"
            onClick={() => void open()}
            disabled={opening}
            aria-label="New terminal"
          >
            <Glyph name="plus" size={11} />
          </button>
        </li>
      </ul>
    </div>
  );
}

export const PANEL_TABS: Array<[PanelTab, string, GlyphName]> = [
  ['terminal', 'Terminal', 'terminal'],
  ['problems', 'Problems', 'problems'],
  ['output', 'Output', 'format'],
  ['tests', 'Tests', 'flask'],
  ['debug', 'Debug', 'bug'],
  ['profile', 'Profile', 'flame'],
];

/** The tabs of the panel as a segmented control. */
export function PanelTabs({ onClose }: { onClose?: () => void }) {
  const tab = useCode((s) => s.panelTab);
  const problems = useProblemCount();
  return (
    <div className="rumi-moss-panel-tabs">
      <div className="rumi-seg" role="tablist" aria-label="Panel views">
        {PANEL_TABS.map(([id, title, glyph]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            onClick={() => useCode.setState({ panelTab: id })}
            data-testid={`code-panel-${id}`}
          >
            <Glyph name={glyph} size={13} />
            {title}
            {id === 'problems' && problems > 0 ? (
              <span className="rumi-count">{problems}</span>
            ) : null}
          </button>
        ))}
      </div>
      {onClose ? (
        <button
          type="button"
          className="rumi-moss-icon ml-auto"
          aria-label="Close the panel"
          onClick={onClose}
        >
          <Glyph name="chevron-down" size={14} />
        </button>
      ) : null}
    </div>
  );
}

/** The view of the panel in front: the terminals, the problems or the output. */
export function PanelBody({
  repoId,
  access,
  colors,
}: {
  repoId: string;
  access: RepoAccess | undefined;
  colors: ITheme;
}) {
  const tab = useCode((s) => s.panelTab);
  const output = useCode((s) => s.output);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {tab === 'terminal' ? (
        <PanelTerminal repoId={repoId} access={access} colors={colors} />
      ) : null}
      {tab === 'problems' ? <ProblemsPanel /> : null}
      {tab === 'output' ? (
        <pre className="rumi-moss-output" data-testid="code-output">
          {output.length
            ? output.join('\n')
            : 'Saves, formats and the language servers write here.'}
        </pre>
      ) : null}
      {tab === 'tests' ? <TestLanes repoId={repoId} /> : null}
      {tab === 'debug' ? <DebugPanel repoId={repoId} /> : null}
      {tab === 'profile' ? <FlamePanel repoId={repoId} /> : null}
    </div>
  );
}

interface GitEntry {
  path: string;
  orig: string | null;
  index: string;
  work: string;
  kind: 'changed' | 'renamed' | 'conflict' | 'untracked';
}

export interface GitStatus {
  branch: string | null;
  entries: GitEntry[];
}

/** The letter of a change, as in the Source Control view of VS Code. */
function letterOf(e: GitEntry, staged: boolean): string {
  if (e.kind === 'conflict') return '!';
  if (e.kind === 'untracked') return 'U';
  const c = staged ? e.index : e.work;
  return c === '.' ? 'M' : c;
}

/** The git status of a repo, read again after each change of git. */
export function useGitStatus(repoId: string): { status: GitStatus | null; error: string | null } {
  const [status, setStatus] = useState<GitStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    let timer = 0;
    const load = () =>
      kernel.call<GitStatus>('git.status', { repoId }, 60_000).then(
        (r) => {
          if (!live) return;
          setStatus(r);
          setError(null);
        },
        (e: Error) => live && setError(e.message),
      );
    void load();
    const off = kernel.onEvent((e) => {
      const d = e.data as { repoId?: string };
      if ((e.event === 'git.changed' || e.event === 'fs.changed') && d.repoId === repoId) {
        // Many changes at once read the status once.
        window.clearTimeout(timer);
        timer = window.setTimeout(() => void load(), 250);
      }
    });
    return () => {
      live = false;
      window.clearTimeout(timer);
      off();
    };
  }, [repoId]);
  return { status, error };
}

/** Source Control: the changes of the repo, stage, discard and commit, as in VS Code. */
export function ScmView({ repoId, writable }: { repoId: string; writable: boolean }) {
  const { status, error } = useGitStatus(repoId);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const entries = status?.entries ?? [];
  const staged = entries.filter((e) => e.kind !== 'untracked' && e.index !== '.');
  const work = entries.filter((e) => e.kind === 'untracked' || e.work !== '.');

  const act = useCallback(
    async (call: string, paths: string[], done?: string) => {
      try {
        await kernel.call(call, { repoId, paths }, 130_000);
        if (done) toast(done);
      } catch (e) {
        toast((e as Error).message, { tone: 'error' });
      }
    },
    [repoId],
  );

  const commit = async () => {
    if (!message.trim()) {
      toast('Write a commit message first.');
      return;
    }
    setBusy(true);
    try {
      // Nothing staged: stage all the changes first, as VS Code does.
      if (staged.length === 0 && work.length > 0)
        await kernel.call('git.stage', { repoId, paths: work.map((e) => e.path) }, 130_000);
      // The commit guard checks the staged change: a secret stops the commit.
      if (!(await guardBeforeCommit(repoId))) return;
      const r = await kernel.call<{ hash: string; files: number }>(
        'git.commit',
        { repoId, message },
        11 * 60_000,
      );
      setMessage('');
      toast(`Committed ${r.files} ${r.files === 1 ? 'file' : 'files'} (${r.hash.slice(0, 7)}).`);
    } catch (e) {
      toast((e as Error).message, { tone: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const row = (e: GitEntry, isStaged: boolean) => {
    const name = e.path.split('/').pop() ?? e.path;
    const dir = e.path.includes('/') ? e.path.slice(0, e.path.lastIndexOf('/')) : '';
    const letter = letterOf(e, isStaged);
    return (
      <li key={`${isStaged ? 's' : 'w'}:${e.path}`} className="rumi-scm-row">
        <button
          type="button"
          className="rumi-scm-main"
          onClick={() => void openFile(repoId, e.path)}
          title={e.path}
          data-testid={`moss-scm-${isStaged ? 'staged' : 'work'}-${e.path}`}
        >
          <Paper name={name} />
          <span className="truncate">{name}</span>
          {dir ? <span className="rumi-scm-dir truncate">{dir}</span> : null}
        </button>
        {writable ? (
          <span className="rumi-scm-tools">
            {isStaged ? (
              <button
                type="button"
                aria-label={`Unstage ${e.path}`}
                title="Unstage Changes"
                onClick={() => void act('git.unstage', [e.path])}
              >
                −
              </button>
            ) : (
              <>
                {e.kind !== 'conflict' ? (
                  <button
                    type="button"
                    aria-label={`Discard ${e.path}`}
                    title="Discard Changes (a copy goes to the trash of the repo)"
                    onClick={() =>
                      void act(
                        'git.discard',
                        [e.path],
                        `Discarded ${e.path}. A copy is in the trash.`,
                      )
                    }
                  >
                    <Glyph name="undo" size={11} />
                  </button>
                ) : null}
                <button
                  type="button"
                  aria-label={`Stage ${e.path}`}
                  title="Stage Changes"
                  onClick={() => void act('git.stage', [e.path])}
                >
                  +
                </button>
              </>
            )}
          </span>
        ) : null}
        <span className={`rumi-scm-letter is-${letter === '!' ? 'conflict' : letter}`}>
          {letter}
        </span>
      </li>
    );
  };

  if (error) return <p className="rumi-moss-note">{error}</p>;
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="moss-scm">
      <div className="rumi-scm-box">
        <textarea
          className="rumi-moss-input"
          rows={2}
          placeholder={`Message (⌘↩ to commit on "${status?.branch ?? 'HEAD'}")`}
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              void commit();
            }
          }}
          aria-label="Commit message"
          disabled={!writable}
          data-testid="moss-scm-message"
        />
        <div className="rumi-scm-actions">
          {status?.branch ? (
            <span className="rumi-scm-branch">
              <Glyph name="branch" size={12} /> {status.branch}
            </span>
          ) : null}
          <button
            type="button"
            className="rumi-moss-button is-primary ml-auto"
            onClick={() => void commit()}
            disabled={!writable || busy || entries.length === 0}
            data-testid="moss-scm-commit"
          >
            {busy ? <Orb activity="writing" size={20} /> : <Glyph name="check" size={13} />}{' '}
            {busy ? 'Committing…' : 'Commit'}
            <kbd className="rumi-moss-kbd is-on-fill">⌘↩</kbd>
          </button>
        </div>
        {!writable ? (
          <p className="rumi-moss-note">Allow changes for this repo to stage and commit.</p>
        ) : staged.length === 0 && work.length > 0 ? (
          <p className="rumi-moss-note">Nothing is staged: Commit stages all the changes first.</p>
        ) : null}
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {staged.length > 0 ? (
          <section aria-label="Staged Changes">
            <p className="rumi-scm-head">
              Staged · <span className="rumi-scm-count">{staged.length}</span>
            </p>
            <ul>{staged.map((e) => row(e, true))}</ul>
          </section>
        ) : null}
        <section aria-label="Changes">
          <p className="rumi-scm-head">
            Changes · <span className="rumi-scm-count">{work.length}</span>
          </p>
          {status && work.length === 0 ? <p className="rumi-moss-note">No changes.</p> : null}
          <ul>{work.map((e) => row(e, false))}</ul>
        </section>
      </div>
      <button
        type="button"
        className="rumi-moss-link m-3 self-start"
        onClick={() => openApp('git', { repoId })}
      >
        <Glyph name="branch" size={12} /> Open Git (history, branches, stashes)
      </button>
    </div>
  );
}

export interface SideViewDef {
  id: SoulSide;
  glyph: GlyphName;
  title: string;
  keys?: string;
  /** Only the IDEs with this flavor show the view (Blueprint is a tool of Gusto). */
  flavor?: 'java';
}

export const SIDE_VIEWS: readonly SideViewDef[] = [
  { id: 'files', glyph: 'files', title: 'Files', keys: '⇧⌘E' },
  { id: 'search', glyph: 'seek', title: 'Search', keys: '⇧⌘F' },
  { id: 'scm', glyph: 'branch', title: 'Source Control', keys: '⌃⇧G' },
  { id: 'problems', glyph: 'problems', title: 'Problems' },
  { id: 'debug', glyph: 'bug', title: 'Run and Debug', keys: '⇧⌘D' },
  { id: 'blueprint', glyph: 'blueprint', title: 'Blueprint', keys: '⌘7' },
];

/** A click on a view of the activity: open it, or close the side view when it shows already. */
export function toggleSide(id: SoulSide): void {
  // A side view that the window folds (it is open) shows, in the place of the tools.
  if (foldedByWindow('side')) {
    opened('side');
    useCode.setState({ side: id });
    return;
  }
  const open = !(useCode.getState().sidebar && useCode.getState().side === id);
  if (open) opened('side');
  useCode.setState(open ? { sidebar: true, side: id } : { sidebar: false });
}

/** Split the editor, or join the groups when it is split. */
export function toggleSplit(): void {
  const s = useCode.getState();
  if (s.split) unsplit();
  else if (s.active) moveTab(s.active, 1);
  else useCode.setState({ split: true });
}

/** The number of errors and warnings in the open files of the IDE in front. */
export function useProblemCount(): number {
  const tabs = useCode((s) => s.tabs);
  const ide = useCode((s) => s.ide);
  const diagnostics = useLsp((s) => s.diagnostics);
  return tabs
    .filter((t) => t.ides.includes(ide))
    .reduce(
      (n, t) => n + (diagnostics[t.id]?.filter((d) => (d.severity ?? 1) <= 2).length ?? 0),
      0,
    );
}

/** The head of a side view: its title and the repo. */
export function SideHead({
  repoId,
  islands,
  title,
  children,
}: {
  repoId: string;
  islands: Array<{ repoId: string; name: string }>;
  title: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="rumi-side-head">
      <p className="rumi-side-title">{title}</p>
      <select
        className="rumi-moss-select ml-auto"
        value={repoId}
        onChange={(e) => useCode.setState({ repoId: e.target.value, selected: null })}
        aria-label="Repo"
      >
        {islands.map((i) => (
          <option key={i.repoId} value={i.repoId}>
            {i.name}
          </option>
        ))}
      </select>
      {children}
    </div>
  );
}

/** The side view in front: files, search, source control or problems. */
export function SideBody({
  repoId,
  writable,
  marks,
}: {
  repoId: string;
  writable: boolean;
  marks?: ReadonlyMap<string, LinkMark> | null;
}) {
  const side = useCode((s) => s.side);
  const ide = useCode((s) => s.ide);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {side === 'files' ? <CodeTree repoId={repoId} writable={writable} marks={marks} /> : null}
      {side === 'search' ? <SearchPanel repoId={repoId} /> : null}
      {side === 'scm' ? <ScmView repoId={repoId} writable={writable} /> : null}
      {side === 'problems' ? <ProblemsPanel /> : null}
      {side === 'debug' ? <DebugSide repoId={repoId} def={ideDef(ide)} /> : null}
      {side === 'blueprint' ? <Blueprint repoId={repoId} /> : null}
    </div>
  );
}

/** The branch of a repo, read again after each change of git (the store of the Git sheet). */
export function useBranch(repoId: string): string | null {
  return useRepoGit(repoId).status?.branch ?? null;
}

/** What an empty editor shows: the name of the IDE and its main keys. */
export function KeysWatermark({ def, note }: { def: IdeDef; note?: string }) {
  return (
    <div className="rumi-watermark">
      <span className="rumi-watermark-mark" aria-hidden />
      <p className="rumi-watermark-name">{def.name}</p>
      {note ? <p className="rumi-watermark-note">{note}</p> : null}
      <dl className="rumi-keys">
        {def.keys.map(([keys, what]) => (
          <div key={keys}>
            <dt>{what}</dt>
            <dd>
              <kbd className="rumi-moss-kbd">{keys}</kbd>
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/** The front tab of the IDE in front, in a repo. */
export function useFrontTab(repoId: string): CodeTab | null {
  return useCode(
    (s) => s.tabs.find((t) => t.id === s.groupActive[s.focus] && t.repoId === repoId) ?? null,
  );
}
