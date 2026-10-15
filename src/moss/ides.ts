/**
 * The IDEs of Moss. Moss is one app; each IDE in it has its own way of work,
 * its own open files and its own color theme.
 *
 * - Soul: the VS Code way of work, for any language.
 * - Atman: the Spyder way of work, for data and science.
 * - Zeal: the Jupyter way of work, for notebooks.
 * - Gusto: the IntelliJ IDEA way of work, for Java.
 *
 * To add an IDE, add one entry to IDES. An IDE uses an engine: the layout
 * and the functions that it has.
 *
 * - "workbench": a side bar of views, editor groups, a panel, a status and
 *   the command palette. Gusto adds the tools for Java ("java" flavor).
 * - "science": the editor, a console of a Jupyter kernel, the Variable
 *   Explorer, the plots, the help, the outline and the history.
 * - "notebook": the cells of a notebook file (.ipynb) with their outputs.
 *
 * A new kind of layout is a new engine. Each engine shows its parts in each
 * look of its family (looks.ts): Tide, Strata and Constellation for code;
 * Folio, Loom and Lens for notebooks.
 *
 * All IDEs can use all the themes of Moss (themes.ts). An IDE names the
 * theme and the look that it shows first. The theme of the Rumi desktop does
 * not change them.
 */
import { isLook, LOOKS, type LookFamily, type LookId } from './looks.ts';
import { isThemeId, type ThemeId } from './themes.ts';

export type IdeId = string;
export type IdeEngine = 'workbench' | 'science' | 'notebook';
/** The keys of an IDE: the keys of the IDE whose way of work it follows. */
export type Keymap = 'vscode' | 'spyder' | 'jupyter' | 'intellij';

export interface IdeDef {
  id: IdeId;
  name: string;
  /** The IDE whose way of work it follows, for example "VS Code". */
  inspired: string;
  engine: IdeEngine;
  /** The tools of a language on top of the engine: "java" gives Gusto its run capsule and Blueprint. */
  flavor?: 'java';
  keymap: Keymap;
  /** One line for Moss Home. */
  tagline: string;
  /** The main functions, for Moss Home. */
  features: readonly string[];
  /** The main keys: [keys, what they do]. */
  keys: ReadonlyArray<readonly [string, string]>;
  /** The theme that it shows first (themes.ts). */
  theme: ThemeId;
  /** The look that it shows first (looks.ts). */
  look: LookId;
  /** For the "science" and "notebook" engines: the kernel languages to start first. */
  kernelLanguages?: readonly string[];
  /** The color of its mark and of its card on Moss Home. */
  accent: string;
  /** The letter of its mark in the switcher. */
  mark: string;
}

export const IDES: readonly IdeDef[] = [
  {
    id: 'soul',
    name: 'Soul',
    inspired: 'VS Code',
    engine: 'workbench',
    keymap: 'vscode',
    tagline: 'For any language, with the keys and the views of VS Code.',
    features: [
      'Explorer, search, source control and problems in the side bar',
      'Two editor groups side by side',
      'A panel with terminals, problems and output',
      'The command palette and Go to File',
      'Language servers, format on save and blame',
    ],
    keys: [
      ['⇧⌘P', 'Commands'],
      ['⌘P', 'Go to File'],
      ['⌘B', 'Side bar'],
      ['⌘J', 'Panel'],
      ['⌘\\', 'Split'],
    ],
    theme: 'grove',
    look: 'tide',
    accent: '#5EDB9C',
    mark: 'S',
  },
  {
    id: 'atman',
    name: 'Atman',
    inspired: 'Spyder',
    engine: 'science',
    keymap: 'spyder',
    tagline: 'For data and science, with the keys and the panes of Spyder.',
    features: [
      'An IPython console with any Jupyter kernel',
      'The Variable Explorer, the plots and the help',
      'Run a file, a cell, a selection or a line',
      'Cells with "# %%", an outline, find and the history',
    ],
    keys: [
      ['F5', 'Run file'],
      ['⌘↩', 'Run cell'],
      ['⇧↩', 'Run cell, next'],
      ['F9', 'Run line'],
      ['⌘I', 'Help'],
    ],
    theme: 'basalt',
    look: 'constellation',
    kernelLanguages: ['python'],
    accent: '#FF8A70',
    mark: 'A',
  },
  {
    id: 'zeal',
    name: 'Zeal',
    inspired: 'Jupyter',
    engine: 'notebook',
    keymap: 'jupyter',
    tagline: 'For notebooks, with the keys and the cells of Jupyter.',
    features: [
      'Code cells and text cells, with their outputs',
      'Any Jupyter kernel of this computer',
      'The keys of Jupyter: ⇧↩, A, B, D D, M, Y',
      'Outputs never run a script',
      'Three looks: Folio, Loom and Lens',
    ],
    keys: [
      ['⇧↩', 'Run, next'],
      ['⌘↩', 'Run'],
      ['A · B', 'New cell'],
      ['D D', 'Delete cell'],
      ['M · Y', 'Text · code'],
    ],
    theme: 'heath',
    look: 'folio',
    kernelLanguages: ['python'],
    accent: '#B9A4FF',
    mark: 'Z',
  },
  {
    id: 'gusto',
    name: 'Gusto',
    inspired: 'IntelliJ IDEA',
    engine: 'workbench',
    flavor: 'java',
    keymap: 'intellij',
    tagline: 'For Java, with the keys and the tool windows of IntelliJ IDEA.',
    features: [
      'Run configurations: main classes, Gradle, Maven and JUnit',
      'Blueprint: the members, the uses and the tests of a class',
      'Reach: what a change of a method reaches',
      'Test lanes: each test over the last runs',
      'Quick fixes with a preview, and Search Everywhere',
    ],
    keys: [
      ['⇧⇧', 'Search Everywhere'],
      ['⌃R', 'Run'],
      ['⌘O', 'Go to Class'],
      ['⌥↩', 'Quick fix'],
      ['⌘7', 'Blueprint'],
    ],
    theme: 'pumice',
    look: 'strata',
    accent: '#E8A15A',
    mark: 'G',
  },
];

/** The engines and the number of editor groups that each one has. */
export const ENGINE_GROUPS: Record<IdeEngine, 1 | 2> = { workbench: 2, science: 1, notebook: 1 };

/** The family of looks of an engine. */
export function familyOf(engine: IdeEngine): LookFamily {
  return engine === 'notebook' ? 'notebook' : 'code';
}

/** The ids that are not IDEs: the other rooms of Moss. */
const RESERVED = new Set(['home', 'vscode']);

/** The problems of a list of IDEs, or [] when the list is good. */
export function checkIdes(list: readonly IdeDef[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  if (list.length === 0) out.push('Moss needs one IDE at least.');
  for (const d of list) {
    if (!/^[a-z][a-z0-9-]{1,31}$/.test(d.id)) out.push(`The id "${d.id}" is not a valid id.`);
    if (RESERVED.has(d.id)) out.push(`The id "${d.id}" is the name of a room of Moss.`);
    if (seen.has(d.id)) out.push(`Two IDEs have the id "${d.id}".`);
    seen.add(d.id);
    if (!(d.engine in ENGINE_GROUPS)) out.push(`${d.name} has an unknown engine "${d.engine}".`);
    if (!isThemeId(d.theme)) out.push(`${d.name} has an unknown theme "${d.theme}".`);
    if (!isLook(d.look)) out.push(`${d.name} has an unknown look "${d.look}".`);
    else if (d.engine in ENGINE_GROUPS) {
      const family = familyOf(d.engine);
      if (LOOKS.find((l) => l.id === d.look)?.family !== family)
        out.push(`${d.name} starts with the look "${d.look}", which is not a look of its engine.`);
    }
  }
  return out;
}

export function ideDef(id: IdeId): IdeDef {
  return IDES.find((d) => d.id === id) ?? (IDES[0] as IdeDef);
}

export function isIde(id: string): boolean {
  return IDES.some((d) => d.id === id);
}

/** The number of editor groups of an IDE. */
export function groupsOf(id: IdeId): 1 | 2 {
  return ENGINE_GROUPS[ideDef(id).engine];
}

/** The IDE that Moss shows first. */
export const FIRST_IDE: IdeId = (IDES[0] as IdeDef).id;

/**
 * The IDE that a file needs, by its name, or null when any IDE shows it
 * well. A notebook opens in the notebook IDE; a Java file and a Java build
 * file open in the Java IDE.
 */
export function fitOfPath(path: string): IdeId | null {
  const name = path.split('/').pop()?.toLowerCase() ?? '';
  if (name.endsWith('.ipynb')) return 'zeal';
  if (/\.(java|kt)$/.test(name) || name === 'pom.xml' || /^build\.gradle(\.kts)?$/.test(name))
    return 'gusto';
  return null;
}

/** The imports that make a Python file a file of data or science (it fits Atman). */
const DATA_IMPORT =
  /^\s*(?:import|from)\s+(pandas|numpy|matplotlib|seaborn|scipy|sklearn|polars|torch|tensorflow|statsmodels|plotly|xarray)\b/m;

/** The IDE that a text fits, from its content, or null. A Python file with data imports or cells fits Atman. */
export function fitOfText(path: string, text: string): IdeId | null {
  if (!/\.py$/i.test(path)) return null;
  if (DATA_IMPORT.test(text.slice(0, 20_000)) || /^\s*#\s*%%/m.test(text)) return 'atman';
  return null;
}
