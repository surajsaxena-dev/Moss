/**
 * The looks of Moss. A look is how an IDE shows its parts; the engine of the
 * IDE (ides.ts) gives the parts and their keys. Each IDE remembers its own
 * look, and each look remembers its own settings.
 *
 * - Threadwork, the first look of every IDE: graphic, with little text.
 *   Numbered picks and threads (thin connector lines) link the parts that
 *   belong together: a function and its uses, a cell and its values, a test
 *   and its runs. Hatches mark what is old or skipped. It works for code and
 *   for notebooks.
 *
 * - Tide: content first. The code fills the window, and the controls float
 *   at its edges. While you type, they fade away.
 * - Strata: layers with depth. Tools are slabs that slide in from tabs on the
 *   edges, and the page of code moves back.
 * - Constellation: the repo as a sky. An orbit map of the links of the file,
 *   the trail of the files that you visited, and the river of the runs.
 *
 * The parts in the settings below work in every look. A look only chooses
 * which of them show at the start.
 *
 * A notebook (Zeal) has its own three looks:
 *
 * - Folio: paper and type. The cells are the text of a page, and the run
 *   numbers stand in the margin.
 * - Loom: threads of state. A thread links the cell that makes a value to
 *   each cell that uses it, so a cell with old values shows at once.
 * - Lens: focus and context. The cell in front is large; the cells around it
 *   get small, and the values that it uses stand next to it.
 */

export const LOOK_IDS = [
  'threadwork',
  'tide',
  'strata',
  'constellation',
  'folio',
  'loom',
  'lens',
] as const;
export type LookId = (typeof LOOK_IDS)[number];

/** The looks of code ("code") and the looks of notebooks ("notebook"). */
export type LookFamily = 'code' | 'notebook';

export interface LookDef {
  id: LookId;
  name: string;
  /** "all": the look works for code and for notebooks. */
  family: LookFamily | 'all';
  /** One line, for the Moss menu and Moss Home. */
  idea: string;
}

export const LOOKS: readonly LookDef[] = [
  {
    id: 'threadwork',
    name: 'Threadwork',
    family: 'all',
    idea: 'Graphic: numbered picks and threads link the parts that belong together.',
  },
  {
    id: 'tide',
    name: 'Tide',
    family: 'code',
    idea: 'Content first: the controls float, and they fade while you type.',
  },
  {
    id: 'strata',
    name: 'Strata',
    family: 'code',
    idea: 'Layers: tools slide in from the edges, and the code moves back.',
  },
  {
    id: 'constellation',
    name: 'Constellation',
    family: 'code',
    idea: 'Spatial: the orbit of the file, the trail of your files and the river of runs.',
  },
  {
    id: 'folio',
    name: 'Folio',
    family: 'notebook',
    idea: 'Paper and type: the cells are a page, and the runs stand in the margin.',
  },
  {
    id: 'loom',
    name: 'Loom',
    family: 'notebook',
    idea: 'Threads of state: each value links the cell that makes it to the cells that use it.',
  },
  {
    id: 'lens',
    name: 'Lens',
    family: 'notebook',
    idea: 'Focus and context: the cell in front is large, and its values stand next to it.',
  },
];

/** The looks of a family, Threadwork first. */
export function looksOf(family: LookFamily): readonly LookDef[] {
  return LOOKS.filter((l) => l.family === family || l.family === 'all');
}

/** True when a look works for a family. */
export function lookFits(look: LookId, family: LookFamily): boolean {
  const f = LOOKS.find((l) => l.id === look)?.family;
  return f === family || f === 'all';
}

export function isLook(id: string): id is LookId {
  return (LOOK_IDS as readonly string[]).includes(id);
}

export function lookDef(id: LookId): LookDef {
  return LOOKS.find((l) => l.id === id) as LookDef;
}

/** The settings of a look in an IDE. */
export interface MossPrefs {
  /** The command palette and Go to File open at the caret, not in the middle. */
  paletteAtCaret: boolean;
  /** A small tag at the caret shows the line and the column. */
  caretTag: boolean;
  /** Tide: the controls stay in view while you type. */
  keepControls: boolean;
  /** The Variable Explorer shows a list or cards with small previews. */
  varView: 'list' | 'cards';
  /** The console shows its log, or its runs as a stack of cards. */
  consoleView: 'log' | 'stack';
  /** The run river of the console. */
  river: boolean;
  /** The orbit map of the file in front. */
  orbit: boolean;
  /** The side view stays open as you type (Tide), or pushes the code aside (Strata). */
  pinSide: boolean;
  /** Strata: the panel of terminals pushes the code up, and does not move it back. */
  pinPanel: boolean;
}

export type PrefKey = keyof MossPrefs;

const BASE: MossPrefs = {
  paletteAtCaret: false,
  caretTag: false,
  keepControls: false,
  varView: 'list',
  consoleView: 'log',
  river: false,
  orbit: false,
  pinSide: false,
  pinPanel: false,
};

/** The settings of a look at its start. */
export function lookDefaults(look: LookId): MossPrefs {
  switch (look) {
    case 'threadwork':
      return { ...BASE, orbit: true, river: true, pinSide: true };
    case 'tide':
      return { ...BASE, caretTag: true };
    case 'strata':
      return { ...BASE, paletteAtCaret: true, varView: 'cards', consoleView: 'stack' };
    case 'constellation':
      return { ...BASE, river: true, orbit: true, pinSide: true };
    case 'folio':
      return { ...BASE, caretTag: true };
    case 'loom':
      return { ...BASE, river: true };
    case 'lens':
      return { ...BASE, varView: 'cards' };
  }
}

/** The settings from saved changes: the known keys with values of the right type only. */
export function cleanPrefs(raw: unknown): Partial<MossPrefs> {
  if (!raw || typeof raw !== 'object') return {};
  const r = raw as Record<string, unknown>;
  const out: Partial<MossPrefs> = {};
  for (const k of Object.keys(BASE) as PrefKey[]) {
    const v = r[k];
    if (typeof BASE[k] === 'boolean' && typeof v === 'boolean')
      (out as Record<string, unknown>)[k] = v;
  }
  if (r.varView === 'list' || r.varView === 'cards') out.varView = r.varView;
  if (r.consoleView === 'log' || r.consoleView === 'stack') out.consoleView = r.consoleView;
  return out;
}
