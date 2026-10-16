/**
 * Moss: one app with IDEs in it (ides.ts).
 *
 * - Moss Home opens an IDE: Soul (code in any language), Atman (run a line,
 *   see the result), Zeal (code, notes and charts on one page) or Gusto (the
 *   shape of a large codebase), or the VS Code that you installed on this
 *   computer.
 * - Each IDE has its own open files, its own look and its own hue. Its theme
 *   "auto" follows the Rumi desktop: Dark or Pastel. A theme that you choose
 *   for an IDE stays.
 * - Moss opens a file in the IDE that fits it: a notebook in Zeal, a Java
 *   file in Gusto. A setting turns this off.
 * - Hold Control and Command and press M to change the IDE (Switcher.tsx);
 *   Control, Command and 1 to 4 go to an IDE at once.
 * - In all IDEs: the language servers of this computer give completion,
 *   hover help and problems; a definition is one key away; format and
 *   format on save; blame. Without the consent "write", the files are
 *   read-only. A save that finds a newer file on disk stops and asks you.
 *
 * Params: repoId, path, line and column open a file; ide opens an IDE (its
 * id); room ("home" or "vscode") opens another room. Give "n" a new value
 * with ide or room: then the IDE opens again after you went to another one.
 */
import { openApp } from '@rumi/app-sdk';
import { Fragment, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { loadAccess, revokeAccess, useAccess } from '../kernel/access.ts';
import { useWorld } from '../kernel/world.ts';
import { toast } from '../ui/toast.ts';
import { ConstellationScience, ConstellationWorkbench } from './Constellation.tsx';
import type { LayoutProps } from './chrome.tsx';
import { attachRuns } from './debug.ts';
import { debugCommands } from './debugcommands.ts';
import { debugKey, inOtherTextField } from './debugkeys.ts';
import { runTestFiles } from './devtools.ts';
import {
  closeTab,
  definition,
  format,
  openFile,
  reload,
  save,
  showBlame,
  stateOf,
  viewOf,
} from './docs.ts';
import { EnvSheet } from './EnvDoctor.tsx';
import { type RepoFit, repoFit } from './fit.ts';
import { GaugeLayer, openGauge } from './Gauge.tsx';
import { GuardSheet } from './Guard.tsx';
import { gustoCommands } from './gustocommands.ts';
import { isTestFile } from './gustomodel.ts';
import { MossHome } from './Home.tsx';
import { fitOfPath, fitOfText, IDES, type IdeDef, type IdeEngine, ideDef, isIde } from './ides.ts';
import { attachSessions } from './jupyter.ts';
import { type LookId, looksOf } from './looks.ts';
import { loadLspStatus } from './lsp.ts';
import { lookOf, openRoom, prefsOf, setFit, setLook, switchTo, themeOf, useMoss } from './moss.ts';
import { type Command, doubleShift, filesOf, openEverywhere, Palette } from './Palette.tsx';
import { openQuickFix, QuickFixLayer } from './quickfix.tsx';
import { restoreDrafts } from './restore.ts';
import { toggleScrub } from './Scrubber.tsx';
import { StrataScience, StrataWorkbench } from './Strata.tsx';
import { openSwitcher, SwitcherHud, useSwitcherKeys } from './Switcher.tsx';
import { focusGroup, moveTab, recentTabs, showTab, unsplit, useCode } from './store.ts';
import { TideScience, TideWorkbench } from './Tide.tsx';
import { testCommands, testKey } from './testcommands.ts';
import { chromeVars, homeChrome, themeDef } from './themes.ts';
import { ThreadworkWorkbench } from './thread/Code.tsx';
import { ThreadworkNotebook } from './thread/Notebook.tsx';
import { ThreadworkScience } from './thread/Science.tsx';
import { Sheen } from './thread/Sheen.tsx';
import { VsCodeRoom } from './VsCode.tsx';
import { ZealLayout } from './Zeal.tsx';

type Layout = (p: LayoutProps) => ReactNode;

/** The layouts of each engine in each look. A new look is one more entry for each engine. */
const LAYOUTS: Record<IdeEngine, Partial<Record<LookId, Layout>>> = {
  workbench: {
    threadwork: (p) => <ThreadworkWorkbench {...p} />,
    tide: (p) => <TideWorkbench {...p} />,
    strata: (p) => <StrataWorkbench {...p} />,
    constellation: (p) => <ConstellationWorkbench {...p} />,
  },
  science: {
    threadwork: (p) => <ThreadworkScience {...p} />,
    tide: (p) => <TideScience {...p} />,
    strata: (p) => <StrataScience {...p} />,
    constellation: (p) => <ConstellationScience {...p} />,
  },
  notebook: {
    threadwork: (p) => <ThreadworkNotebook {...p} />,
    folio: (p) => <ZealLayout {...p} look="folio" />,
    loom: (p) => <ZealLayout {...p} look="loom" />,
    lens: (p) => <ZealLayout {...p} look="lens" />,
  },
};

function layoutOf(def: IdeDef, look: LookId): Layout {
  const set = LAYOUTS[def.engine];
  return set[look] ?? set[def.look] ?? (Object.values(set)[0] as Layout);
}

/** The fit of the IDEs for the repo, from the names of its files. */
function useRepoFit(repoId: string | null): RepoFit | null {
  const [fit, setFitState] = useState<RepoFit | null>(null);
  useEffect(() => {
    // A new repo starts with no fit: the fit of the repo before must not show for it.
    setFitState(null);
    if (!repoId) return;
    let live = true;
    filesOf(repoId).then(
      (paths) => live && setFitState(repoFit(paths)),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [repoId]);
  return fit;
}

/**
 * A file opens in the IDE that fits it. Files that you chose to keep in
 * another IDE stay there for this page.
 */
const stayed = new Set<string>();

/** The Python files that Moss suggested for Atman on this page (one suggestion for each file). */
const suggested = new Set<string>();

/**
 * A Python file of data or science (pandas, numpy, cells with "# %%") fits
 * Atman. Moss reads its text, so it only suggests the change: a toast with
 * "Open in Atman". The file stays where it is.
 */
function useFitSuggestions(): void {
  useEffect(() => {
    return useCode.subscribe((s) => {
      const m = useMoss.getState();
      if (!m.fit || !isIde(m.room) || m.room === 'atman' || !s.active) return;
      const tab = s.tabs.find((t) => t.id === s.active);
      if (!tab || tab.loading || !tab.path.endsWith('.py')) return;
      if (suggested.has(tab.id) || stayed.has(tab.path)) return;
      const text = stateOf(tab.id)?.doc.toString();
      if (text === undefined) return;
      suggested.add(tab.id);
      if (fitOfText(tab.path, text) !== 'atman') return;
      const name = tab.path.split('/').pop();
      window.setTimeout(() => {
        toast(
          `${name} is code for data and science: it fits Atman, where you run a line and see the result.`,
          {
            action: { label: 'Open in Atman', run: () => switchTo('atman') },
          },
        );
      }, 0);
    });
  }, []);
}

function useFitFiles(): void {
  useEffect(() => {
    let last = useCode.getState().active;
    return useCode.subscribe((s) => {
      if (s.active === last) return;
      const tab = s.active ? s.tabs.find((t) => t.id === s.active) : undefined;
      // openFile shows a new file before it adds its tab: wait for the tab.
      if (s.active && !tab) return;
      last = s.active;
      const m = useMoss.getState();
      if (!m.fit || !isIde(m.room) || !tab || stayed.has(tab.path)) return;
      const fits = fitOfPath(tab.path);
      if (!fits || fits === m.room) return;
      const from = m.room;
      // Defer the change: the store is in the middle of an update.
      window.setTimeout(() => {
        switchTo(fits);
        toast(
          `${tab.path.split('/').pop()} opened in ${ideDef(fits).name}, the IDE that fits it.`,
          {
            action: {
              label: `Keep it in ${ideDef(from).name}`,
              run: () => {
                stayed.add(tab.path);
                switchTo(from);
              },
            },
          },
        );
      }, 0);
    });
  }, []);
}

/** The commands of the palette for the IDE in front. */
function useCommands(def: IdeDef | null, repoId: string | null, write: boolean): Command[] {
  const activeId = useCode((s) => s.active);
  const fit = useMoss((s) => s.fit);
  return useMemo<Command[]>(() => {
    if (!def) return [];
    const list: Command[] = [
      {
        id: 'goto',
        title: 'Go to File…',
        keys: '⌘P',
        run: () => useCode.setState({ palette: 'files' }),
      },
      { id: 'save', title: 'File: Save', keys: '⌘S', run: () => activeId && void save(activeId) },
      { id: 'close', title: 'View: Close the Editor', run: () => activeId && closeTab(activeId) },
      {
        id: 'reload',
        title: 'File: Read the File from Disk Again',
        run: () => activeId && void reload(activeId),
      },
      {
        id: 'format',
        title: 'Format the Document',
        keys: def.keymap === 'intellij' ? '⌥⌘L' : '⇧⌥F',
        run: () => activeId && void format(activeId),
      },
      {
        id: 'format-on-save',
        title: 'Format on Save: On or Off',
        run: () => useCode.setState((s) => ({ formatOnSave: !s.formatOnSave })),
      },
      {
        id: 'blame',
        title: 'Git: Blame On or Off',
        run: () => useCode.setState((s) => ({ blame: !s.blame })),
      },
      {
        id: 'history',
        title: 'Git: Drag Through the History of the File',
        run: () => activeId && toggleScrub(activeId),
      },
      {
        id: 'theme',
        title: 'Preferences: Color Theme',
        keys: '⌘K ⌘T',
        run: () => useCode.setState({ palette: 'themes' }),
      },
      {
        id: 'sidebar',
        title: 'View: Show or Hide the Side View',
        keys: '⌘B',
        run: () => useCode.setState((s) => ({ sidebar: !s.sidebar })),
      },
      {
        id: 'panel',
        title: 'View: Show or Hide the Panel',
        keys: '⌘J',
        run: () => useCode.setState((s) => ({ panel: !s.panel })),
      },
      {
        id: 'terminal',
        title: 'Terminal: Show the Terminal',
        keys: '⌃`',
        run: () => useCode.setState({ panel: true, panelTab: 'terminal' }),
      },
      {
        id: 'problems',
        title: 'View: Show the Problems',
        run: () => useCode.setState({ panel: true, panelTab: 'problems' }),
      },
      {
        id: 'output',
        title: 'View: Show the Output',
        run: () => useCode.setState({ panel: true, panelTab: 'output' }),
      },
      {
        id: 'split',
        title: 'View: Split the Editor',
        keys: '⌘\\',
        run: () => {
          if (activeId) moveTab(activeId, 1);
          else useCode.setState({ split: true });
        },
      },
      { id: 'unsplit', title: 'View: Join the Editor Groups', run: () => unsplit() },
      {
        id: 'search',
        title: 'Search: Find in Files',
        keys: '⇧⌘F',
        run: () => useCode.setState({ sidebar: true, side: 'search' }),
      },
      {
        id: 'scm',
        title: 'View: Show Source Control',
        keys: '⌃⇧G',
        run: () => useCode.setState({ sidebar: true, side: 'scm' }),
      },
      {
        id: 'git',
        title: 'Git: Open the Git App',
        run: () => openApp('git', repoId ? { repoId } : {}),
      },
      {
        id: 'run',
        title: 'Run: Open the Tasks of the Repo',
        run: () => openApp('run', repoId ? { repoId } : {}),
      },
      {
        id: 'docs',
        title: 'Docs: Open the Docs App',
        run: () => openApp('docs', repoId ? { repoId } : {}),
      },
      ...looksOf(def.engine === 'notebook' ? 'notebook' : 'code').map((l) => ({
        id: `look-${l.id}`,
        title: `Moss: Look: ${l.name}`,
        run: () => setLook(def.id, l.id),
      })),
      { id: 'moss-switch', title: 'Moss: Change the IDE…', keys: '⌃⌘M', run: () => openSwitcher() },
      { id: 'moss-home', title: 'Moss: Go to Moss Home', run: () => openRoom('home') },
      ...IDES.map((d, i) => ({
        id: `moss-${d.id}`,
        title: `Moss: Open ${d.name} (${d.way.toLowerCase()})`,
        keys: `⌃⌘${i + 1}`,
        run: () => switchTo(d.id),
      })),
      { id: 'moss-vscode', title: 'Moss: Open Your VS Code', run: () => openRoom('vscode') },
      {
        id: 'moss-fit',
        title: fit
          ? 'Moss: Stop Opening Files in the IDE That Fits Them'
          : 'Moss: Open Files in the IDE That Fits Them',
        run: () => setFit(!fit),
      },
    ];
    list.push(
      {
        id: 'gauge-load',
        title: 'Gauge: What the Repo Needs at Scale (Load)',
        run: () => openGauge('load'),
      },
      { id: 'gauge-now', title: 'Gauge: The Processes Now', run: () => openGauge('now') },
      {
        id: 'gauge-code',
        title: 'Gauge: Time, Space and Risks of the Code',
        run: () => openGauge('code'),
      },
      { id: 'gauge-data', title: 'Gauge: The Data of the Repo', run: () => openGauge('data') },
      {
        id: 'gauge-deploy',
        title: 'Gauge: Deploy Files (Helm, Kustomize, Terraform)',
        run: () => openGauge('deploy'),
      },
    );
    list.push(...debugCommands(def, repoId), ...testCommands(def, repoId));
    if (def.flavor === 'java') list.push(...gustoCommands(def, repoId));
    if (repoId && write) {
      list.push({
        id: 'lock',
        title: 'Take Back the Consent for Changes',
        run: () => void revokeAccess(repoId, 'write'),
      });
    }
    return list;
  }, [def, activeId, repoId, write, fit]);
}

/** Go back to the file before (Control-Tab): the second file of the tray. */
function previousFile(): void {
  const s = useCode.getState();
  const list = recentTabs({ ...s, repoId: s.repoId });
  const prev = list[1];
  if (prev) showTab(prev.id);
}

/** The keys of the IDE in front. The editor keeps the keys that it uses itself. */
function useIdeKeys(root: React.RefObject<HTMLDivElement | null>): void {
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    let chord = 0;
    let lastShift = 0;
    const onKey = (e: KeyboardEvent) => {
      // The editor used the key already (its own keys and the keys of the debugger in it).
      if (e.defaultPrevented) return;
      const r = useMoss.getState().room;
      if (!isIde(r)) return;
      const def = ideDef(r);
      if (def.engine !== 'notebook' && debugKey(e, def, useCode.getState().repoId)) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      // The keys of the test lanes in Gusto: ⌃⇧R and ⌘4.
      if (testKey(e, def, useCode.getState().repoId)) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      const mod = e.metaKey || e.ctrlKey;
      const k = e.key.toLowerCase();
      let handled = true;
      if (e.ctrlKey && !e.metaKey && e.key === 'Tab') previousFile();
      else if (mod && !e.shiftKey && !e.altKey && k === 'p' && def.keymap !== 'intellij')
        useCode.setState({ palette: 'files' });
      else if (def.engine !== 'workbench') handled = false;
      else if (def.keymap === 'intellij')
        handled = intellijKey(e, () => {
          // Shift, Shift: Search Everywhere.
          const now = Date.now();
          const twice = now - lastShift < 400;
          lastShift = now;
          return twice;
        });
      else if (mod && k === 'k') chord = Date.now();
      else if (mod && k === 't' && Date.now() - chord < 1500) {
        chord = 0;
        useCode.setState({ palette: 'themes' });
      } else if (mod && e.shiftKey && k === 'p') useCode.setState({ palette: 'commands' });
      else if (mod && k === 'b') useCode.setState((s) => ({ sidebar: !s.sidebar }));
      else if (mod && k === 'j') useCode.setState((s) => ({ panel: !s.panel }));
      else if (e.ctrlKey && e.key === '`') useCode.setState({ panel: true, panelTab: 'terminal' });
      else if (mod && e.key === '\\') {
        const id = useCode.getState().active;
        if (id) moveTab(id, useCode.getState().focus === 0 ? 1 : 0);
      } else if (mod && e.shiftKey && k === 'f') {
        useCode.setState({ sidebar: true, side: 'search' });
      } else if (mod && e.shiftKey && k === 'e') {
        useCode.setState({ sidebar: true, side: 'files' });
      } else if (e.ctrlKey && e.shiftKey && k === 'g') {
        useCode.setState({ sidebar: true, side: 'scm' });
      } else if (mod && (e.key === '1' || e.key === '2') && useCode.getState().split)
        focusGroup(e.key === '1' ? 0 : 1);
      else handled = false;
      if (handled) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    el.addEventListener('keydown', onKey);
    return () => el.removeEventListener('keydown', onKey);
  }, [root]);
}

/**
 * The keys of Gusto (its own keymap, for macOS). Returns true when
 * the key was one of them. The keys of the debugger and of the tests (⌃R,
 * ⌃D, ⌃⇧R, ⌘4) come before these (debugkeys.ts, testcommands.ts).
 *
 * - Shift, Shift: Search Everywhere; ⌘O classes, ⇧⌘O files, ⌥⌘O symbols,
 *   ⇧⌘A actions (a tab of Search Everywhere each).
 * - ⌘B goes to the definition, ⌥↩ shows the quick fixes, ⌘7 Blueprint.
 * - ⇧⌘F10 runs the tests of the test file in front.
 */
function intellijKey(e: KeyboardEvent, _shiftTwice: () => boolean): boolean {
  const code = e.code || `Key${e.key.toUpperCase()}`;
  const cmd = e.metaKey && !e.ctrlKey;
  if (e.key === 'Shift') {
    // Two Shift keys alone; a Shift for a capital letter does not count (Palette.tsx).
    if (doubleShift(e) && !useCode.getState().palette) openEverywhere('all');
    return false;
  }
  const activeId = useCode.getState().active;
  if (cmd && !e.shiftKey && !e.altKey && code === 'KeyO') openEverywhere('classes');
  else if (cmd && e.shiftKey && !e.altKey && code === 'KeyO') openEverywhere('files');
  else if (cmd && e.altKey && !e.shiftKey && code === 'KeyO') openEverywhere('symbols');
  else if (cmd && e.shiftKey && !e.altKey && code === 'KeyA') openEverywhere('actions');
  else if (cmd && !e.shiftKey && !e.altKey && code === 'KeyB') {
    const view = activeId ? viewOf(activeId) : null;
    if (!activeId || !view) return false;
    void definition(activeId, view.state.selection.main.head);
  } else if (e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && e.key === 'Enter') {
    if (!activeId || !viewOf(activeId)) return false;
    void openQuickFix(activeId);
  } else if (cmd && !e.shiftKey && !e.altKey && e.key === '7')
    useCode.setState((s) => ({
      sidebar: !(s.sidebar && s.side === 'blueprint'),
      side: 'blueprint',
    }));
  else if (cmd && e.shiftKey && e.key === 'F10') {
    // A key in a search field, the commit message or a terminal runs no tests.
    if (inOtherTextField(e)) return false;
    const s = useCode.getState();
    const tab = s.tabs.find((t) => t.id === activeId);
    if (!tab || !s.repoId) return false;
    if (isTestFile(tab.path)) void runTestFiles(tab.repoId, [tab.path]);
    else toast(`${tab.path.split('/').pop()} is not a test file. ⌃⇧R runs all the tests.`);
  } else if (cmd && !e.shiftKey && !e.altKey && code === 'KeyE') previousFile();
  else if (cmd && e.key === '1')
    useCode.setState((s) => ({ sidebar: !(s.sidebar && s.side === 'files'), side: 'files' }));
  else if (cmd && (e.key === '9' || e.key === '0'))
    useCode.setState({ sidebar: true, side: 'scm' });
  else if (cmd && e.key === '6') useCode.setState({ panel: true, panelTab: 'problems' });
  else if (e.altKey && e.key === 'F12')
    useCode.setState((s) => ({ panel: !s.panel, panelTab: 'terminal' }));
  else if (cmd && e.altKey && code === 'KeyL') {
    if (activeId) void format(activeId);
  } else return false;
  return true;
}

export function MossApp({ params }: { params: Record<string, string> }) {
  const islands = useWorld((s) => s.islands);
  const picked = useCode((s) => s.repoId);
  const repoId = picked ?? islands[0]?.repoId ?? null;
  const room = useMoss((s) => s.room);
  const theme = useMoss((s) => (isIde(s.room) ? themeOf(s.room, s) : null));
  const look = useMoss((s) => (isIde(s.room) ? lookOf(s.room, s) : null));
  const atCaret = useMoss((s) => (isIde(s.room) ? prefsOf(s.room, s).paletteAtCaret : false));
  const blame = useCode((s) => s.blame);
  const tab = useCode((s) => s.tabs.find((t) => t.id === s.active) ?? null);
  const access = useAccess((s) => (repoId ? s.repos[repoId] : undefined));
  const root = useRef<HTMLDivElement | null>(null);
  const def = isIde(room) ? ideDef(room) : null;
  const fit = useRepoFit(repoId);
  const commands = useCommands(def, repoId, access?.write === true);
  useSwitcherKeys();
  useFitFiles();
  useFitSuggestions();
  useIdeKeys(root);

  // After a lock, the unsaved changes come back from their drafts.
  useEffect(() => {
    void restoreDrafts();
  }, []);

  // At the start, Moss continues the IDE that you used last, or opens the IDE that fits the repo.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only at the start of the app
  useEffect(() => {
    if (params.ide || params.room) return;
    const { room: now, last } = useMoss.getState();
    if (now === 'home' && last) openRoom(last);
  }, []);

  // An IDE or a room of the params.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new "n" opens the IDE again
  useEffect(() => {
    if (params.ide && isIde(params.ide)) openRoom(params.ide);
    else if (params.room === 'home' || params.room === 'vscode') openRoom(params.room);
  }, [params.ide, params.room, params.n]);

  // A file to open, for example from a terminal or a map. It opens in the IDE that fits it.
  useEffect(() => {
    if (params.path) {
      const m = useMoss.getState();
      const fits = m.fit ? fitOfPath(params.path) : null;
      if (fits) openRoom(fits);
      else if (!isIde(m.room)) openRoom(useCode.getState().ide);
    }
    if (params.repoId && params.path) {
      const line = params.line ? Number(params.line) : undefined;
      void openFile(
        params.repoId,
        params.path,
        line,
        params.column ? Number(params.column) : undefined,
      );
    } else if (params.repoId) {
      useCode.setState({ repoId: params.repoId });
    }
  }, [params.repoId, params.path, params.line, params.column]);

  useEffect(() => {
    if (!repoId) return;
    void loadAccess(repoId);
    void loadLspStatus(repoId);
    void attachSessions(repoId);
    void attachRuns(repoId);
  }, [repoId]);

  // Blame follows the tab in front.
  useEffect(() => {
    if (tab && !tab.loading && !tab.binary) void showBlame(tab.id, blame);
  }, [tab?.id, tab?.loading, tab?.binary, blame, tab]);

  // Moss Home and the room of your VS Code take the periwinkle of Moss, in the finish of the desktop.
  const desktop = useMoss((s) => s.desktop);
  const th = theme ? themeDef(theme) : null;
  const vars = chromeVars(th ? th.chrome : homeChrome(desktop)) as React.CSSProperties;
  const dark = th ? th.dark : desktop === 'dark';

  let body: ReactNode;
  if (!repoId) {
    // The whole calm page moves the window: it has no top bar of its own.
    body = (
      <div className="rumi-moss-empty-page" data-window-drag>
        <p className="rumi-moss-empty">Mount a repo first: Moss opens the files of a repo.</p>
      </div>
    );
  } else if (def && look) {
    // Each IDE has its own copy of its layout: two IDEs of one engine share no state.
    body = (
      <Fragment key={`${def.id}:${look}`}>
        {layoutOf(def, look)({ def, repoId, access, islands })}
      </Fragment>
    );
  } else if (room === 'vscode') {
    body = <VsCodeRoom repoId={repoId} islands={islands} />;
  } else {
    body = <MossHome repoId={repoId} islands={islands} fit={fit} />;
  }

  return (
    <div
      ref={root}
      className={`rumi-dev rumi-moss flex h-full min-h-0 ${dark ? 'is-dark' : 'is-light'}`}
      style={vars}
      data-testid="moss-app"
      data-room={room}
      data-engine={def?.engine ?? 'none'}
      data-look={look ?? 'none'}
      data-theme-id={theme ?? 'moss'}
      tabIndex={-1}
    >
      {body}
      {repoId && def ? (
        <Palette
          repoId={repoId}
          ide={def.id}
          commands={
            def.engine === 'workbench'
              ? commands
              : commands.filter(
                  (c) =>
                    c.id.startsWith('moss') ||
                    c.id.startsWith('look') ||
                    // The debugger and the tests work in Atman too (their ids start with "debug-" and "tests-").
                    (def.engine === 'science' &&
                      (c.id.startsWith('debug-') ||
                        c.id.startsWith('tests-') ||
                        c.id.startsWith('gauge-'))) ||
                    c.id === 'goto' ||
                    c.id === 'theme',
                )
          }
          root={root}
          atCaret={atCaret}
          onClosed={() => {
            // The app takes the focus at once, so its keys work; then the editor in front takes it.
            root.current?.focus();
            window.setTimeout(() => {
              const id = useCode.getState().active;
              const view = id ? viewOf(id) : null;
              if (view) view.focus();
              else root.current?.focus();
            }, 30);
          }}
        />
      ) : null}
      {repoId && def && def.engine !== 'notebook' ? (
        <>
          <GaugeLayer repoId={repoId} def={def} />
          <EnvSheet repoId={repoId} />
          <GuardSheet repoId={repoId} />
          <QuickFixLayer repoId={repoId} />
        </>
      ) : null}
      <SwitcherHud fits={fit?.best ?? null} />
      <Sheen room={room} />
    </div>
  );
}
