/**
 * The IDEs of Moss. Moss is one app; each IDE in it has its own way of work,
 * its own open files and its own color theme.
 *
 * - Soul: code in any language.
 * - Atman: run a line and see the result, for data and science.
 * - Zeal: code, notes and charts on one page, in notebooks.
 * - Gusto: the shape of a large codebase, for Java and Kotlin.
 *
 * Moss describes each IDE by what it does. No text that a person sees names
 * another product.
 *
 * To add an IDE, add one entry to IDES. An IDE uses an engine: the layout
 * and the functions that it has.
 *
 * - "workbench": a side bar of views, editor groups, a panel, a status and
 *   the list of commands. Gusto adds the tools for Java ("java" flavor).
 * - "science": the editor, a console of a kernel, the Variable
 *   Explorer, the plots, the help, the outline and the history.
 * - "notebook": the cells of a notebook file (.ipynb) with their outputs.
 *
 * A new kind of layout is a new engine. Each engine shows its parts in each
 * look of its family (looks.ts): Tide, Strata and Constellation for code;
 * Folio, Loom and Lens for notebooks.
 *
 * Each IDE has its own hue (themes.ts). It starts in Threadwork, the first
 * look, with the theme "auto": Dark or Pastel, as the Rumi desktop is. The
 * named themes and the other looks stay as choices.
 */
import { isLook, type LookFamily, type LookId, lookFits } from './looks.ts';
import { isNotebook } from './notebook/kinds.ts';
import { isThemeId, type ThemeChoice } from './themes.ts';

export type IdeId = string;
export type IdeEngine = 'workbench' | 'science' | 'notebook';
/** The set of keys of an IDE. The ids are internal: a person never sees them. */
export type Keymap = 'vscode' | 'spyder' | 'jupyter' | 'intellij';

export interface IdeDef {
  id: IdeId;
  name: string;
  /**
   * Its way of work in a few words, for the plates, the menu and the
   * switcher: "Code in any language". Moss names no other product.
   */
  way: string;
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
  /** The theme that it shows first (themes.ts): "auto" follows the desktop in its own hue. */
  theme: ThemeChoice;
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
    way: 'Code in any language',
    engine: 'workbench',
    keymap: 'vscode',
    tagline:
      'Write and ship code in any language: files, search, changes and a panel, one key away.',
    features: [
      'Files, search, source control and problems in the side bar',
      'Two editor groups side by side',
      'A panel with terminals, problems and output',
      'Commands and Go to File',
      'Language servers, format on save and blame',
    ],
    keys: [
      ['⇧⌘P', 'Commands'],
      ['⌘P', 'Go to File'],
      ['⌘B', 'Side bar'],
      ['⌘J', 'Panel'],
      ['⌘\\', 'Split'],
    ],
    theme: 'auto',
    look: 'threadwork',
    accent: '#5EDB9C',
    mark: 'S',
  },
  {
    id: 'atman',
    name: 'Atman',
    way: 'Run a line, see the result',
    engine: 'science',
    keymap: 'spyder',
    tagline:
      'Run a line and see the result at once: the values, the plots and the help next to the code.',
    features: [
      'A Python console with any kernel of this computer',
      'The values, the plots and the help',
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
    theme: 'auto',
    look: 'threadwork',
    kernelLanguages: ['python'],
    accent: '#FF8A70',
    mark: 'A',
  },
  {
    id: 'zeal',
    name: 'Zeal',
    way: 'Code, notes and charts on one page',
    engine: 'notebook',
    keymap: 'jupyter',
    tagline: 'Code, notes and charts on one page: each cell with its output, run by any kernel.',
    features: [
      'Code cells and text cells, with their outputs',
      'Any kernel of this computer',
      'Cell keys: ⇧↩, A, B, D D, M, Y',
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
    theme: 'auto',
    look: 'threadwork',
    kernelLanguages: ['python'],
    accent: '#B9A4FF',
    mark: 'Z',
  },
  {
    id: 'gusto',
    name: 'Gusto',
    way: 'The shape of a large codebase',
    engine: 'workbench',
    flavor: 'java',
    keymap: 'intellij',
    tagline:
      'See the shape of a large codebase: what a change reaches, where a class comes from, how its tests run.',
    features: [
      'Run configurations: main classes, Gradle, Maven and JUnit',
      'Blueprint: the members, the uses and the tests of a class',
      'Reach: what a change of a method reaches',
      'Test lanes: each test over the last runs',
      'Quick fixes with a preview, and Find Anything',
    ],
    keys: [
      ['⇧⇧', 'Find Anything'],
      ['⌃R', 'Run'],
      ['⌘O', 'Go to Class'],
      ['⌥↩', 'Quick fix'],
      ['⌘7', 'Blueprint'],
    ],
    theme: 'auto',
    look: 'threadwork',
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
    if (d.theme !== 'auto' && !isThemeId(d.theme))
      out.push(`${d.name} has an unknown theme "${d.theme}".`);
    if (!isLook(d.look)) out.push(`${d.name} has an unknown look "${d.look}".`);
    else if (d.engine in ENGINE_GROUPS && !lookFits(d.look, familyOf(d.engine)))
      out.push(`${d.name} starts with the look "${d.look}", which is not a look of its engine.`);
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
 * well. A notebook opens in the notebook IDE; a file of the JVM (Java,
 * Kotlin, Scala, Groovy) and a build file (Maven, Gradle, sbt) open in the
 * Java IDE.
 */
export function fitOfPath(path: string): IdeId | null {
  const name = path.split('/').pop()?.toLowerCase() ?? '';
  if (isNotebook(path)) return 'zeal';
  // Java, Kotlin and its scripts (.kts, also build.gradle.kts), Scala and sbt, Groovy and
  // Gradle (build.gradle, settings.gradle). Maven has pom.xml; Gradle has gradle.properties.
  if (/\.(?:java|kt|kts|scala|sc|sbt|groovy|gradle)$/.test(name)) return 'gusto';
  if (name === 'pom.xml' || name === 'gradle.properties') return 'gusto';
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
