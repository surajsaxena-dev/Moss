/**
 * The parts of the "science" engine (Atman, the Spyder way of work). Each
 * look of Moss places them in its own way; the parts and the keys stay.
 *
 * - The menus: File, Edit, Search, Run, Consoles, View, Tools and Help.
 * - The run keys: F5 runs the file, Command-Enter the cell ("# %%" starts a
 *   cell), Shift-Enter the cell and then the next one, F9 the selection or
 *   the line, Command-I the help of the name at the caret.
 * - The panes: Help, Variables, Plots, Files, Outline and Find; then the
 *   console of a Jupyter kernel, its history and a terminal.
 * - A kernel runs your code in the folder of the repo, so it needs the
 *   consent "shell". The first run starts a kernel of the languages of the
 *   IDE (Python for Atman), the kernel of a virtual environment first.
 */
import { redo, selectAll, undo } from '@codemirror/commands';
import { openSearchPanel } from '@codemirror/search';
import { kernel, openApp } from '@rumi/app-sdk';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { create } from 'zustand';
import type { RepoAccess } from '../kernel/access.ts';
import { CodeBox, type CodeBoxHandle } from '../ui/CodeBox.tsx';
import { ConsentBar } from '../ui/ConsentBar.tsx';
import { Glyph } from '../ui/icons.tsx';
import { toast } from '../ui/toast.ts';
import { plain } from './ansi.ts';
import { cellAt } from './cells.ts';
import { DebugPanel } from './DebugPanel.tsx';
import { DebugSide } from './DebugSide.tsx';
import {
  closeTab,
  format,
  openFile,
  type RunKind,
  reload,
  save,
  setRunHandler,
  stateOf,
  viewOf,
} from './docs.ts';
import { LspChip, useCaret } from './Editor.tsx';
import { useDialogFocus } from './focus.ts';
import { BranchChip } from './git/BranchChip.tsx';
import { familyOf, type IdeDef, ideDef } from './ides.ts';
import {
  execute,
  interrupt,
  type KernelSpec,
  loadSpecs,
  loadVariables,
  removePlot,
  restart,
  type Session,
  sendInput,
  startSession,
  stopSession,
  useJupyter,
  watchVariables,
} from './jupyter.ts';
import { languageOf } from './languages.ts';
import { looksOf } from './looks.ts';
import { lookOf, savedTheme, setLook, setTheme, themeChoiceOf, themeOf, useMoss } from './moss.ts';
import { OutputView } from './Outputs.tsx';
import { outlineOf } from './outline.ts';
import { SearchPanel } from './Panels.tsx';
import { noteRun } from './runs.ts';
import { PanelTerminal, useIdeTerminal } from './soul.tsx';
import { type CodeTab, ideTabs, useCode } from './store.ts';
import { TestLanes } from './TestLanes.tsx';
import { CodeTree } from './Tree.tsx';
import { IDE_THEMES, themesFor, threadTheme } from './themes.ts';

/** The spec to start first: a kernel of the repo in a language of the IDE, then any kernel of those languages, then any kernel. */
export function preferred(specs: KernelSpec[], languages: readonly string[]): KernelSpec | null {
  const langs = languages.map((l) => l.toLowerCase());
  const fits = (s: KernelSpec) => langs.length === 0 || langs.includes(s.language.toLowerCase());
  return (
    specs.find((s) => s.source === 'repo' && fits(s)) ??
    specs.find((s) => fits(s)) ??
    specs[0] ??
    null
  );
}

/** The start that runs now, for each repo: run keys during a start use the same kernel. */
const starting = new Map<string, Promise<Session | null>>();

export function ensureSession(
  repoId: string,
  access: RepoAccess | undefined,
  languages: readonly string[],
): Promise<Session | null> {
  const going = starting.get(repoId);
  if (going) return going;
  const p = startOrFind(repoId, access, languages).finally(() => starting.delete(repoId));
  starting.set(repoId, p);
  return p;
}

async function startOrFind(
  repoId: string,
  access: RepoAccess | undefined,
  languages: readonly string[],
): Promise<Session | null> {
  const st = useJupyter.getState();
  const id = st.active[repoId];
  const s = id ? st.sessions[id] : undefined;
  if (s && s.state !== 'dead') return s;
  if (!access?.shell) {
    toast('A kernel runs your code: allow terminals for this repo first.', { tone: 'error' });
    return null;
  }
  if (!st.specs[repoId]) await loadSpecs(repoId);
  const spec = preferred(useJupyter.getState().specs[repoId] ?? [], languages);
  if (!spec) {
    toast('This computer has no Python kernel. Install ipykernel for your Python first.', {
      tone: 'error',
    });
    return null;
  }
  try {
    return await startSession(repoId, spec.id);
  } catch (e) {
    toast((e as Error).message, { tone: 'error' });
    return null;
  }
}

export type TopPane = 'help' | 'variables' | 'plots' | 'files' | 'outline' | 'find' | 'debugger';
export type BottomPane = 'console' | 'history' | 'terminal' | 'tests' | 'debug';

export const TOP_PANES: ReadonlyArray<{
  id: TopPane;
  title: string;
  glyph: 'help' | 'variable' | 'chart' | 'files' | 'outline' | 'seek' | 'bug';
}> = [
  { id: 'help', title: 'Help', glyph: 'help' },
  { id: 'variables', title: 'Variables', glyph: 'variable' },
  { id: 'plots', title: 'Plots', glyph: 'chart' },
  { id: 'files', title: 'Files', glyph: 'files' },
  { id: 'outline', title: 'Outline', glyph: 'outline' },
  { id: 'find', title: 'Find', glyph: 'seek' },
  { id: 'debugger', title: 'Debugger', glyph: 'bug' },
];

export const BOTTOM_PANES: ReadonlyArray<{
  id: BottomPane;
  title: string;
  glyph: 'stack' | 'history' | 'terminal' | 'flask' | 'bug';
}> = [
  { id: 'console', title: 'Console', glyph: 'stack' },
  { id: 'history', title: 'History', glyph: 'history' },
  { id: 'terminal', title: 'Terminal', glyph: 'terminal' },
  { id: 'tests', title: 'Tests', glyph: 'flask' },
  { id: 'debug', title: 'Debug', glyph: 'bug' },
];

/** The panes in front, the help text and the dialog of Atman. They stay when the look changes. */
export const useAtmanUi = create<{
  top: TopPane;
  bottom: BottomPane;
  help: { name: string; body: string } | null;
  dialog: 'prefs' | 'keys' | null;
}>(() => ({ top: 'variables', bottom: 'console', help: null, dialog: null }));

/** The tabs of a pane. Each tab has the test id "atman-tab-<id>". */
export function PaneTabs<T extends string>({
  tabs,
  value,
  onChange,
  label,
  counts = {},
  variant = 'seg',
}: {
  tabs: ReadonlyArray<{ id: T; title: string }>;
  value: T;
  onChange(v: T): void;
  label: string;
  counts?: Partial<Record<T, number>>;
  /** "seg": a segmented control; "text": quiet words (Tide). */
  variant?: 'seg' | 'text';
}) {
  return (
    <div
      className={variant === 'seg' ? 'rumi-seg' : 'rumi-text-tabs'}
      role="tablist"
      aria-label={label}
    >
      {tabs.map((t) => (
        <button
          key={t.id}
          type="button"
          role="tab"
          aria-selected={value === t.id}
          onClick={() => onChange(t.id)}
          data-testid={`atman-tab-${t.id}`}
        >
          {t.title}
          {counts[t.id] ? <span className="rumi-count">{counts[t.id]}</span> : null}
        </button>
      ))}
    </div>
  );
}

export interface VarDetail {
  name: string;
  kind?: string;
  text?: string;
  columns?: string[];
  index?: string[];
  rows?: unknown[][];
  type?: string;
  size?: string;
}

/** Read the full value of a variable from the kernel. */
export async function readVariable(session: Session, name: string): Promise<VarDetail | null> {
  try {
    const r = await kernel.call<{ variable: VarDetail }>(
      'jupyter.variable',
      { repoId: session.repoId, id: session.id, name },
      40_000,
    );
    return r.variable;
  } catch (e) {
    toast((e as Error).message, { tone: 'error' });
    return null;
  }
}

/** The numbers of a table with one column of numbers, for a chart. */
export function numbersOf(d: VarDetail): number[] | null {
  if (d.kind !== 'table' || !d.rows || d.rows.length < 2) return null;
  const cols = d.columns?.length ?? 0;
  if (cols !== 1) return null;
  const out: number[] = [];
  for (const row of d.rows) {
    const v = row[0];
    if (typeof v !== 'number' || !Number.isFinite(v)) return null;
    out.push(v);
  }
  return out;
}

/** The value of a variable, as a table or as text. */
export function DetailBody({ detail }: { detail: VarDetail }) {
  if (detail.kind === 'table') {
    return (
      <div className="min-h-0 flex-1 overflow-auto">
        <table className="rumi-table rumi-grid">
          <thead>
            <tr>
              <th className="rumi-grid-no" />
              {(detail.columns ?? []).map((c, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: two columns can have the same name
                <th key={i}>{c}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {(detail.rows ?? []).map((row, r) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: the rows keep their order
              <tr key={r}>
                <td className="rumi-grid-no">{detail.index?.[r] ?? r}</td>
                {row.map((cell, c) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: the cells keep their order
                  <td key={c} className={typeof cell === 'number' ? 'is-number' : ''}>
                    {cell === null ? 'None' : String(cell)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  return <pre className="rumi-ansi min-h-0 flex-1 overflow-auto p-3">{detail.text ?? ''}</pre>;
}

export function Plots({ session }: { session: Session | null }) {
  const plots = useJupyter((s) => (session ? s.plots[session.id] : undefined));
  const [selected, setSelected] = useState<string | null>(null);
  const list = plots ?? [];
  const current = list.find((p) => p.id === selected) ?? list.at(-1) ?? null;
  if (!session || list.length === 0) {
    return <p className="rumi-moss-note">Plots show here, for example from matplotlib.</p>;
  }
  return (
    <div className="flex min-h-0 flex-1" data-testid="atman-plots">
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-2">
          {current ? (
            <img
              className="max-h-full max-w-full"
              src={plotSrc(current)}
              alt="A plot of the kernel"
            />
          ) : null}
        </div>
        {current ? (
          <div className="flex gap-1 px-2 pb-2">
            <a
              className="rumi-mini-button"
              href={plotSrc(current)}
              download={`plot-${current.id}.${current.mime.split('/')[1]?.replace('svg+xml', 'svg')}`}
            >
              <Glyph name="download" size={11} /> Save
            </a>
            <button
              type="button"
              className="rumi-mini-button"
              onClick={() => removePlot(session.id, current.id)}
            >
              <Glyph name="trash" size={11} /> Remove
            </button>
            <button
              type="button"
              className="rumi-mini-button"
              onClick={() => removePlot(session.id, null)}
            >
              Remove all
            </button>
          </div>
        ) : null}
      </div>
      <ul className="rumi-atman-thumbs" aria-label="Plots">
        {list.map((p) => (
          <li key={p.id}>
            <button
              type="button"
              className={p.id === current?.id ? 'is-active' : ''}
              onClick={() => setSelected(p.id)}
            >
              <img src={plotSrc(p)} alt="A plot" />
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The URL of a plot image. */
export function plotSrc(p: { mime: string; data: string }): string {
  return p.mime === 'image/svg+xml'
    ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(p.data)}`
    : `data:${p.mime};base64,${p.data}`;
}

export function ConsoleInput({ session, theme }: { session: Session; theme: string }) {
  const box = useRef<CodeBoxHandle | null>(null);
  const history = useRef<string[]>([]);
  const at = useRef(0);
  const python = useMemo(() => languageOf('console.py'), []);

  const run = useCallback(
    (code: string) => {
      if (!code.trim()) return;
      history.current = [...history.current.filter((h) => h !== code), code].slice(-200);
      at.current = history.current.length;
      box.current?.setValue('');
      void execute(session, code).then((msgId) => {
        if (msgId) noteRun(msgId, { kind: 'console', title: '', path: null });
      });
    },
    [session],
  );

  const keys = useMemo(
    () => [
      {
        key: 'Shift-Enter',
        run: () => {
          run(box.current?.value() ?? '');
          return true;
        },
      },
      {
        key: 'Enter',
        run: (view: import('@codemirror/view').EditorView) => {
          const code = view.state.doc.toString();
          const head = view.state.selection.main.head;
          // Inside the text, Enter makes a new line.
          if (head < code.length && code.includes('\n')) return false;
          void kernel
            .call<{ status: string; indent: string }>(
              'jupyter.is-complete',
              { repoId: session.repoId, id: session.id, code },
              4000,
            )
            .then(
              (r) => {
                if (r.status === 'incomplete') {
                  const pos = view.state.selection.main.head;
                  view.dispatch({
                    changes: { from: pos, insert: `\n${r.indent}` },
                    selection: { anchor: pos + 1 + r.indent.length },
                  });
                } else run(code);
              },
              () => run(code),
            );
          return true;
        },
      },
      {
        key: 'ArrowUp',
        run: (view: import('@codemirror/view').EditorView) => {
          const line = view.state.doc.lineAt(view.state.selection.main.head);
          if (line.number !== 1 || history.current.length === 0) return false;
          at.current = Math.max(0, at.current - 1);
          box.current?.setValue(history.current[at.current] ?? '');
          return true;
        },
      },
      {
        key: 'ArrowDown',
        run: (view: import('@codemirror/view').EditorView) => {
          const line = view.state.doc.lineAt(view.state.selection.main.head);
          if (line.number !== view.state.doc.lines) return false;
          at.current = Math.min(history.current.length, at.current + 1);
          box.current?.setValue(history.current[at.current] ?? '');
          return true;
        },
      },
    ],
    [run, session],
  );

  return (
    <div className="rumi-console-input">
      <span className="rumi-out-prompt is-in">In [ ]:</span>
      <CodeBox
        ref={box}
        minimal
        language={python}
        keys={keys}
        label="Console input"
        ideTheme={theme}
        placeholder="Python code. Enter runs it; Shift-Enter runs it at once."
        testId="console-input"
        className="flex-1"
      />
    </div>
  );
}

export function InputRequest({
  session,
  prompt,
  password,
}: {
  session: Session;
  prompt: string;
  password: boolean;
}) {
  const [value, setValue] = useState('');
  return (
    <form
      className="rumi-console-input"
      onSubmit={(e) => {
        e.preventDefault();
        void sendInput(session, value).catch((err: Error) => toast(err.message, { tone: 'error' }));
        setValue('');
      }}
    >
      <span className="rumi-out-prompt is-in">{prompt || 'Input:'}</span>
      <input
        // biome-ignore lint/a11y/noAutofocus: the kernel waits for this answer
        autoFocus
        className="rumi-input flex-1 py-1 font-mono text-[12.5px]"
        type={password ? 'password' : 'text'}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        aria-label={prompt || 'Input for the kernel'}
        data-testid="console-stdin"
      />
    </form>
  );
}

/** The console with no session yet: a choice of the kernel and a start button. */
export function ConsoleStart({
  repoId,
  session,
  languages,
}: {
  repoId: string;
  session: Session | null;
  languages: readonly string[];
}) {
  const specs = useJupyter((s) => s.specs[repoId]);
  const [specId, setSpecId] = useState<string>('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!specs) void loadSpecs(repoId);
  }, [specs, repoId]);
  const chosen = specId || preferred(specs ?? [], languages)?.id || '';
  return (
    <div className="rumi-console-start">
      {session?.message ? <p className="rumi-moss-note is-error">{session.message}</p> : null}
      {specs && specs.length === 0 ? (
        <p className="rumi-moss-note">
          This computer has no Python kernel. Install ipykernel for your Python (pip install
          ipykernel), then look again. Rumi installs nothing itself.
        </p>
      ) : (
        <>
          <select
            className="rumi-moss-select"
            value={chosen}
            onChange={(e) => setSpecId(e.target.value)}
            aria-label="Kernel"
          >
            {(specs ?? []).map((s) => (
              <option key={s.id} value={s.id}>
                {s.displayName} · {s.source === 'repo' ? 'this repo' : s.program}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="rumi-moss-button is-primary"
            disabled={!chosen || busy}
            onClick={async () => {
              setBusy(true);
              try {
                await startSession(repoId, chosen);
              } catch (e) {
                toast((e as Error).message, { tone: 'error' });
              } finally {
                setBusy(false);
              }
            }}
            data-testid="console-start"
          >
            <Glyph name="play" size={13} /> {busy ? 'Starting…' : 'Start the console'}
          </button>
        </>
      )}
      <button type="button" className="rumi-mini-button" onClick={() => void loadSpecs(repoId)}>
        <Glyph name="refresh" size={11} /> Look for kernels again
      </button>
    </div>
  );
}

/** The log of the console: each run with its code and its output, then the input. */
export function ConsoleLog({
  session,
  theme,
  marked,
}: {
  session: Session;
  theme: string;
  /** The run that the river picked: the log marks it and scrolls to it. */
  marked?: string | null;
}) {
  const cells = useJupyter((s) => s.cells[session.id]);
  const input = useJupyter((s) => s.input[session.id]);
  const log = useRef<HTMLDivElement | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll each time the log grows
  useEffect(() => {
    const el = log.current;
    if (!el) return;
    if (marked) {
      el.querySelector(`[data-msg="${CSS.escape(marked)}"]`)?.scrollIntoView({ block: 'nearest' });
    } else el.scrollTop = el.scrollHeight;
  }, [cells, input, marked]);

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="atman-console">
      <div ref={log} className="rumi-console-log">
        {session.banner ? (
          <pre className="rumi-ansi rumi-console-banner">{plain(session.banner)}</pre>
        ) : null}
        {(cells ?? []).map((c) => (
          <div
            key={c.msgId}
            className={`rumi-console-cell ${marked === c.msgId ? 'is-marked' : ''}`}
            data-testid="console-cell"
            data-msg={c.msgId}
          >
            {c.code ? (
              <div className="flex gap-2">
                <span className="rumi-out-prompt is-in">In [{c.count ?? ' '}]:</span>
                <pre className="rumi-ansi flex-1">{c.code}</pre>
              </div>
            ) : null}
            {c.outputs.map((o, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: the outputs of a cell keep their order
              <OutputView key={i} out={o} />
            ))}
          </div>
        ))}
      </div>
      {input ? (
        <InputRequest session={session} prompt={input.prompt} password={input.password} />
      ) : (
        <ConsoleInput session={session} theme={theme} />
      )}
    </div>
  );
}

export function Help() {
  const text = useAtmanUi((s) => s.help);
  if (!text) {
    return (
      <p className="rumi-moss-note">
        Put the cursor on a name in the editor, then press Command-I: the kernel shows its help
        here.
      </p>
    );
  }
  return (
    <div className="min-h-0 flex-1 overflow-auto p-3" data-testid="atman-help">
      <p className="font-mono text-[12.5px] font-semibold">{text.name}</p>
      <pre className="rumi-ansi mt-2">{text.body}</pre>
    </div>
  );
}

/** The cells, classes and functions of the file in front. A click goes to the line. */
export function Outline({ tab }: { tab: CodeTab | null }) {
  const [tick, setTick] = useState(0);
  // The text changes while you type: read the outline again from time to time.
  useEffect(() => {
    const t = window.setInterval(() => setTick((n) => n + 1), 1500);
    return () => window.clearInterval(t);
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: tick reads the text again
  const items = useMemo(() => {
    const s = tab ? stateOf(tab.id) : undefined;
    return tab && s ? outlineOf(s.doc.toString(), tab.path) : [];
  }, [tab, tick]);
  if (!tab) {
    return (
      <p className="rumi-moss-note">Open a file: its cells, classes and functions show here.</p>
    );
  }
  if (items.length === 0) {
    return (
      <p className="rumi-moss-note">No cell, class or function in {tab.path.split('/').pop()}.</p>
    );
  }
  return (
    <ul className="rumi-outline" data-testid="atman-outline">
      {items.map((it) => (
        <li key={`${it.line}:${it.name}`}>
          <button
            type="button"
            className={`is-${it.kind}`}
            style={{ paddingLeft: 10 + it.depth * 14 }}
            onClick={() => void openFile(tab.repoId, tab.path, it.line, 1)}
          >
            <span className="rumi-outline-kind" aria-hidden>
              {it.kind === 'cell' ? '%%' : it.kind === 'class' ? 'C' : 'ƒ'}
            </span>
            <span className="truncate">{it.name}</span>
            <span className="rumi-outline-line">{it.line}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

/** The code that ran in the console, newest last. Each entry can run again. */
export function History({ session }: { session: Session | null }) {
  const cells = useJupyter((s) => (session ? s.cells[session.id] : undefined));
  const list = (cells ?? []).filter((c) => c.code.trim() !== '');
  if (!session || list.length === 0) {
    return <p className="rumi-moss-note">The code that runs in the console shows here.</p>;
  }
  return (
    <ol className="rumi-history" data-testid="atman-history">
      {list.map((c) => (
        <li key={c.msgId}>
          <span className="rumi-out-prompt is-in">In [{c.count ?? ' '}]:</span>
          <pre className="rumi-ansi flex-1">{c.code}</pre>
          <button
            type="button"
            className="rumi-moss-icon"
            aria-label="Run this code again"
            title="Run again"
            onClick={() => void execute(session, c.code)}
          >
            <Glyph name="run-file" size={13} />
          </button>
        </li>
      ))}
    </ol>
  );
}

export type MenuItem =
  | {
      label: string;
      keys?: string;
      run(): void;
      disabled?: boolean;
      checked?: boolean;
      testId?: string;
    }
  | 'sep';

export interface Menu {
  label: string;
  items: MenuItem[];
}

/** The menu bar: a click opens a menu; the arrow keys move; Escape closes. */
export function MenuBar({ menus, className = '' }: { menus: Menu[]; className?: string }) {
  const [open, setOpen] = useState<number | null>(null);
  const bar = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (open === null) return;
    const down = (e: PointerEvent) => {
      if (!bar.current?.contains(e.target as Node)) setOpen(null);
    };
    document.addEventListener('pointerdown', down, true);
    return () => document.removeEventListener('pointerdown', down, true);
  }, [open]);

  const items = () => [
    ...(bar.current?.querySelectorAll<HTMLElement>('.rumi-menubar-list [role^="menuitem"]') ?? []),
  ];

  const onKey = (e: React.KeyboardEvent) => {
    if (open === null) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      bar.current?.querySelectorAll<HTMLElement>('.rumi-menubar-top')[open]?.focus();
      setOpen(null);
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      const n = menus.length;
      setOpen((o) => ((o ?? 0) + (e.key === 'ArrowRight' ? 1 : -1) + n) % n);
      window.setTimeout(() => items()[0]?.focus());
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const list = items();
      const at = list.indexOf(document.activeElement as HTMLElement);
      const next = (at + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length;
      list[next]?.focus();
    }
  };

  return (
    <div
      ref={bar}
      className={`rumi-menubar ${className}`}
      role="menubar"
      aria-label="Menu bar"
      onKeyDown={onKey}
    >
      {menus.map((m, i) => (
        <div key={m.label} className="relative">
          <button
            type="button"
            role="menuitem"
            aria-haspopup="menu"
            aria-expanded={open === i}
            className={`rumi-menubar-top ${open === i ? 'is-open' : ''}`}
            onClick={() => {
              setOpen(open === i ? null : i);
              if (open !== i) window.setTimeout(() => items()[0]?.focus());
            }}
            onPointerEnter={() => {
              if (open !== null && open !== i) setOpen(i);
            }}
            data-testid={`atman-menu-${m.label.toLowerCase()}`}
          >
            {m.label}
          </button>
          {open === i ? (
            <div className="rumi-menubar-list" role="menu" aria-label={m.label}>
              {m.items.map((it, j) =>
                it === 'sep' ? (
                  // biome-ignore lint/suspicious/noArrayIndexKey: the items of a menu keep their order
                  <hr key={`sep-${j}`} className="rumi-moss-menu-sep" />
                ) : (
                  <button
                    key={it.label}
                    type="button"
                    {...(it.checked === undefined
                      ? { role: 'menuitem' }
                      : { role: 'menuitemcheckbox', 'aria-checked': it.checked })}
                    disabled={it.disabled}
                    onClick={() => {
                      setOpen(null);
                      it.run();
                    }}
                    data-testid={it.testId}
                  >
                    <span className="rumi-menubar-check" aria-hidden>
                      {it.checked ? '✓' : ''}
                    </span>
                    <span className="flex-1">{it.label}</span>
                    {it.keys ? <kbd className="rumi-moss-kbd">{it.keys}</kbd> : null}
                  </button>
                ),
              )}
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
}

/** Tools > Preferences: the theme, the look, the editor and the console. */
export function Preferences({ def, kernelName }: { def: IdeDef; kernelName: string }) {
  const [section, setSection] = useState<'appearance' | 'editor' | 'console'>('appearance');
  const box = useRef<HTMLDivElement | null>(null);
  useDialogFocus(box);
  const now = useMoss((s) => themeChoiceOf(def.id, s));
  const desktop = useMoss((s) => s.desktop);
  const look = useMoss((s) => lookOf(def.id, s));
  const [pick, setPick] = useState<string>(now);
  const formatOnSave = useCode((s) => s.formatOnSave);
  const blame = useCode((s) => s.blame);
  const onClose = () => useAtmanUi.setState({ dialog: null });
  const close = (keep: boolean) => {
    if (keep) setTheme(def.id, pick, true);
    else setTheme(def.id, savedTheme(def.id), false);
    onClose();
  };
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a click outside the dialog closes it
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes it too
    <div className="rumi-dialog-back" onClick={() => close(false)}>
      <div
        ref={box}
        tabIndex={-1}
        className="rumi-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Preferences"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Escape') close(false);
        }}
        data-testid="atman-preferences"
      >
        <p className="rumi-dialog-title">Preferences</p>
        <div className="rumi-dialog-body">
          <nav className="rumi-dialog-nav" aria-label="Sections">
            {(
              [
                ['appearance', 'Appearance'],
                ['editor', 'Editor'],
                ['console', 'Console'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={section === id}
                onClick={() => setSection(id)}
              >
                {label}
              </button>
            ))}
          </nav>
          <div className="rumi-dialog-page">
            {section === 'appearance' ? (
              <div className="flex flex-col gap-4">
                <fieldset className="flex flex-col gap-1.5">
                  <legend className="rumi-dialog-legend">Theme</legend>
                  {(['auto', ...themesFor(def.id)] as const).map((id) => {
                    const th = IDE_THEMES[id === 'auto' ? threadTheme(def.id, desktop) : id];
                    const sx = th.editor.syntax;
                    return (
                      <label key={id} className="rumi-theme-row">
                        <input
                          type="radio"
                          name={`${def.id}-theme`}
                          checked={pick === id}
                          onChange={() => {
                            setPick(id);
                            setTheme(def.id, id, false);
                          }}
                          data-testid={`atman-theme-${id}`}
                        />
                        <span className="flex-1">
                          {id === 'auto' ? 'Auto' : th.label}
                          <span className="rumi-theme-kind">
                            {id === 'auto' ? 'as the desktop' : th.dark ? 'Dark' : 'Light'}
                          </span>
                        </span>
                        <span
                          className="rumi-theme-swatch"
                          style={{ background: th.editor.bg }}
                          aria-hidden
                        >
                          {(
                            [
                              ['keyword', sx.keyword],
                              ['string', sx.string],
                              ['number', sx.number],
                              ['fn', sx.fn],
                              ['accent', th.chrome.accent],
                            ] as const
                          ).map(([part, c]) => (
                            // Two parts can have one color: the key is the part.
                            <i key={part} style={{ background: c }} />
                          ))}
                        </span>
                      </label>
                    );
                  })}
                </fieldset>
                <fieldset className="flex flex-col gap-1.5">
                  <legend className="rumi-dialog-legend">Look</legend>
                  {looksOf(familyOf(def.engine)).map((l) => (
                    <label key={l.id} className="rumi-theme-row">
                      <input
                        type="radio"
                        name={`${def.id}-look`}
                        checked={look === l.id}
                        onChange={() => setLook(def.id, l.id)}
                        data-testid={`atman-look-${l.id}`}
                      />
                      <span className="flex-1">
                        {l.name}
                        <span className="rumi-theme-kind">{l.idea}</span>
                      </span>
                    </label>
                  ))}
                </fieldset>
              </div>
            ) : null}
            {section === 'editor' ? (
              <div className="flex flex-col gap-2 text-[12.5px]">
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={formatOnSave}
                    onChange={() => useCode.setState({ formatOnSave: !formatOnSave })}
                  />
                  Format the file with its language server on save
                </label>
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={blame}
                    onChange={() => useCode.setState({ blame: !blame })}
                  />
                  Show the last commit of each line (blame)
                </label>
              </div>
            ) : null}
            {section === 'console' ? (
              <div className="flex flex-col gap-2 text-[12.5px]">
                <p>
                  The first run starts a kernel of{' '}
                  <b>{(def.kernelLanguages ?? ['any language']).join(', ')}</b>. The kernel of a
                  virtual environment of the repo comes first.
                </p>
                <p className="rumi-moss-note">Now: {kernelName}</p>
              </div>
            ) : null}
          </div>
        </div>
        <div className="rumi-dialog-foot">
          <button type="button" className="rumi-moss-button" onClick={() => close(false)}>
            Cancel
          </button>
          <button
            type="button"
            className="rumi-moss-button"
            onClick={() => setTheme(def.id, pick, false)}
          >
            Apply
          </button>
          <button
            type="button"
            className="rumi-moss-button is-primary"
            onClick={() => close(true)}
            data-testid="atman-preferences-ok"
          >
            OK
          </button>
        </div>
      </div>
    </div>
  );
}

/** Help > Keyboard shortcuts: the keys of the IDE. */
export function Shortcuts({ def }: { def: IdeDef }) {
  const box = useRef<HTMLDivElement | null>(null);
  useDialogFocus(box);
  const onClose = () => useAtmanUi.setState({ dialog: null });
  const rows: Array<readonly [string, string]> = [
    ...def.keys,
    ['⌘P', 'File switcher'],
    ['⌘S', 'Save'],
    ['⌘F', 'Find in the file'],
    ['⇧⌘F', 'Find in files'],
    ['⌘,', 'Preferences'],
  ];
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a click outside the dialog closes it
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes it too
    <div className="rumi-dialog-back" onClick={onClose}>
      <div
        ref={box}
        tabIndex={-1}
        className="rumi-dialog is-small"
        role="dialog"
        aria-modal="true"
        aria-label="Keyboard shortcuts"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onClose();
        }}
      >
        <p className="rumi-dialog-title">Keyboard shortcuts of {def.name}</p>
        <dl className="rumi-keys p-4">
          {rows.map(([keys, what]) => (
            <div key={`${keys}:${what}`}>
              <dt>{what}</dt>
              <dd>
                <kbd className="rumi-moss-kbd">{keys}</kbd>
              </dd>
            </div>
          ))}
        </dl>
        <div className="rumi-dialog-foot">
          <button
            ref={(el) => el?.focus()}
            type="button"
            className="rumi-moss-button is-primary"
            onClick={onClose}
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

/** The title of the cell at a place of a text: the words after "# %%", or null. */
function cellTitleAt(text: string, pos: number): string | null {
  const before = text.slice(0, pos).split('\n');
  for (let i = before.length - 1; i >= 0; i--) {
    const m = /^\s*#\s*(?:%%|In\[[^\]]*\]:?|<codecell>)\s*(.*)$/.exec(before[i] ?? '');
    if (m) return m[1]?.trim() || `Cell at line ${i + 1}`;
  }
  return null;
}

export interface AtmanModel {
  session: Session | null;
  tab: CodeTab | null;
  writable: boolean;
  theme: string;
  colors: ReturnType<typeof useIdeTerminal>;
  languages: readonly string[];
  plots: number;
  run(kind: RunKind): void;
  menus: Menu[];
  saveAll(): Promise<void>;
}

/** The model of Atman: the session of the repo, the run keys and the menus. Each look uses it. */
export function useAtman(def: IdeDef, repoId: string, access: RepoAccess | undefined): AtmanModel {
  const tabs = useCode((s) => s.tabs);
  const activeTab = useCode((s) => s.groupActive[0]);
  const activeId = useJupyter((s) => s.active[repoId]);
  const session = useJupyter((s) => (activeId ? s.sessions[activeId] : undefined)) ?? null;
  const theme = useMoss((s) => themeOf(def.id, s));
  const look = useMoss((s) => lookOf(def.id, s));
  const colors = useIdeTerminal(def.id);
  const languages = def.kernelLanguages ?? [];
  const top = useAtmanUi((s) => s.top);
  const bottom = useAtmanUi((s) => s.bottom);
  const plots = useJupyter((s) => (activeId ? (s.plots[activeId]?.length ?? 0) : 0));
  const lastPlots = useRef(plots);
  const tab = tabs.find((t) => t.id === activeTab && t.repoId === repoId) ?? null;
  const writable = access?.write === true;

  // A new plot shows the plots, as Spyder does.
  useEffect(() => {
    if (plots > lastPlots.current) useAtmanUi.setState({ top: 'plots' });
    lastPlots.current = plots;
  }, [plots]);

  const runCode = useCallback(
    async (kind: RunKind, id: string) => {
      const t = useCode.getState().tabs.find((x) => x.id === id);
      const state = stateOf(id);
      const view = viewOf(id);
      if (!t || !state) return;
      const text = state.doc.toString();
      const sel = state.selection.main;
      let code = '';
      if (kind === 'help') {
        const s = await ensureSession(repoId, access, languages);
        if (!s) return;
        try {
          const r = await kernel.call<{ found: boolean; text: string }>(
            'jupyter.inspect',
            { repoId, id: s.id, code: text, cursor: sel.head },
            10_000,
          );
          const word = /[\w.]+$/.exec(text.slice(0, sel.head))?.[0] ?? '';
          useAtmanUi.setState({
            help: {
              name: word || 'Help',
              body: r.found ? r.text : 'The kernel has no help for this name.',
            },
            top: 'help',
          });
        } catch (e) {
          toast((e as Error).message, { tone: 'error' });
        }
        return;
      }
      const session0 = useJupyter.getState().sessions[useJupyter.getState().active[repoId] ?? ''];
      let title = '';
      if (kind === 'file') {
        const ipython = session0?.implementation === 'ipython';
        code =
          ipython && /\.py$/.test(t.path) && !t.dirty && !t.isNew
            ? `%run ${JSON.stringify(t.path)}`
            : text;
        title = t.path.split('/').pop() ?? t.path;
      } else if (kind === 'cell' || kind === 'cell-next') {
        const c = cellAt(text, sel.head);
        code = c.code;
        title = cellTitleAt(text, sel.head) ?? '';
        if (kind === 'cell-next' && view) {
          const next = c.next < text.length ? cellAt(text, c.next).from : text.length;
          view.dispatch({ selection: { anchor: next }, scrollIntoView: true });
        }
      } else {
        if (sel.empty) {
          const line = state.doc.lineAt(sel.head);
          code = line.text;
          if (view && line.number < state.doc.lines) {
            view.dispatch({
              selection: { anchor: state.doc.line(line.number + 1).from },
              scrollIntoView: true,
            });
          }
        } else code = state.sliceDoc(sel.from, sel.to);
      }
      if (!code.trim()) return;
      const s = await ensureSession(repoId, access, languages);
      if (s) {
        useAtmanUi.setState({ bottom: 'console' });
        const msgId = await execute(s, code);
        if (msgId) {
          noteRun(msgId, {
            kind,
            title,
            path: kind === 'selection' ? null : t.path,
          });
        }
      }
    },
    [repoId, access, languages],
  );

  useEffect(() => {
    setRunHandler((id, kind) => {
      void runCode(kind, id);
      return true;
    });
    return () => setRunHandler(null);
  }, [runCode]);

  const run = useCallback(
    (kind: RunKind) => {
      if (!tab) {
        toast('Open a file first.');
        return;
      }
      void runCode(kind, tab.id);
    },
    [tab, runCode],
  );

  /** Run a command of CodeMirror on the editor in front. */
  const onEditor = (fn: (v: NonNullable<ReturnType<typeof viewOf>>) => unknown) => () => {
    const v = tab ? viewOf(tab.id) : null;
    if (!v) return;
    v.focus();
    fn(v);
  };

  const saveAll = async () => {
    for (const t of ideTabs(useCode.getState()).filter((x) => x.dirty)) await save(t.id);
  };
  const setTop = (top2: TopPane) => useAtmanUi.setState({ top: top2 });
  const setBottom = (b: BottomPane) => useAtmanUi.setState({ bottom: b });

  const menus: Menu[] = [
    {
      label: 'File',
      items: [
        {
          label: 'Open a file…',
          keys: '⌘P',
          run: () => useCode.setState({ palette: 'files' }),
          testId: 'atman-open',
        },
        {
          label: 'Save',
          keys: '⌘S',
          run: () => tab && void save(tab.id),
          disabled: !tab || !writable,
        },
        { label: 'Save all', run: () => void saveAll(), disabled: !writable },
        'sep',
        { label: 'Reload from disk', run: () => tab && void reload(tab.id), disabled: !tab },
        { label: 'Close', run: () => tab && closeTab(tab.id), disabled: !tab },
      ],
    },
    {
      label: 'Edit',
      items: [
        { label: 'Undo', keys: '⌘Z', run: onEditor((v) => undo(v)), disabled: !tab },
        { label: 'Redo', keys: '⇧⌘Z', run: onEditor((v) => redo(v)), disabled: !tab },
        'sep',
        { label: 'Select all', keys: '⌘A', run: onEditor((v) => selectAll(v)), disabled: !tab },
        {
          label: 'Format the file',
          keys: '⇧⌥F',
          run: () => tab && void format(tab.id),
          disabled: !tab || !writable,
        },
      ],
    },
    {
      label: 'Search',
      items: [
        {
          label: 'Find text',
          keys: '⌘F',
          run: onEditor((v) => openSearchPanel(v)),
          disabled: !tab,
        },
        { label: 'Find in files', keys: '⇧⌘F', run: () => setTop('find') },
      ],
    },
    {
      label: 'Run',
      items: [
        { label: 'Run file', keys: 'F5', run: () => run('file'), testId: 'atman-menu-run-file' },
        { label: 'Run cell', keys: '⌘↩', run: () => run('cell') },
        { label: 'Run cell and advance', keys: '⇧↩', run: () => run('cell-next') },
        { label: 'Run selection or current line', keys: 'F9', run: () => run('selection') },
        'sep',
        { label: 'Help for the name at the caret', keys: '⌘I', run: () => run('help') },
      ],
    },
    {
      label: 'Consoles',
      items: [
        {
          label: session && session.state !== 'dead' ? 'Restart the kernel' : 'Start a console',
          run: () =>
            session && session.state !== 'dead'
              ? void restart(session)
              : void ensureSession(repoId, access, languages).then(() => setBottom('console')),
        },
        {
          label: 'Interrupt the kernel',
          run: () => session && void interrupt(session),
          disabled: session?.state !== 'busy',
        },
        {
          label: 'Stop the kernel',
          run: () => session && void stopSession(session),
          disabled: !session || session.state === 'dead',
        },
      ],
    },
    {
      label: 'View',
      items: [
        ...TOP_PANES.map((p) => ({
          label: p.id === 'variables' ? 'Values' : p.title,
          run: () => setTop(p.id),
          checked: top === p.id,
        })),
        'sep' as const,
        ...BOTTOM_PANES.map((p) => ({
          label: p.id === 'console' ? 'Console' : p.title,
          run: () => setBottom(p.id),
          checked: bottom === p.id,
        })),
        'sep' as const,
        ...looksOf(familyOf(def.engine)).map((l) => ({
          label: `Look: ${l.name}`,
          run: () => setLook(def.id, l.id),
          checked: look === l.id,
          testId: `atman-look-menu-${l.id}`,
        })),
      ],
    },
    {
      label: 'Tools',
      items: [
        {
          label: 'Preferences',
          keys: '⌘,',
          run: () => useAtmanUi.setState({ dialog: 'prefs' }),
          testId: 'atman-menu-preferences',
        },
        {
          label: 'Gauge: the resources of the repo',
          run: () => useCode.setState({ gauge: 'load' }),
          testId: 'atman-menu-gauge',
        },
        { label: 'Open the repo in Git', run: () => openApp('git', { repoId }) },
        { label: 'Open the tasks in Run', run: () => openApp('run', { repoId }) },
      ],
    },
    {
      label: 'Help',
      items: [
        { label: 'Keyboard shortcuts', run: () => useAtmanUi.setState({ dialog: 'keys' }) },
        { label: 'The docs of this repo', run: () => openApp('docs', { repoId }) },
      ],
    },
  ];

  return { session, tab, writable, theme, colors, languages, plots, run, menus, saveAll };
}

/** The run tools: run the file, the cell, the cell and the next one, the line; interrupt; restart. */
export function RunTools({
  model,
  cellButton = true,
}: {
  model: AtmanModel;
  /** A look with the Run button on the cell itself shows no Run cell button here. */
  cellButton?: boolean;
}) {
  const { session, run } = model;
  const tool = (
    glyph: 'run-file' | 'run-cell' | 'run-next' | 'run-line' | 'stop' | 'refresh',
    label: string,
    onClick: () => void,
    opts: { testId?: string; disabled?: boolean; go?: boolean } = {},
  ) => (
    <button
      type="button"
      className={`rumi-moss-icon ${opts.go ? 'is-go' : ''}`}
      onClick={onClick}
      aria-label={label}
      title={label}
      disabled={opts.disabled}
      data-testid={opts.testId}
    >
      <Glyph name={glyph} size={16} />
    </button>
  );
  return (
    <div className="rumi-run-tools" role="toolbar" aria-label="Run">
      {tool('run-file', 'Run file (F5)', () => run('file'), { testId: 'atman-run-file', go: true })}
      {cellButton
        ? tool('run-cell', 'Run cell (Command-Enter)', () => run('cell'), {
            testId: 'atman-run-cell',
          })
        : null}
      {tool('run-next', 'Run cell and advance (Shift-Enter)', () => run('cell-next'))}
      {tool('run-line', 'Run selection or current line (F9)', () => run('selection'))}
      <span className="rumi-run-tools-sep" />
      {tool('stop', 'Interrupt the kernel', () => session && void interrupt(session), {
        testId: 'atman-interrupt',
        disabled: session?.state !== 'busy',
      })}
      {tool(
        'refresh',
        'Restart the kernel. Its variables go away.',
        () => session && void restart(session),
        {
          disabled: !session || session.state === 'dead',
        },
      )}
    </div>
  );
}

/** The kernel of the console: its name and its state. */
export function KernelChip({ session }: { session: Session | null }) {
  const state =
    !session || session.state === 'dead' ? 'off' : session.state === 'idle' ? 'idle' : 'busy';
  return (
    <span className={`rumi-kernel-chip is-${state}`} data-testid="atman-kernel">
      <span className="rumi-kernel-dot" aria-hidden />
      {session ? session.displayName : 'No kernel'}
      <small>
        {session ? (session.state === 'idle' ? 'idle' : session.state) : 'starts at the first run'}
      </small>
    </span>
  );
}

/** The status of Atman: the language server, the kernel, the file and the caret. */
export function AtmanStatus({
  repoId,
  model,
  part = 'all',
}: {
  repoId: string;
  model: AtmanModel;
  part?: 'all' | 'main' | 'more';
}) {
  const { tab, writable, session } = model;
  const c = useCaret((s) => s.pos[0]);
  const cell = useMemo(() => {
    const st = tab ? stateOf(tab.id) : undefined;
    if (!st) return null;
    const text = st.doc.toString();
    const marks = text.split('\n').filter((l) => /^\s*#\s*%%/.test(l)).length;
    if (marks === 0) return null;
    const before = text
      .slice(0, c.head)
      .split('\n')
      .filter((l) => /^\s*#\s*%%/.test(l)).length;
    return { n: Math.max(1, before), of: marks };
  }, [tab, c.head]);
  const main = part !== 'more';
  const more = part !== 'main';
  return (
    <>
      {main ? <BranchChip repoId={repoId} /> : null}
      {main ? <LspChip repoId={repoId} tab={tab} /> : null}
      {main && part === 'all' ? (
        <span className="rumi-status-item">
          <span
            className={`rumi-term-dot is-${!session || session.state === 'dead' ? 'off' : session.state === 'idle' ? 'idle' : 'busy'}`}
          />{' '}
          {session
            ? `${session.displayName} · ${session.state === 'idle' ? 'ready' : session.state}`
            : 'No kernel'}
        </span>
      ) : null}
      {main && tab ? (
        <span className="rumi-status-item">
          {tab.saving ? 'Saving…' : tab.dirty ? 'Not saved' : 'Saved'}
        </span>
      ) : null}
      {more && tab ? (
        <>
          <span className="rumi-status-item" data-testid="code-cursor">
            Line {c.line}, Col {c.col}
          </span>
          {cell ? (
            <span className="rumi-status-item">
              Cell {cell.n} of {cell.of}
            </span>
          ) : null}
          <span className="rumi-status-item">UTF-8</span>
          <span className="rumi-status-item">LF</span>
          <span className="rumi-status-item" title={writable ? 'Read and write' : 'Read only'}>
            {writable && !tab.truncated ? 'RW' : 'R'}
          </span>
        </>
      ) : null}
    </>
  );
}

/** The body of a top pane. */
export function TopPaneBody({
  pane,
  model,
  repoId,
  variables,
}: {
  pane: TopPane;
  model: AtmanModel;
  repoId: string;
  /** Values of the look (a list, cards, or a snapshot of a run). */
  variables: React.ReactNode;
}) {
  const { session, tab, writable } = model;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {pane === 'variables' ? (
        session && session.state !== 'dead' ? (
          variables
        ) : (
          <p className="rumi-moss-note">The variables of the console show here.</p>
        )
      ) : null}
      {pane === 'plots' ? <Plots session={session} /> : null}
      {pane === 'help' ? <Help /> : null}
      {pane === 'files' ? <CodeTree repoId={repoId} writable={writable} /> : null}
      {pane === 'outline' ? <Outline tab={tab} /> : null}
      {pane === 'find' ? <SearchPanel repoId={repoId} /> : null}
      {pane === 'debugger' ? <DebugSide repoId={repoId} def={ideDef('atman')} /> : null}
    </div>
  );
}

/** The body of a bottom pane: the console of the look, the history or a terminal. */
export function BottomPaneBody({
  pane,
  model,
  repoId,
  access,
  console: consoleView,
}: {
  pane: BottomPane;
  model: AtmanModel;
  repoId: string;
  access: RepoAccess | undefined;
  console: React.ReactNode;
}) {
  const { session, languages } = model;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {pane === 'console' ? (
        access && !access.shell ? (
          <ConsentBar
            repoId={repoId}
            scope="shell"
            variant="chip"
            note="The console runs a kernel of this computer: your code runs as you, in the folder of the repo. Allow terminals for this repo to start one."
          />
        ) : !session || session.state === 'dead' ? (
          <ConsoleStart repoId={repoId} session={session} languages={languages} />
        ) : (
          consoleView
        )
      ) : null}
      {pane === 'history' ? <History session={session} /> : null}
      {pane === 'terminal' ? <TerminalPane repoId={repoId} access={access} model={model} /> : null}
      {pane === 'tests' ? <TestLanes repoId={repoId} /> : null}
      {pane === 'debug' ? <DebugPanel repoId={repoId} /> : null}
    </div>
  );
}

function TerminalPane({
  repoId,
  access,
  model,
}: {
  repoId: string;
  access: RepoAccess | undefined;
  model: AtmanModel;
}) {
  return <PanelTerminal repoId={repoId} access={access} colors={model.colors} />;
}

/** The variables of a session as a list (Values). */
export function VariableList({
  session,
  onOpen,
  selected,
  onSelect,
}: {
  session: Session;
  onOpen(name: string): void;
  selected?: string | null;
  onSelect?(name: string): void;
}) {
  const rows = useJupyter((s) => s.variables[session.id]);
  useEffect(() => {
    watchVariables(session.id, true);
    return () => watchVariables(session.id, false);
  }, [session.id]);
  if (!session.variables) {
    return <p className="rumi-moss-note">Values need a Python kernel (Python with ipykernel).</p>;
  }
  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <table className="rumi-table rumi-vars" data-testid="atman-variables">
        <thead>
          <tr>
            <th>Name</th>
            <th>Type</th>
            <th>Size</th>
            <th>Value</th>
          </tr>
        </thead>
        <tbody>
          {(rows ?? []).map((v) => (
            <tr
              key={v.name}
              className={selected === v.name ? 'is-selected' : ''}
              onClick={() => onSelect?.(v.name)}
              onDoubleClick={() => onOpen(v.name)}
              title="Double-click to see the value"
            >
              <td className="rumi-var-name">{v.name}</td>
              <td>
                <span className={`rumi-type-chip is-${typeTone(v.type)}`}>{v.type}</span>
              </td>
              <td>{v.size}</td>
              <td className="rumi-var-value">{v.value}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows && rows.length === 0 ? <p className="rumi-moss-note">No variable yet.</p> : null}
      {rows === null ? <p className="rumi-moss-note">Reading the variables…</p> : null}
      {session.state === 'dead' ? null : (
        <button
          type="button"
          className="rumi-moss-link m-2"
          onClick={() => void loadVariables(session.id)}
        >
          <Glyph name="refresh" size={11} /> Read the variables again
        </button>
      )}
    </div>
  );
}

/** The tone of the chip of a type: tables, series and arrays, numbers, text, others. */
export function typeTone(type: string): string {
  if (/DataFrame/.test(type)) return 'table';
  if (/Series|ndarray|list|tuple|Index/.test(type)) return 'series';
  if (/int|float|complex|bool|Timestamp|datetime|date|Decimal/.test(type)) return 'number';
  if (/str|bytes/.test(type)) return 'text';
  if (/Figure|Axes/.test(type)) return 'figure';
  return 'other';
}
