/**
 * The params of Moss: what to open (an IDE, a room, a file and its place).
 *
 * - The Rumi desktop gives the params of the window: the "context" message
 *   when the app starts, and a "params" message when Rumi opens Moss again,
 *   for example for a file of the Files app. The desktop keeps the params of
 *   the window itself, so its message replaces the params of Moss.
 * - Moss opens things in itself too (a path in a terminal, a task that
 *   ends). Such params merge into the params of now, as a new open of the
 *   window did in the desktop.
 * - Give "n" a new value with ide or room: then the IDE opens again.
 * - "change": a change that Claude suggests for the file (the Ask app of
 *   Rumi). Moss puts it into the file first, as an unsaved edit, and then it
 *   opens the file (suggest.ts).
 */
import { create } from 'zustand';

/** The params that Moss reads (moss/Moss.tsx and suggest.ts). */
export const PARAM_KEYS = [
  'ide',
  'room',
  'repoId',
  'path',
  'line',
  'column',
  'n',
  'change',
] as const;

export type ParamKey = (typeof PARAM_KEYS)[number];

/** The longest value of a param. A change can hold the text of a whole file. */
const MAX_VALUE: Record<ParamKey, number> = {
  ide: 64,
  room: 64,
  repoId: 64,
  path: 4096,
  line: 16,
  column: 16,
  n: 32,
  change: 4 * 1024 * 1024,
};

/** A change for a file that waits for the link to the kernel. */
export interface PendingChange {
  /** The request: the same request comes again after a reload of the page. */
  key: string;
  repoId: string;
  /** The change as JSON: { path, isNew, edits: [{ old, new }] }. */
  text: string;
}

interface ParamStore {
  /** The params by name (PARAM_KEYS), as text, with no "change". */
  params: Record<string, string>;
  change: PendingChange | null;
}

export const useParams = create<ParamStore>(() => ({ params: {}, change: null }));

/** Only the known params, as text. Other values stay out. */
export function cleanParams(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'object') return out;
  const values = raw as Record<string, unknown>;
  for (const key of PARAM_KEYS) {
    const v = values[key];
    if (typeof v === 'string' && v.length <= MAX_VALUE[key]) out[key] = v;
    else if (typeof v === 'number' && Number.isFinite(v)) out[key] = String(v);
  }
  return out;
}

/** The params of the window, from the desktop: they replace the params of now. */
export function setParams(raw: unknown): void {
  const { change, ...params } = cleanParams(raw);
  if (change && params.repoId) {
    const key = `${params.repoId}:${params.path ?? ''}:${params.n ?? ''}:${change.length}`;
    if (!wasApplied(key)) {
      // The file opens after the change is in it, as it did in the desktop of Rumi.
      const { path: _path, line: _line, column: _column, ...rest } = params;
      useParams.setState({ params: rest, change: { key, repoId: params.repoId, text: change } });
      return;
    }
  }
  useParams.setState({ params });
}

/** Open an IDE, a room or a file in Moss. */
export function openMoss(params: Record<string, unknown>): void {
  const { change: _change, ...next } = cleanParams(params);
  useParams.setState((s) => ({ params: { ...s.params, ...next } }));
}

// The changes that this page put into files. A reload of the page gets the
// same params again, so the keys stay in the session storage of the frame.
const APPLIED_KEY = 'moss.changes';
const applied = new Set<string>();

function readApplied(): string[] {
  try {
    const v = JSON.parse(sessionStorage.getItem(APPLIED_KEY) ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function wasApplied(key: string): boolean {
  return applied.has(key) || readApplied().includes(key);
}

export function markApplied(key: string): void {
  applied.add(key);
  try {
    const keep = [...readApplied().filter((k) => k !== key), key].slice(-20);
    sessionStorage.setItem(APPLIED_KEY, JSON.stringify(keep));
  } catch {
    // Without storage, the set of this page still holds the key.
  }
}
