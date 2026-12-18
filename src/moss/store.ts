/**
 * The open files of the IDEs of Moss (ides.ts), for example Soul (VS Code)
 * and Atman (Spyder).
 *
 * - Each IDE has its own open files, its own tab in front and (with two
 *   editor groups) its own split. A file that is open in two IDEs has one
 *   text: a change in one IDE shows in the other.
 * - The text of each file lives in its CodeMirror state (docs.ts), not here.
 *   This store keeps what the tabs show: dirty, saving, conflicts and errors.
 * - A save sends the SHA-256 of the file as you opened it. When the file
 *   changed on disk since then, the kernel refuses the save, and the tab
 *   shows a conflict: reload the file, or keep your text.
 */
import { create } from 'zustand';
import { FIRST_IDE, groupsOf, type IdeId } from './ides.ts';

export interface CodeTab {
  /** "repoId:path". */
  id: string;
  repoId: string;
  path: string;
  loading: boolean;
  error: string | null;
  binary: boolean;
  truncated: boolean;
  /** The SHA-256 of the file on disk when it opened or was saved. */
  sha: string | null;
  /** A new file that is not on disk yet (from a change that Claude suggests). The first save makes it. */
  isNew: boolean;
  dirty: boolean;
  saving: boolean;
  /** The file changed on disk while it had changes here. */
  conflict: { sha: string | null; gone: boolean } | null;
  /** A place to show: a line (1-based) and a column (1-based). */
  jump: { line: number; column: number; n: number } | null;
  /** The editor group of the tab: 0, or 1 on the right side of a split. An IDE with one group uses 0. */
  group: 0 | 1;
  /** The IDEs that have the file open. */
  ides: IdeId[];
  /** The mode of the Vim keys ("insert"), while an editor with them shows the file. */
  vim?: string | null;
}

export type PanelTab = 'terminal' | 'problems' | 'output' | 'tests' | 'debug' | 'profile';
export type SoulSide =
  | 'files'
  | 'open'
  | 'search'
  | 'scm'
  | 'timeline'
  | 'problems'
  | 'debug'
  | 'blueprint'
  /** A view of an extension: "ext:" and its id. */
  | `ext:${string}`;
/** The views of Gauge (the resources of the repo, now and at scale). */
export type GaugeView = 'now' | 'load' | 'code' | 'data' | 'deploy';
/** A sheet over the IDE: the env doctor, or the commit guard. */
export type DevSheet = 'env' | 'guard';

/** What an IDE shows: the tab in front of each group, the group with the focus, and the split. */
interface IdeView {
  /** The tab in front of the group with the focus. */
  active: string | null;
  /** The tab in front of each group. */
  groupActive: [string | null, string | null];
  focus: 0 | 1;
  split: boolean;
  /** The tabs that came to the front, the newest first (the tray of Tide, the stack of Strata). */
  recent: string[];
  /** The files that came to the front, the oldest first, also after a close (the trail of Constellation). */
  visited: string[];
}

const EMPTY_VIEW: IdeView = {
  active: null,
  groupActive: [null, null],
  focus: 0,
  split: false,
  recent: [],
  visited: [],
};

interface CodeStore extends IdeView {
  repoId: string | null;
  /** The IDE in front. The view fields above are its view. */
  ide: IdeId;
  /** The views of the other IDEs, while they are not in front. */
  parked: Record<IdeId, IdeView>;
  tabs: CodeTab[];
  sidebar: boolean;
  panel: boolean;
  panelTab: PanelTab;
  /**
   * The list of commands ("commands"), Go to File ("files"), the symbols of
   * the repo and of the file in front ("symbols" and "outline": Go to File
   * with "#" and "@"), the color themes ("themes"), or Find Anything of Gusto
   * ("everywhere": classes, files, symbols and actions in one field).
   */
  palette: 'commands' | 'files' | 'symbols' | 'outline' | 'themes' | 'everywhere' | null;
  /** Go to File looks only in this folder (a part of the path in the capsule of Tide), or null. */
  paletteScope: string | null;
  /** The palette opens from the capsule of Tide (a click on it), not from a key. */
  paletteFromCapsule: boolean;
  /** The lines of the Output panel. */
  output: string[];
  /** Open folders of the tree, by "repoId:path". */
  expanded: Record<string, boolean>;
  /** The selected path of the tree, for the new file, rename and remove actions. */
  selected: string | null;
  formatOnSave: boolean;
  blame: boolean;
  /** A close that waits for an answer, because the file has changes. */
  closing: string | null;
  /** The view that you opened last without a pin: the guest of the side view (pins/model.ts). */
  side: SoulSide;
  /** Gauge over the IDE, with its view in front, or null. */
  gauge: GaugeView | null;
  /** A sheet over the IDE, or null. */
  sheet: DevSheet | null;
}

export const useCode = create<CodeStore>(() => ({
  repoId: null,
  ide: FIRST_IDE,
  parked: {},
  tabs: [],
  ...EMPTY_VIEW,
  sidebar: true,
  panel: false,
  panelTab: 'terminal',
  palette: null,
  paletteScope: null,
  paletteFromCapsule: false,
  output: [],
  expanded: {},
  selected: null,
  formatOnSave: true,
  blame: false,
  closing: null,
  side: 'files',
  gauge: null,
  sheet: null,
}));

export const tabId = (repoId: string, path: string) => `${repoId}:${path}`;

/** The group of a tab in an IDE. An IDE with one group shows all its tabs in group 0. */
export function groupIn(tab: CodeTab, ide: IdeId): 0 | 1 {
  return groupsOf(ide) === 1 ? 0 : tab.group;
}

/** The open files of the IDE in front. */
export function ideTabs(s: { tabs: CodeTab[]; ide: IdeId }): CodeTab[] {
  return s.tabs.filter((t) => t.ides.includes(s.ide));
}

/**
 * The open files of the IDE in front of a repo, the newest first: the files
 * that came to the front, then the others in the order that they opened.
 */
export function recentTabs(s: {
  tabs: CodeTab[];
  ide: IdeId;
  recent: string[];
  repoId?: string | null;
}): CodeTab[] {
  const open = s.tabs.filter((t) => t.ides.includes(s.ide) && (!s.repoId || t.repoId === s.repoId));
  const rank = new Map(s.recent.map((id, i) => [id, i]));
  return [...open].sort(
    (a, b) => (rank.get(a.id) ?? 1e6 + open.indexOf(a)) - (rank.get(b.id) ?? 1e6 + open.indexOf(b)),
  );
}

export function patchTab(id: string, patch: Partial<CodeTab>): void {
  useCode.setState((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, ...patch } : t)) }));
}

export function getTab(id: string): CodeTab | undefined {
  return useCode.getState().tabs.find((t) => t.id === id);
}

/**
 * Bring a tab to the front of its group, and give its group the focus. A
 * file that is open only in the other IDE opens in this IDE too.
 */
export function showTab(id: string, repoId?: string): void {
  useCode.setState((s) => {
    let tabs = s.tabs;
    let tab = s.tabs.find((t) => t.id === id);
    if (tab && !tab.ides.includes(s.ide)) {
      const added: CodeTab = {
        ...tab,
        ides: [...tab.ides, s.ide],
        group: groupsOf(s.ide) === 2 ? s.focus : tab.group,
      };
      tabs = s.tabs.map((t) => (t.id === id ? added : t));
      tab = added;
    }
    const group = tab ? groupIn(tab, s.ide) : s.focus;
    const groupActive: [string | null, string | null] = [...s.groupActive];
    groupActive[group] = id;
    const recent = [id, ...s.recent.filter((r) => r !== id)].slice(0, 60);
    const visited = [...s.visited.filter((r) => r !== id), id].slice(-12);
    return {
      tabs,
      active: id,
      groupActive,
      focus: group,
      recent,
      visited,
      ...(repoId ? { repoId } : {}),
    };
  });
}

/** Give a group the focus. */
export function focusGroup(group: 0 | 1): void {
  useCode.setState((s) => {
    const g = groupsOf(s.ide) === 1 ? 0 : group;
    return { focus: g, active: s.groupActive[g] ?? s.active };
  });
}

/** Move a tab to the other editor group (a split shows two files side by side). */
export function moveTab(id: string, group: 0 | 1): void {
  useCode.setState((s) => {
    const tab = s.tabs.find((t) => t.id === id);
    if (groupsOf(s.ide) === 1 || !tab || tab.group === group) return s;
    const tabs = s.tabs.map((t) => (t.id === id ? { ...t, group } : t));
    const groupActive: [string | null, string | null] = [...s.groupActive];
    if (groupActive[tab.group] === id) {
      groupActive[tab.group] =
        tabs
          .filter((t) => t.ides.includes(s.ide) && t.group === tab.group && t.repoId === tab.repoId)
          .at(-1)?.id ?? null;
    }
    groupActive[group] = id;
    return { tabs, groupActive, focus: group, active: id, split: s.split || group === 1 };
  });
}

/** Close the split of the IDE in front: the tabs of the right group go to the left group. */
export function unsplit(): void {
  useCode.setState((s) => ({
    tabs: s.tabs.map((t) =>
      t.group === 1 && t.ides.includes(s.ide) ? { ...t, group: 0 as const } : t,
    ),
    split: false,
    focus: 0,
    groupActive: [s.groupActive[0] ?? s.groupActive[1], null],
    active: s.groupActive[0] ?? s.groupActive[1],
  }));
}

/**
 * Bring an IDE to the front. The view of the IDE that goes away waits for
 * it; the IDE that comes gets its own open files and its own view back.
 */
export function setIde(next: IdeId): void {
  useCode.setState((s) => {
    if (s.ide === next) return s;
    const parked = {
      ...s.parked,
      [s.ide]: {
        active: s.active,
        groupActive: s.groupActive,
        focus: s.focus,
        split: s.split,
        recent: s.recent,
        visited: s.visited,
      },
    };
    const view = s.parked[next] ?? EMPTY_VIEW;
    const one = groupsOf(next) === 1;
    const open = (id: string | null) =>
      id && s.tabs.some((t) => t.id === id && t.ides.includes(next)) ? id : null;
    const groupActive: [string | null, string | null] = [
      open(view.groupActive[0]),
      one ? null : open(view.groupActive[1]),
    ];
    const focus = one ? 0 : view.focus;
    return {
      ide: next,
      parked,
      groupActive,
      focus,
      split: one ? false : view.split,
      active: open(view.active) ?? groupActive[focus] ?? groupActive[0],
      recent: view.recent,
      visited: view.visited ?? [],
      palette: null,
      paletteScope: null,
      closing: null,
    };
  });
}

/** A line for the Output panel. */
export function logOutput(line: string): void {
  const time = new Date().toLocaleTimeString();
  useCode.setState((s) => ({ output: [...s.output, `[${time}] ${line}`].slice(-500) }));
}
