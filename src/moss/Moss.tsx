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
import { openApp } from '@engine';
import { Fragment, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { loadAccess, revokeAccess, useAccess } from '../kernel/access.ts';
import { useWorld } from '../kernel/world.ts';
import { toast } from '../ui/toast.ts';
// Assistant panels: the dock, the presence in the editor and the commands.
import { AiPanes, aiCommands, PresenceLayer } from './ai/index.tsx';
// The bars: the top bar, the bottom bar and the question sheet (bar/).
import { AskSheet, MossBar, MossTop, startBarKeys } from './bar/index.ts';
import { ConstellationScience, ConstellationWorkbench } from './Constellation.tsx';
import { codeIdeFor } from './CrashText.tsx';
import { CallsLayer, openCalls } from './calls.tsx';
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
import { runCommand, startHosts } from './extensions/answers.ts';
import { HostLayer } from './extensions/HostLayer.tsx';
import { useHomes } from './extensions/host.ts';
import { startExtensions, useExtensions } from './extensions/installed.ts';
import { shownKey } from './extensions/keys.ts';
import { HostPages } from './extensions/Pages.tsx';
import { ExtensionStore } from './extensions/Store.tsx';
import { openStore } from './extensions/store.ts';
import { fileCommands } from './files/commands.ts';
import { DropSheet } from './files/DropViews.tsx';
import { FileMenuLayer } from './files/FileMenu.tsx';
import { type RepoFit, repoFit } from './fit.ts';
import { GaugeLayer, openGauge } from './Gauge.tsx';
import { GuardSheet } from './Guard.tsx';
import { gitCommands } from './git/commands.ts';
import { GitSheet } from './git/GitSheet.tsx';
import { startGitKeys } from './git/keys.ts';
import { gustoCommands } from './gustocommands.ts';
import { isTestFile } from './gustomodel.ts';
import { MossHome } from './Home.tsx';
import { fitOfPath, fitOfText, IDES, type IdeDef, type IdeEngine, ideDef, isIde } from './ides.ts';
import { attachSessions } from './jupyter.ts';
import { RoomLight } from './Light.tsx';
import { LanguagesSheet } from './languages/Sheet.tsx';
import { openLanguages } from './languages/ui.ts';
import { forGusto, GustoRoom, launchCommands, showCode } from './launch/index.ts';
// Pulse: the runner of web requests (its room, its sheet, its keys and commands).
import { layoutCommands } from './layout/index.ts';
import { LIGHT_COLOR_NAMES, LIGHT_STYLE_NAMES } from './light.ts';
import { type LookId, looksOf } from './looks.ts';
import { loadLspStatus } from './lsp.ts';
import {
  AT_START_IDS,
  AT_START_NAMES,
  atStartOf,
  LIGHT_COLOR_IDS,
  LIGHT_STYLE_IDS,
  lookOf,
  openRoom,
  prefsOf,
  START_STYLE_IDS,
  START_STYLE_NAMES,
  setAtStart,
  setFit,
  setHomeLayout,
  setLightColors,
  setLightStyle,
  setLook,
  setStartStyle,
  setSwitcherStyle,
  switchTo,
  themeOf,
  useMoss,
} from './moss.ts';
import { goTo, PickLayer } from './navigate.tsx';
import { saveNotebook, useNotebooks } from './notebook/docs.ts';
import { showNotebook } from './notebook/follow.ts';
import { isNotebook, openAs, otherKinds } from './notebook/kinds.ts';
import { type Command, doubleShift, filesOf, openEverywhere, Palette } from './Palette.tsx';
import { showSide, toggleSide } from './pins/store.ts';
import { PulseRoom, PulseSheet, pulseCommands, usePulseApp } from './pulse/index.ts';
import { openQuickFix, QuickFixLayer } from './quickfix.tsx';
import { openRename, RenameLayer } from './rename.tsx';
import { restoreDrafts } from './restore.ts';
import { toggleScrub } from './Scrubber.tsx';
import { StrataScience, StrataWorkbench } from './Strata.tsx';
import { openSwitcher, SwitcherHud, useSwitcherKeys } from './Switcher.tsx';
// Settings: every choice of Moss on one sheet (settings/).
import {
  openSettings,
  SettingsPage,
  settingsShow,
  useSettings,
  useSettingsKeys,
} from './settings/index.ts';
import {
  leaveStart,
  openFolder,
  openLastProject,
  openProject,
  openStart,
  startAtLaunch,
} from './start/actions.ts';
import { StartScreen } from './start/Start.tsx';
import { useStart } from './start/store.ts';
import { focusGroup, moveTab, recentTabs, showTab, unsplit, useCode } from './store.ts';
import { SWITCHER_STYLES } from './switcher/model.ts';
import { warmSymbols } from './symbols.ts';
import { TideScience, TideWorkbench } from './Tide.tsx';
import { testCommands, testKey } from './testcommands.ts';
import { chromeVars, homeChrome, IDE_THEMES, themeDef } from './themes.ts';
import { ThreadworkWorkbench } from './thread/Code.tsx';
import { HOME_LAYOUTS } from './thread/homeLayouts.tsx';
import { ThreadworkNotebook } from './thread/Notebook.tsx';
import { ThreadworkScience } from './thread/Science.tsx';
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
        if (fits === 'gusto') showCode();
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
  // The notebook in front, or the file: the list of Zeal opens a notebook with no tab.
  const book = useNotebooks((s) =>
    repoId && def?.engine === 'notebook' ? s.active[repoId] : undefined,
  );
  const bookPath = useNotebooks((s) => (book ? s.docs[book]?.path : undefined));
  const tabPath = useCode((s) => s.tabs.find((t) => t.id === s.active)?.path);
  const front = bookPath ?? tabPath;
  const fit = useMoss((s) => s.fit);
  // Pulse: the words of "Show on the rail / Hide from the rail" follow the choice.
  const pulseRail = useMoss((s) => s.pulseOnRail);
  // The commands of your extensions.
  const added = useHomes((s) => (repoId ? s.homes[repoId]?.commands : undefined));
  const exts = useExtensions((s) => s.list);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the kinds of notebooks come with "exts"
  return useMemo<Command[]>(() => {
    if (!def) return [];
    const list: Command[] = [
      {
        id: 'goto',
        title: 'Go to File…',
        keys: '⌘P',
        run: () => useCode.setState({ palette: 'files' }),
      },
      {
        id: 'goto-symbol',
        title: 'Go to Symbol in Workspace…',
        keys: def.keymap === 'intellij' ? '⌥⌘O' : '⌘T',
        run: () =>
          def.keymap === 'intellij'
            ? openEverywhere('symbols')
            : useCode.setState({ palette: 'symbols' }),
      },
      {
        id: 'goto-symbol-file',
        title: 'Go to Symbol in Editor…',
        keys: def.keymap === 'intellij' ? '⌘F12' : '⇧⌘O',
        run: () => useCode.setState({ palette: 'outline' }),
      },
      {
        id: 'save',
        title: 'File: Save',
        keys: '⌘S',
        run: () => {
          if (book) void saveNotebook(book);
          else if (activeId) void save(activeId);
        },
      },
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
        id: 'languages',
        title: 'Languages: Show the Language Servers of This Repo',
        run: () => openLanguages(null),
      },
      {
        id: 'moss-extensions',
        title: 'Extensions: Open the Store',
        keys: '⇧⌘X',
        run: () => openStore(),
      },
      {
        id: 'moss-extensions-mine',
        title: 'Extensions: Show Those You Have',
        run: () => openStore({ place: { at: 'installed' } }),
      },
      // Layouts: Focus, Balanced, Wide, yours, and Reset (layout/Layouts.tsx).
      ...layoutCommands(def.id),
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
        run: () => showSide('search'),
      },
      {
        id: 'scm',
        title: 'View: Show Changes (Source Control)',
        keys: '⌃⇧G',
        run: () => showSide('scm'),
      },
      {
        id: 'git',
        title: 'Git: Open the Git Sheet',
        run: () => openApp('git', repoId ? { repoId } : {}),
      },
      {
        id: 'run',
        title: 'Run: Open the Tasks of the Repo',
        run: () => openApp('run', repoId ? { repoId } : {}),
      },
      {
        id: 'docs',
        title: 'Docs: Show the Docs of the Repo',
        run: () => openApp('docs', repoId ? { repoId } : {}),
      },
      ...looksOf(def.engine === 'notebook' ? 'notebook' : 'code').map((l) => ({
        id: `look-${l.id}`,
        title: `Moss: Look: ${l.name}`,
        run: () => setLook(def.id, l.id),
      })),
      { id: 'moss-switch', title: 'Moss: Change the IDE…', keys: '⌃⌘M', run: () => openSwitcher() },
      // Settings: every choice of Moss on one sheet.
      { id: 'moss-settings', title: 'Moss: Settings', keys: '⌘,', run: () => openSettings() },
      { id: 'moss-home', title: 'Moss: Go to Moss Home', run: () => openRoom('home') },
      ...HOME_LAYOUTS.map((l) => ({
        id: `moss-home-layout-${l.id}`,
        title: `Moss: Home layout: ${l.name}`,
        run: () => {
          setHomeLayout(l.id);
          openRoom('home');
        },
      })),
      // The light of a change of room and its colors: the choice plays the light once, so you see it.
      ...LIGHT_STYLE_IDS.map((id) => ({
        id: `moss-light-${id}`,
        title: `Moss: Light: ${LIGHT_STYLE_NAMES[id]}`,
        run: () => setLightStyle(id),
      })),
      ...LIGHT_COLOR_IDS.map((id) => ({
        id: `moss-light-colors-${id}`,
        title: `Moss: Light colors: ${LIGHT_COLOR_NAMES[id]}`,
        run: () => setLightColors(id),
      })),
      // The style of the switcher (⌃⌘M): a setting of Moss (moss.ts setSwitcherStyle).
      ...SWITCHER_STYLES.map((st) => ({
        id: `moss-switcher-${st.id}`,
        title: `Moss: Switcher: ${st.name}`,
        run: () => {
          setSwitcherStyle(st.id);
          toast(`The switcher is now ${st.name}. Hold ⌃⌘ and press M.`, {
            action: { label: 'Show', run: () => openSwitcher() },
          });
        },
      })),
      ...IDES.map((d, i) => ({
        id: `moss-${d.id}`,
        title: `Moss: Open ${d.name} (${d.way.toLowerCase()})`,
        keys: `⌃⌘${i + 1}`,
        run: () => switchTo(d.id),
      })),
      { id: 'moss-vscode', title: 'Moss: Open Your VS Code', run: () => openRoom('vscode') },
      { id: 'moss-start', title: 'Moss: Start screen', run: () => openStart() },
      {
        id: 'moss-start-open',
        title: 'Moss: Open a folder…',
        run: () => {
          openStart();
          void openFolder();
        },
      },
      {
        id: 'moss-start-get',
        title: 'Moss: Get a project from an address…',
        run: () => openStart('clone'),
      },
      { id: 'moss-start-new', title: 'Moss: New project…', run: () => openStart('new') },
      ...START_STYLE_IDS.map((id) => ({
        id: `moss-start-style-${id}`,
        title: `Moss: Start screen: ${START_STYLE_NAMES[id]}`,
        run: () => {
          setStartStyle(id);
          openStart();
        },
      })),
      ...AT_START_IDS.map((id) => ({
        id: `moss-at-start-${id}`,
        title: `Moss: At start: ${AT_START_NAMES[id]}`,
        run: () => setAtStart(id),
      })),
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
    // Git: the sheet, stage, push, pull, branches and the look of the graph.
    list.push(...gitCommands(repoId));
    // Files: new file, new folder, rename, duplicate, move and delete.
    list.push(...fileCommands(repoId));
    // Pulse: send, run the set, the sheet, a new request, its room and the rail.
    list.push(...pulseCommands(repoId, pulseRail));
    // Assistant panels: open, sessions, changes, Relay, Duet and the rest.
    list.push(...aiCommands(repoId));
    if (def.flavor === 'java') list.push(...gustoCommands(def, repoId));
    // Gusto: its launch path, and the commands of its code view that show the code view first.
    if (def.id === 'gusto') list.push(...launchCommands(repoId));
    // Rename, implementations, type definitions and callers and callees (a language server answers).
    if (repoId && def.engine !== 'notebook') {
      const java = def.keymap === 'intellij';
      list.push(
        {
          id: 'rename',
          title: 'Rename Symbol',
          keys: java ? '⇧F6' : 'F2',
          run: () => activeId && void openRename(activeId),
        },
        {
          id: 'go-implementation',
          title: 'Go to Implementation',
          keys: java ? '⌥⌘B' : '⌘F12',
          run: () => activeId && void goTo(activeId, 'implementation'),
        },
        {
          id: 'go-type-definition',
          title: 'Go to Type Definition',
          keys: java ? '⌃⇧B' : '',
          run: () => activeId && void goTo(activeId, 'typeDefinition'),
        },
        {
          id: 'calls',
          title: 'Show Callers and Callees',
          keys: java ? '⌃⌥H' : '⇧⌥H',
          run: () => activeId && void openCalls(activeId),
        },
      );
    }
    if (repoId && write) {
      list.push({
        id: 'lock',
        title: 'Take Back the Consent for Changes',
        run: () => void revokeAccess(repoId, 'write'),
      });
    }
    for (const c of added ?? [])
      if (repoId && c.title)
        list.push({
          id: `ext:${c.ext}:${c.id}`,
          title: c.group && !c.title.startsWith(c.group) ? `${c.group}: ${c.title}` : c.title,
          keys: shownKey(c.key),
          run: () => void runCommand(repoId, c.id),
        });
    // A file that an extension can read as a notebook.
    if (repoId && front) {
      const name = front.split('/').pop();
      for (const k of otherKinds(front))
        list.push({
          id: `open-as:${k.type}`,
          title: `File: Open ${name} as a Notebook: ${k.label}`,
          run: () => void showNotebook(repoId, front, k.type),
        });
      if (isNotebook(front))
        list.push({
          id: 'open-as-text',
          title: `File: Open ${name} as Text`,
          run: () => {
            openAs(front, null);
            stayed.add(front);
            const ide = codeIdeFor(front);
            if (ide) switchTo(ide);
            void openFile(repoId, front);
          },
        });
    }
    return def.id === 'gusto' ? forGusto(list) : list;
  }, [def, activeId, book, front, repoId, write, fit, pulseRail, added, exts]);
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
      // The start screen has its own keys (start/Start.tsx).
      if (useStart.getState().open) return;
      // Settings: the keys of the room behind it wait until it closes.
      if (settingsShow()) return;
      const r = useMoss.getState().room;
      // Moss Home, Pulse and your VS Code have Go to File and the commands too.
      if (!isIde(r)) {
        if (e.metaKey && !e.ctrlKey && !e.altKey && e.key.toLowerCase() === 'p') {
          e.preventDefault();
          e.stopPropagation();
          useCode.setState({ palette: e.shiftKey ? 'commands' : 'files' });
        }
        return;
      }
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
      else if (mod && e.shiftKey && !e.altKey && k === 'p' && def.keymap !== 'intellij')
        useCode.setState({ palette: 'commands' });
      else if (def.engine !== 'workbench') handled = false;
      else if (def.keymap === 'intellij')
        handled = intellijKey(e, () => {
          // Shift, Shift: Find Anything.
          const now = Date.now();
          const twice = now - lastShift < 400;
          lastShift = now;
          return twice;
        });
      else if (mod && k === 'k') chord = Date.now();
      else if (mod && k === 't' && Date.now() - chord < 1500) {
        chord = 0;
        useCode.setState({ palette: 'themes' });
      } else if (mod && !e.shiftKey && !e.altKey && k === 't')
        useCode.setState({ palette: 'symbols' });
      else if (mod && e.shiftKey && !e.altKey && k === 'o')
        useCode.setState({ palette: 'outline' });
      else if (mod && k === 'b') useCode.setState((s) => ({ sidebar: !s.sidebar }));
      else if (mod && k === 'j') useCode.setState((s) => ({ panel: !s.panel }));
      else if (e.ctrlKey && e.key === '`') useCode.setState({ panel: true, panelTab: 'terminal' });
      else if (mod && e.key === '\\') {
        const id = useCode.getState().active;
        if (id) moveTab(id, useCode.getState().focus === 0 ? 1 : 0);
      } else if (mod && e.shiftKey && k === 'f') {
        showSide('search');
      } else if (mod && e.shiftKey && k === 'e') {
        showSide('files');
      } else if (e.ctrlKey && e.shiftKey && k === 'g') {
        showSide('scm');
      } else if (mod && (e.key === '1' || e.key === '2') && useCode.getState().split)
        focusGroup(e.key === '1' ? 0 : 1);
      else handled = false;
      if (handled) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    // With nothing in focus (Moss just opened), the keys go to the page itself.
    const onPage = (e: KeyboardEvent) => {
      if (e.target === document.body) onKey(e);
    };
    el.addEventListener('keydown', onKey);
    document.addEventListener('keydown', onPage);
    return () => {
      el.removeEventListener('keydown', onKey);
      document.removeEventListener('keydown', onPage);
    };
  }, [root]);
}

/**
 * The keys of Gusto (its own keymap, for macOS). Returns true when
 * the key was one of them. The keys of the debugger and of the tests (⌃R,
 * ⌃D, ⌃⇧R, ⌘4) come before these (debugkeys.ts, testcommands.ts).
 *
 * - Shift, Shift: Find Anything; ⌘O classes, ⇧⌘O files, ⌥⌘O symbols,
 *   ⇧⌘A actions (a tab of Find Anything each); ⌘F12 the symbols of the file.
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
  } else if (cmd && !e.shiftKey && !e.altKey && e.key === '7') toggleSide('blueprint');
  else if (cmd && e.shiftKey && e.key === 'F10') {
    // A key in a search field, the commit message or a terminal runs no tests.
    if (inOtherTextField(e)) return false;
    const s = useCode.getState();
    const tab = s.tabs.find((t) => t.id === activeId);
    if (!tab || !s.repoId) return false;
    if (isTestFile(tab.path)) void runTestFiles(tab.repoId, [tab.path]);
    else toast(`${tab.path.split('/').pop()} is not a test file. ⌃⇧R runs all the tests.`);
  } else if (cmd && !e.shiftKey && !e.altKey && code === 'KeyE') previousFile();
  else if (cmd && e.key === '1') toggleSide('files');
  else if (cmd && (e.key === '9' || e.key === '0')) showSide('scm');
  else if (cmd && e.key === '6') useCode.setState({ panel: true, panelTab: 'problems' });
  else if (cmd && !e.shiftKey && !e.altKey && e.key === 'F12')
    useCode.setState({ palette: 'outline' });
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
  // Moss Home, Pulse and your VS Code have the palette of commands of the IDE that you used last.
  const ide = useCode((s) => s.ide);
  const paletteDef = def ?? ideDef(ide);
  const commands = useCommands(paletteDef, repoId, access?.write === true);
  usePulseApp();
  // ⌃⌘G opens the Git sheet in every room; the keys of the bottom bar work in every room too.
  useEffect(() => startGitKeys(), []);
  useEffect(() => startBarKeys(), []);
  useSwitcherKeys();
  // Settings: ⌘, opens it; Esc and ⌘Z while it shows.
  useSettingsKeys();
  const settings = useSettings((s) => s.open);
  useFitFiles();
  useFitSuggestions();
  useIdeKeys(root);
  // In an IDE the index of the symbols builds ahead, so the first "#" or Find Anything answers at once.
  const inIde = def !== null;
  useEffect(() => {
    if (!repoId || !inIde) return;
    const t = window.setTimeout(() => warmSymbols(repoId), 1500);
    return () => window.clearTimeout(t);
  }, [repoId, inIde]);

  // Moss starts with its start screen, unless the shell opened it for a project, a file or a room,
  // or you chose "At start: Open the last project". With no project at all, the start screen is the
  // only thing to show.
  const startOpen = useStart((s) => s.open);
  const launchTarget = Boolean(params.repoId || params.path || params.ide || params.room);
  const [atLaunch] = useState(() => !launchTarget && atStartOf() === 'start');
  const worldLoaded = useWorld((s) => s.loaded);
  const showStart = (startOpen ?? atLaunch) || (worldLoaded && !repoId);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only at the start of the app
  useEffect(() => {
    startAtLaunch(atLaunch);
    if (!launchTarget && !atLaunch) void openLastProject();
  }, []);

  // A change of the room while the start screen shows (the switcher, ⌃⌘1 to ⌃⌘4): the project
  // behind it shows in that room, or else the lit project opens there.
  useEffect(
    () =>
      useMoss.subscribe((s, before) => {
        if (s.room === before.room) return;
        const st = useStart.getState();
        if (!st.open) return;
        if (st.behind) leaveStart();
        else if (st.litId) openProject(st.litId, s.room);
      }),
    [],
  );

  // A project opens from the start screen: its room fades in (240 ms).
  const arrive = useStart((s) => s.arrive);
  const [arriving, setArriving] = useState(false);
  useEffect(() => {
    if (!arrive) return;
    setArriving(true);
    const t = window.setTimeout(() => setArriving(false), 400);
    return () => window.clearTimeout(t);
  }, [arrive]);

  // The extensions: their colors, file icons and snippets, and the ones that run code.
  useEffect(() => {
    startExtensions();
    startHosts();
  }, []);

  // After a lock, the unsaved changes come back from their drafts: then their project is open.
  useEffect(() => {
    void restoreDrafts().then((n) => {
      if (n > 0) leaveStart();
    });
  }, []);

  // When the shell opens Moss for a repo, Moss continues the IDE that you used last. (With no
  // project in the launch context, the start screen or the last project in its Home comes first.)
  // biome-ignore lint/correctness/useExhaustiveDependencies: only at the start of the app
  useEffect(() => {
    if (params.ide || params.room || !params.repoId) return;
    const { room: now, last } = useMoss.getState();
    if (now === 'home' && last) openRoom(last);
  }, []);

  // An IDE or a room of the params.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new "n" opens the IDE again
  useEffect(() => {
    if (params.ide && isIde(params.ide)) {
      leaveStart();
      openRoom(params.ide);
    } else if (params.room === 'home' || params.room === 'vscode') {
      leaveStart();
      openRoom(params.room);
    } else if (params.room && isIde(params.room)) {
      // The room that Enigma remembers (app.remember) is the id of an IDE.
      leaveStart();
      openRoom(params.room);
    }
  }, [params.ide, params.room, params.n]);

  // A file to open, for example from a terminal or a map. It opens in the IDE that fits it.
  useEffect(() => {
    // The shell opened Moss for a project or a file: the start screen gives it its place.
    if (params.path || params.repoId) leaveStart();
    if (params.path) {
      const m = useMoss.getState();
      const fits = m.fit ? fitOfPath(params.path) : null;
      if (fits === 'gusto') showCode();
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

  // Moss Home, the start screen and the room of your VS Code take the periwinkle of Moss, in the
  // finish of the desktop.
  const desktop = useMoss((s) => s.desktop);
  // Settings: the periwinkle of Moss too, in the finish of Moss.
  const th = theme && !showStart && !settings ? themeDef(theme) : null;
  // Pulse: its room has the sky hue, in the finish of the desktop.
  const roomChrome =
    room === 'pulse' && !showStart && !settings
      ? IDE_THEMES[`pulse-${desktop}`].chrome
      : homeChrome(desktop);
  const vars = chromeVars(th ? th.chrome : roomChrome) as React.CSSProperties;
  const dark = th ? th.dark : desktop === 'dark';

  let body: ReactNode;
  if (settings) {
    // Settings: over the room in front (or the start screen); Esc goes back to it.
    body = <SettingsPage repoId={repoId} room={room} start={showStart} />;
  } else if (showStart) {
    body = <StartScreen repoId={repoId} islands={islands} />;
  } else if (!repoId) {
    // Moss reads the projects of Rumi: a calm page for a moment. The whole page moves the window.
    body = <div className="rumi-moss-empty-page" data-window-drag />;
  } else if (def && look) {
    // Each IDE has its own copy of its layout: two IDEs of one engine share no state.
    body = (
      <Fragment key={`${def.id}:${look}`}>
        {def.id === 'gusto' ? (
          <GustoRoom
            def={def}
            repoId={repoId}
            access={access}
            islands={islands}
            code={layoutOf(def, look)({ def, repoId, access, islands })}
          />
        ) : (
          layoutOf(def, look)({ def, repoId, access, islands })
        )}
      </Fragment>
    );
  } else if (room === 'vscode') {
    body = <VsCodeRoom repoId={repoId} islands={islands} />;
  } else if (room === 'pulse') {
    body = <PulseRoom repoId={repoId} islands={islands} />;
  } else {
    body = <MossHome repoId={repoId} islands={islands} fit={fit} />;
  }

  // The bars show in every room of a project, over Settings too. The start screen has its own window.
  const bars = repoId !== null && !showStart;
  return (
    <div
      ref={root}
      className={`rumi-dev rumi-moss flex h-full min-h-0 flex-col ${dark ? 'is-dark' : 'is-light'} ${arriving ? 'mst-arriving' : ''}`}
      style={vars}
      data-testid="moss-app"
      data-room={settings ? 'settings' : showStart ? 'start' : room}
      data-engine={def?.engine ?? 'none'}
      data-look={look ?? 'none'}
      data-theme-id={theme ?? 'moss'}
      tabIndex={-1}
    >
      {bars ? <MossTop repoId={repoId} def={paletteDef} here={def !== null} room={room} /> : null}
      <div className="moss-shell-body">
        {/* Assistant panels: a pane of each IDE that docks like the others (⌃⌘A). */}
        {repoId && def && look && !showStart && !settings ? (
          <AiPanes repoId={repoId}>{body}</AiPanes>
        ) : (
          body
        )}
        {/* The pages of your extensions stand beside the editor. */}
        {repoId && def && !showStart && !settings ? <HostPages repoId={repoId} /> : null}
        {/* Gauge fills the room, and leaves the bars in view. */}
        {repoId && def && def.engine !== 'notebook' && !showStart && !settings ? (
          <GaugeLayer repoId={repoId} def={def} />
        ) : null}
      </div>
      {bars ? <MossBar repoId={repoId} /> : null}
      {repoId && paletteDef && !showStart && !settings ? (
        <Palette
          repoId={repoId}
          ide={paletteDef.id}
          commands={
            def?.engine === 'workbench'
              ? commands
              : commands.filter(
                  (c) =>
                    c.id.startsWith('moss') ||
                    c.id.startsWith('git-') ||
                    c.id.startsWith('pulse') ||
                    c.id.startsWith('look') ||
                    // The debugger and the tests work in Atman too (their ids start with "debug-" and "tests-").
                    (def?.engine === 'science' &&
                      (c.id.startsWith('debug-') ||
                        c.id.startsWith('tests-') ||
                        c.id.startsWith('gauge-'))) ||
                    (def !== null &&
                      (c.id === 'goto' ||
                        c.id === 'theme' ||
                        c.id === 'save' ||
                        c.id.startsWith('open-as') ||
                        c.id.startsWith('ext:'))),
                )
          }
          root={root}
          atCaret={atCaret}
          onClosed={() => {
            // A file opens after the palette closed: you can have opened the palette again by then.
            if (useCode.getState().palette) return;
            // The app takes the focus at once, so its keys work; then the editor in front takes it.
            root.current?.focus();
            window.setTimeout(() => {
              if (document.activeElement !== root.current) return;
              const id = useCode.getState().active;
              const view = id ? viewOf(id) : null;
              if (view) view.focus();
              else root.current?.focus();
            }, 30);
          }}
        />
      ) : null}
      {repoId && def && def.engine !== 'notebook' && !showStart && !settings ? (
        <>
          <EnvSheet repoId={repoId} />
          <QuickFixLayer repoId={repoId} />
          {/* Assistant panels: the band and the suggestion card in the editor. */}
          <PresenceLayer repoId={repoId} />
          <RenameLayer />
          <PickLayer />
          <CallsLayer />
        </>
      ) : null}
      {/* Pulse: the quick sheet (⌃⌘R) over any room. */}
      {repoId ? <PulseSheet repoId={repoId} /> : null}
      {/* The Languages sheet: the chip of the language server, a note of Blueprint, or the palette opens it. */}
      {repoId ? <LanguagesSheet repoId={repoId} /> : null}
      {/* The extension store: over any room, also with no project. */}
      <ExtensionStore />
      {/* The commit guard asks in every IDE: a commit of the Git sheet can come from a notebook too. */}
      {repoId && !showStart && !settings ? <GuardSheet repoId={repoId} /> : null}
      {/* The Git sheet: the branch chip in the status bar, ⌃⌘G or the palette opens it. */}
      {repoId && !showStart && !settings ? <GitSheet repoId={repoId} /> : null}
      {/* The menu of a file, the rename field, and the sheet and the tray of a drop from Finder. */}
      {repoId && !showStart && !settings ? (
        <>
          <FileMenuLayer />
          <DropSheet />
        </>
      ) : null}
      {/* The messages and the lists of your extensions. */}
      {repoId && !showStart ? <HostLayer repoId={repoId} /> : null}
      {/* The question sheet: a feature that needs a consent of the repo asks here. */}
      <AskSheet />
      <SwitcherHud fits={fit?.best ?? null} />
      <RoomLight room={room} root={root} />
    </div>
  );
}
