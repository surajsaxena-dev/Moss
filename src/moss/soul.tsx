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
import { kernel, openApp } from '@rumi/app-sdk';
import type { ITheme } from '@xterm/xterm';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type RepoAccess, revokeAccess } from '../kernel/access.ts';
import { putTerm, setActiveTerm, type TermRow, useTerms } from '../terminal/store.ts';
import { XtermView } from '../terminal/XtermView.tsx';
import { ConsentBar } from '../ui/ConsentBar.tsx';
import { Glyph, type GlyphName } from '../ui/icons.tsx';
import { toast } from '../ui/toast.ts';
import { Blueprint } from './Blueprint.tsx';
import { DebugPanel } from './DebugPanel.tsx';
import { DebugSide } from './DebugSide.tsx';
import { format, openFile, save } from './docs.ts';
import { LspChip, languageOfPath, useCaret } from './Editor.tsx';
import { FlamePanel } from './Flame.tsx';
import { useMenuFocus } from './focus.ts';
import { guardBeforeCommit } from './Guard.tsx';
import { BranchChip } from './git/BranchChip.tsx';
import { useRepoGit } from './git/store.ts';
import { type IdeDef, type IdeId, ideDef } from './ides.ts';
import { languageLabel } from './langtable.ts';
import { foldedByWindow, opened } from './layout/fit.ts';
import { looksOf } from './looks.ts';
import { useLsp } from './lsp.ts';
import { lookOf, setLook, themeOf, togglePref, useMoss, usePrefs } from './moss.ts';
import { ProblemsPanel, SearchPanel } from './Panels.tsx';
import { Paper } from './Paper.tsx';
// Pulse: the place of a request page in the status line.
import { RequestStatus } from './pulse/Status.tsx';
import { toggleScrub, useScrub } from './Scrubber.tsx';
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

/** The terminals of the repo, as in the Terminal app, in the colors of the IDE. */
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

  if (access && !access.shell) return <ConsentBar repoId={repoId} scope="shell" variant="chip" />;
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
              <span
                className={`rumi-term-dot is-${t.state === 'exited' ? 'off' : t.command ? 'busy' : 'idle'}`}
              />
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
            <Glyph name="check" size={13} /> {busy ? 'Committing…' : 'Commit'}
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
        <Glyph name="branch" size={12} /> Open the Git app (history, branches, stashes)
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

/** The side views of an IDE. */
export function sideViewsOf(ide: IdeId): readonly SideViewDef[] {
  const flavor = ideDef(ide).flavor;
  return SIDE_VIEWS.filter((v) => !v.flavor || v.flavor === flavor);
}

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

/** The errors and the warnings of all files that a language server checked. */
export function useProblemTotals(): { errors: number; warnings: number } {
  const diagnostics = useLsp((s) => s.diagnostics);
  let errors = 0;
  let warnings = 0;
  for (const list of Object.values(diagnostics)) {
    for (const d of list) {
      if ((d.severity ?? 1) === 1) errors++;
      else if (d.severity === 2) warnings++;
    }
  }
  return { errors, warnings };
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

/** The buttons of the views and of the apps, for a rail, an activity bar or the lips of Strata. */
export function useSoulActivity(repoId: string, ide: IdeId) {
  const side = useCode((s) => s.side);
  const sidebar = useCode((s) => s.sidebar);
  const problems = useProblemCount();
  const { status } = useGitStatus(repoId);
  const changes = status?.entries.length ?? 0;
  return {
    views: sideViewsOf(ide).map((v) => ({
      ...v,
      on: sidebar && side === v.id,
      badge: v.id === 'problems' ? problems : v.id === 'scm' ? changes : 0,
      warn: v.id === 'problems',
      label: `${v.title}${v.keys ? ` (${v.keys})` : ''}${v.id === 'problems' && problems ? ` (${problems})` : ''}`,
    })),
    run: () => openApp('run', { repoId }),
    docs: () => openApp('docs', { repoId }),
  };
}

/** The Manage menu: the commands, the color theme, the look and its settings, format on save and blame. */
export function ManageMenu({
  ide,
  placement = 'up',
  size = 18,
}: {
  ide: IdeId;
  placement?: 'up' | 'down' | 'right';
  size?: number;
}) {
  const [open, setOpen] = useState(false);
  const formatOnSave = useCode((s) => s.formatOnSave);
  const blame = useCode((s) => s.blame);
  const prefs = usePrefs(ide);
  const look = useMoss((s) => lookOf(ide, s));
  const box = useRef<HTMLDivElement | null>(null);
  const list = useRef<HTMLDivElement | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const shut = useCallback(() => setOpen(false), []);
  useMenuFocus(open, list, trigger, shut);
  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', down, true);
    return () => document.removeEventListener('pointerdown', down, true);
  }, [open]);
  const pick = (fn: () => void) => () => {
    setOpen(false);
    fn();
  };
  const check = (on: boolean) => (on ? <Glyph name="check" size={12} /> : null);
  return (
    <div ref={box} className="relative">
      <button
        ref={trigger}
        type="button"
        className="rumi-moss-icon"
        aria-label="Manage"
        aria-haspopup="menu"
        aria-expanded={open}
        title="Manage"
        onClick={() => setOpen((o) => !o)}
        data-testid="moss-manage"
      >
        <Glyph name="settings" size={size} />
      </button>
      {open ? (
        <div
          ref={list}
          className={`rumi-moss-menu-list is-${placement}`}
          role="menu"
          aria-label="Manage"
        >
          <button
            type="button"
            role="menuitem"
            onClick={pick(() => useCode.setState({ palette: 'commands' }))}
          >
            <span className="flex-1">Commands…</span>
            <kbd className="rumi-moss-kbd">⇧⌘P</kbd>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={pick(() => useCode.setState({ palette: 'themes' }))}
            data-testid="moss-manage-theme"
          >
            <span className="flex-1">Color Theme…</span>
            <kbd className="rumi-moss-kbd">⌘K ⌘T</kbd>
          </button>
          <hr className="rumi-moss-menu-sep" />
          <p className="rumi-moss-menu-head">Look</p>
          {looksOf('code').map((l) => (
            <button
              key={l.id}
              type="button"
              role="menuitemradio"
              aria-checked={look === l.id}
              onClick={pick(() => setLook(ide, l.id))}
              data-testid={`moss-look-${l.id}`}
            >
              <span className="flex-1">{l.name}</span>
              {check(look === l.id)}
            </button>
          ))}
          <hr className="rumi-moss-menu-sep" />
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={prefs.paletteAtCaret}
            onClick={pick(() => togglePref(ide, 'paletteAtCaret'))}
          >
            <span className="flex-1">Palette at the Caret</span>
            {check(prefs.paletteAtCaret)}
          </button>
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={prefs.caretTag}
            onClick={pick(() => togglePref(ide, 'caretTag'))}
          >
            <span className="flex-1">Line and Column at the Caret</span>
            {check(prefs.caretTag)}
          </button>
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={prefs.orbit}
            onClick={pick(() => togglePref(ide, 'orbit'))}
          >
            <span className="flex-1">Orbit Map</span>
            {check(prefs.orbit)}
          </button>
          {look === 'tide' ? (
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={prefs.keepControls}
              onClick={pick(() => togglePref(ide, 'keepControls'))}
            >
              <span className="flex-1">Keep the Controls in View</span>
              {check(prefs.keepControls)}
            </button>
          ) : null}
          <hr className="rumi-moss-menu-sep" />
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={formatOnSave}
            onClick={pick(() => useCode.setState({ formatOnSave: !formatOnSave }))}
          >
            <span className="flex-1">Format on Save</span>
            {check(formatOnSave)}
          </button>
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={blame}
            onClick={pick(() => useCode.setState({ blame: !blame }))}
          >
            <span className="flex-1">Git: Blame</span>
            {check(blame)}
          </button>
          {/* Pulse on the rail: its home is Settings now ("Moving between rooms"). */}
        </div>
      ) : null}
    </div>
  );
}

/** The branch of a repo, read again after each change of git (the store of the Git sheet). */
export function useBranch(repoId: string): string | null {
  return useRepoGit(repoId).status?.branch ?? null;
}

/**
 * The items of the status. "main" gives the branch, the problems, the state
 * of the save and the language server; "more" gives the others; "all" gives
 * all of them.
 */
export function StatusItems({
  repoId,
  tab,
  writable,
  part = 'all',
  omit = [],
}: {
  repoId: string;
  tab: CodeTab | null;
  writable: boolean;
  part?: 'all' | 'main' | 'more';
  /** Items that the look shows in another place: the end of line, the language, the lock. */
  omit?: ReadonlyArray<'eol' | 'language' | 'lock'>;
}) {
  const formatOnSave = useCode((s) => s.formatOnSave);
  const blame = useCode((s) => s.blame);
  const scrub = useScrub((s) => s.tabId);
  const focus = useCode((s) => s.focus);
  const c = useCaret((s) => s.pos[focus]);
  const { errors, warnings } = useProblemTotals();
  const main = part !== 'more';
  const more = part !== 'main';
  return (
    <>
      {/* The branch opens the Git sheet. */}
      {main ? <BranchChip repoId={repoId} /> : null}
      {main ? (
        <button
          type="button"
          className={`rumi-status-item ${errors ? 'is-err' : warnings ? 'is-warn' : ''}`}
          onClick={() => useCode.setState({ panel: true, panelTab: 'problems' })}
          title="Show the problems"
          aria-label={`${errors} errors and ${warnings} warnings`}
        >
          <Glyph name="problems" size={12} /> {errors} · {warnings}
        </button>
      ) : null}
      {main && tab ? (
        <span className="rumi-status-item" data-drop="2.5">
          {tab.saving ? 'Saving…' : tab.dirty ? 'Not saved' : 'Saved'}
        </span>
      ) : null}
      {main && tab?.truncated ? (
        <span className="rumi-status-item">Read only: larger than 8 MB</span>
      ) : null}
      {main && tab ? <LspChip repoId={repoId} tab={tab} /> : null}
      {/* Pulse: a request page tells its place. */}
      {main && tab ? <RequestStatus repoId={repoId} path={tab.path} /> : null}
      {more && tab ? (
        <>
          <span className="rumi-status-item" data-testid="code-cursor" data-drop="3">
            Ln {c.line}, Col {c.col}
          </span>
          {/* In a narrow status bar (useDropToFit), the facts drop out before the controls, and Save never. */}
          <span className="rumi-status-item" data-drop="9">
            Spaces 2
          </span>
          <span className="rumi-status-item" data-drop="8">
            UTF-8
          </span>
          {omit.includes('eol') ? null : (
            <span className="rumi-status-item" data-drop="7">
              LF
            </span>
          )}
          {omit.includes('language') ? null : (
            <span className="rumi-status-item" data-drop="5">
              {languageName(tab.path)}
            </span>
          )}
          <button
            type="button"
            className="rumi-status-item"
            aria-pressed={formatOnSave}
            data-drop="6"
            onClick={() => useCode.setState({ formatOnSave: !formatOnSave })}
            title="Format the file with its language server before each save"
          >
            Format on save
          </button>
          <button
            type="button"
            className="rumi-status-item"
            onClick={() => void format(tab.id)}
            data-drop="4"
            disabled={!writable}
            title="Format the file now (Shift-Option-F)"
            aria-label="Format the file now"
          >
            <Glyph name="format" size={12} />
          </button>
          <button
            type="button"
            className="rumi-status-item"
            aria-pressed={blame}
            onClick={() => useCode.setState({ blame: !blame })}
            title="Show the last commit of each line"
            data-testid="code-blame"
            data-drop="2"
          >
            <Glyph name="commit" size={12} /> Blame
          </button>
          <button
            type="button"
            className="rumi-status-item"
            aria-pressed={scrub === tab.id}
            onClick={() => toggleScrub(tab.id)}
            title="Drag through the history of this file"
            data-testid="moss-history"
            data-drop="1"
          >
            <Glyph name="history" size={12} /> History
          </button>
          <button
            type="button"
            className="rumi-status-item"
            onClick={() => void save(tab.id)}
            disabled={!writable || tab.saving}
            title="Save (Command-S)"
            data-testid="code-save"
          >
            <Glyph name="save" size={12} /> Save
          </button>
          {writable && !omit.includes('lock') ? (
            <button
              type="button"
              className="rumi-status-item"
              onClick={() => void revokeAccess(repoId, 'write')}
              title="Take back the consent for changes. The files become read-only."
              aria-label="Take back the consent for changes"
              data-drop="10"
            >
              <Glyph name="lock" size={12} />
            </button>
          ) : null}
        </>
      ) : null}
    </>
  );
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
