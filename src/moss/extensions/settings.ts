/** The settings of an extension, as its page in the store shows them. */

/** A setting as Enigma reads it from the manifest (data.rs). */
export interface Setting {
  key: string;
  type: string;
  /** The values to choose from, when there is a fixed list. */
  values: string[] | null;
  about: string;
  first: unknown;
  /** Your value, or null. */
  value: unknown;
}

export type Field = 'switch' | 'choice' | 'number' | 'text' | 'json';

export function fieldOf(s: Setting): Field {
  if (s.values?.length) return 'choice';
  if (s.type === 'boolean') return 'switch';
  if (s.type === 'number' || s.type === 'integer') return 'number';
  if (s.type === 'string') return 'text';
  return 'json';
}

export const current = (s: Setting): unknown => s.value ?? s.first ?? null;

/** What the field shows for a value. */
export function shown(s: Setting): string {
  const v = current(s);
  if (v === null || v === undefined) return '';
  return fieldOf(s) === 'json' ? JSON.stringify(v) : String(v);
}

/** The value of a field. `undefined`: the text has no value, so nothing is saved. `null`: the first value again. */
export function parsed(s: Setting, text: string): unknown {
  const t = text.trim();
  const kind = fieldOf(s);
  if (kind === 'text' || kind === 'choice') return text === String(s.first ?? '') ? null : text;
  if (t === '') return null;
  if (kind === 'number') {
    const n = Number(t);
    return Number.isFinite(n) && (s.type !== 'integer' || Number.isInteger(n)) ? n : undefined;
  }
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

/** "prettier.useTabs" is "Use tabs". */
export function nameOf(key: string): string {
  const last = key.split('.').slice(1).join(' ') || key;
  const words = last
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The words of a setting with no marks of Markdown and no "#setting#". */
export function aboutOf(text: string): string {
  return text
    .replace(/`?#([\w.-]+)#`?/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*`]/g, '')
    .split(/\n\s*\n/)[0]
    ?.replace(/\s+/g, ' ')
    .trim() as string;
}

/** The settings that fit what you type. */
export function found(list: readonly Setting[], text: string): Setting[] {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  return list.filter((s) => {
    const own = `${s.key} ${nameOf(s.key)} ${s.about}`.toLowerCase();
    return words.every((w) => own.includes(w));
  });
}
