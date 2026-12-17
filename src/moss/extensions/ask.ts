/**
 * What your extensions show you and wait for: their messages, their lists and fields to choose from,
 * and their pages. `HostLayer.tsx` draws them, `answers.ts` fills them.
 */
import { create } from 'zustand';
import type { ExtIcon } from './host.ts';

export interface Note {
  key: string;
  repoId: string;
  /** The name of the extension. */
  ext: string | null;
  level: 'info' | 'warning' | 'error';
  text: string;
  detail: string | null;
  buttons: readonly string[];
  /** It asks in the middle of Moss, and waits. */
  modal: boolean;
  /** It goes away by itself, also with a button. */
  brief?: boolean;
  /** The place of the button, or null when you closed it. */
  answer(n: number | null): void;
}

export interface QuickItem {
  key: number;
  label: string;
  description?: string;
  detail?: string;
  picked?: boolean;
  separator?: boolean;
  always?: boolean;
  icon?: ExtIcon;
  buttons?: Array<{ tooltip?: string; icon?: ExtIcon }>;
}

/** A list or a field of an extension, as `window.cjs` tells it. */
export interface Quick {
  id: number;
  kind: 'pick' | 'input';
  ext?: string;
  title?: string;
  step?: number;
  steps?: number;
  enabled: boolean;
  busy: boolean;
  /** It stays when you click elsewhere. */
  stay: boolean;
  placeholder?: string;
  prompt?: string;
  value: string;
  buttons: Array<{ tooltip?: string; icon?: ExtIcon }>;
  items?: QuickItem[];
  many?: boolean;
  inDescription?: boolean;
  inDetail?: boolean;
  password?: boolean;
  selection?: [number, number];
  note?: { text: string; level: 'info' | 'warning' | 'error' };
}

/** The items that fit what you type, in the order of the extension. A heading shows with no text only. */
export function fitting(q: Quick, text: string): QuickItem[] {
  const items = q.items ?? [];
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return items;
  return items.filter((i) => {
    if (i.separator) return false;
    if (i.always) return true;
    const own = [i.label, q.inDescription && i.description, q.inDetail && i.detail]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return words.every((w) => own.includes(w));
  });
}

/** A page beside the editor: a page of an extension, a text that it made, or two texts to compare. */
export type Page = {
  id: string;
  repoId: string;
  title: string;
  ext: string | null;
} & (
  | { kind: 'web'; url: string }
  | { kind: 'text'; text: string; language: string }
  | { kind: 'diff'; left: string; right: string; language: string }
);

interface Asks {
  notes: readonly Note[];
  quick: { repoId: string; q: Quick } | null;
  pages: readonly Page[];
  /** The page in front, or null when the pane is closed. */
  page: string | null;
  /** The log that the output shows: an extension and one of its channels. */
  log: { repoId: string; ext: string; channel: string } | null;
}

export const useAsks = create<Asks>(() => ({
  notes: [],
  quick: null,
  pages: [],
  page: null,
  log: null,
}));

export function putNote(note: Note): void {
  useAsks.setState((s) => ({ notes: [...s.notes.filter((n) => n.key !== note.key), note] }));
}

/** Answer a note, and take it away. */
export function closeNote(key: string, n: number | null): void {
  const note = useAsks.getState().notes.find((x) => x.key === key);
  if (!note) return;
  useAsks.setState((s) => ({ notes: s.notes.filter((x) => x.key !== key) }));
  note.answer(n);
}

/** Take a note away with no answer: who asked does not wait any more. */
export function dropNote(key: string): void {
  useAsks.setState((s) => ({ notes: s.notes.filter((x) => x.key !== key) }));
}

export function putPage(page: Page, front = true): void {
  useAsks.setState((s) => {
    const at = s.pages.findIndex((p) => p.id === page.id);
    const pages = at < 0 ? [...s.pages, page] : s.pages.map((p, i) => (i === at ? page : p));
    return { pages, page: front ? page.id : s.page };
  });
}

export function dropPage(id: string): void {
  useAsks.setState((s) => {
    const at = s.pages.findIndex((p) => p.id === id);
    const pages = s.pages.filter((p) => p.id !== id);
    const next = pages[Math.max(0, at - 1)]?.id ?? null;
    return { pages, page: s.page === id ? next : s.page };
  });
}

/** Everything of a project goes: its extensions ended. */
export function dropAll(repoId: string): void {
  useAsks.setState((s) => {
    const pages = s.pages.filter((p) => p.repoId !== repoId || p.kind !== 'web');
    return {
      notes: s.notes.filter((n) => n.repoId !== repoId),
      quick: s.quick?.repoId === repoId ? null : s.quick,
      pages,
      page: pages.some((p) => p.id === s.page) ? s.page : null,
    };
  });
}
