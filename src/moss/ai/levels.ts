/**
 * Thinking follows each model: a model has the levels that its program lists, and no others.
 *
 * - "Auto" is not a level. It means that the session sends none, and the model uses its own
 *   default. A model with no levels has no thinking row, and no Ultracode.
 * - The chip of the composer shows five steps for any list: the levels of the model spread over
 *   five bars, from the lowest to the highest.
 * - The list of models: the usual model first, then the main models, then "N more models".
 */

/** One model of an assistant, as `assist.providers` lists it. */
export interface ModelInfo {
  value: string;
  name: string;
  description: string;
  /** The thinking levels of this model, from its program. Empty: none. */
  efforts: string[];
  /** The level that the program uses when none is set, when it tells. */
  defaultEffort?: string | null | undefined;
}

const LABELS: Record<string, string> = {
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra',
  max: 'Max',
};

/** The word for a level on a button: "xhigh" is Extra; a new level of a program is its own name. */
export function levelLabel(level: string): string {
  const known = LABELS[level];
  if (known) return known;
  const words = level.replace(/[-_]+/g, ' ').trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : level;
}

export interface ThinkChoice {
  /** The level sent to the kernel, or null for Auto. */
  value: string | null;
  label: string;
}

/** The buttons of the thinking row: Auto, then each level of the model. No levels: no row. */
export function thinkChoices(levels: readonly string[]): ThinkChoice[] {
  if (levels.length === 0) return [];
  return [
    { value: null, label: 'Auto' },
    ...levels.map((value): ThinkChoice => ({ value, label: levelLabel(value) })),
  ];
}

/** The model of a session in the list: a session with no model uses the usual one. */
export function modelOf(models: readonly ModelInfo[], model: string | null): ModelInfo | null {
  const value = model ?? 'default';
  return models.find((m) => m.value === value) ?? (model === null ? (models[0] ?? null) : null);
}

/** The levels of the model of a session. An unknown model has none. */
export function levelsOf(models: readonly ModelInfo[], model: string | null): string[] {
  return modelOf(models, model)?.efforts ?? [];
}

/** The place of a level in its row: 0 is Auto. A level that the model does not have is Auto. */
export function thinkIndex(levels: readonly string[], effort: string | null): number {
  const at = effort === null ? -1 : levels.indexOf(effort);
  return at + 1;
}

/** Bars of the chip when the level is Auto: a soft two. */
export const AUTO_BARS = 2;
export const BARS = 5;

/** How many of the five bars a level fills: the first level fills the first steps, the last fills all five. */
export function effortBars(effort: string | null, levels: readonly string[]): number {
  const at = effort === null ? -1 : levels.indexOf(effort);
  if (at < 0) return AUTO_BARS;
  return Math.ceil(((at + 1) * BARS) / levels.length);
}

const NOTES: Record<string, string> = {
  low: 'Low: quick answers. It uses the least of your plan.',
  medium: 'Medium: a balance of speed and depth.',
  high: 'High: deeper reasoning for harder work.',
  xhigh: 'Extra: longer reasoning for the hardest work.',
  max: 'Max: the deepest reasoning, for this session only.',
};

/** The line under the thinking row. */
export function thinkNote(model: ModelInfo | null, effort: string | null): string {
  const name = model?.name ?? 'the model';
  if (effort === null) {
    const base = model?.defaultEffort ? levelLabel(model.defaultEffort) : null;
    return base
      ? `Auto lets ${name} choose. It uses ${base}.`
      : `Auto lets ${name} choose how long to think.`;
  }
  return NOTES[effort] ?? `${levelLabel(effort)}: one of the steps that ${name} lists.`;
}

/** How many models show before "N more models". */
export const MAIN_MODELS = 3;

export interface ModelList {
  shown: ModelInfo[];
  /** The models behind "N more models". */
  more: number;
}

/**
 * The list of the chooser: the usual model first, then the main ones (the first that the program
 * lists), and the rest behind "N more models". The model of the session always shows. A list
 * that is only one longer than the main ones shows whole.
 */
export function splitModels(
  models: readonly ModelInfo[],
  selected: string | null,
  expanded: boolean,
): ModelList {
  const first = models.filter((m) => m.value === 'default');
  const ordered = [...first, ...models.filter((m) => m.value !== 'default')];
  if (expanded || ordered.length <= MAIN_MODELS + 1) return { shown: ordered, more: 0 };
  const head = ordered.slice(0, MAIN_MODELS);
  const picked = ordered.slice(MAIN_MODELS).find((m) => m.value === selected);
  const shown = picked ? [...head, picked] : head;
  return { shown, more: ordered.length - shown.length };
}

/** "8 more models", "1 more model". */
export const moreWords = (n: number): string => `${n} more ${n === 1 ? 'model' : 'models'}`;

/** What the chooser shows in place of a list of models that is empty. */
export type NoModels = 'missing' | 'signed-out' | 'none';

/** Why a list is empty: the program is not there, nobody is signed in, or it lists nothing yet. */
export function noModels(
  installed: boolean,
  signedIn: boolean,
  models: readonly ModelInfo[],
): NoModels | null {
  if (!installed) return 'missing';
  if (!signedIn) return 'signed-out';
  return models.length === 0 ? 'none' : null;
}
