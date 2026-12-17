/**
 * The state of the extension store (Store.tsx): where you are in it, what the gallery answered, and
 * the question to your assistant.
 *
 * The gallery gets only your words and the kind that you open. Nothing about a project goes to it.
 */
import { KernelCallError, kernel } from '@engine';
import { create } from 'zustand';
import { installExtension, useExtensions } from './installed.ts';
import {
  type Card,
  type Details,
  isOfKind,
  kindOf,
  type SortId,
  sameId,
  worksIn,
} from './model.ts';

export type Place =
  | { at: 'discover' }
  | { at: 'installed' }
  | { at: 'kind'; kind: string }
  | { at: 'search' }
  | { at: 'ask' };

export interface Found {
  state: 'loading' | 'ready' | 'failed';
  cards: readonly Card[];
  /** How far the list of the gallery is read: it has cards that the store leaves out. */
  read: number;
  total: number;
  error: string | null;
}

/** What your assistant proposed, with the extensions that the gallery really has. */
export interface Ask {
  words: string;
  state: 'asking' | 'ready' | 'failed';
  say: string;
  search: readonly string[];
  picks: ReadonlyArray<{ card: Details; why: string }>;
  /** True when a failure is a missing assistant: the store offers to connect one. */
  connect: boolean;
  /** The names that the assistant gave and that the gallery does not have. */
  missing: number;
}

interface StoreUi {
  open: boolean;
  place: Place;
  query: string;
  sort: SortId;
  /** The extension of the page, or null for a list. */
  detail: string | null;
  found: Readonly<Record<string, Found>>;
  details: Readonly<Record<string, Details | { error: string }>>;
  /** The pictures of the cards, by their address. An empty text: there is none. */
  icons: Readonly<Record<string, string>>;
  ask: Ask | null;
}

export const useStore = create<StoreUi>(() => ({
  open: false,
  place: { at: 'discover' },
  query: '',
  sort: 'downloadCount',
  detail: null,
  found: {},
  details: {},
  icons: {},
  ask: null,
}));

export function openStore(to: { place?: Place; detail?: string } = {}): void {
  useStore.setState((s) => ({
    open: true,
    place: to.place ?? s.place,
    detail: to.detail ?? null,
    query: to.place ? '' : s.query,
  }));
}

export function closeStore(): void {
  useStore.setState({ open: false, detail: null });
}

export function go(place: Place): void {
  useStore.setState({
    place,
    detail: null,
    query: '',
    sort: place.at === 'search' ? 'relevance' : 'downloadCount',
  });
}

export const showDetail = (id: string | null): void => useStore.setState({ detail: id });

const wordsOf = (e: unknown): string =>
  e instanceof KernelCallError || e instanceof Error ? e.message : 'The gallery did not answer.';

// ---- Lists ------------------------------------------------------------------------------------------

export interface Question {
  query: string;
  kind: string | null;
  sort: SortId;
}

export const keyOf = (q: Question): string => `${q.sort}|${q.kind ?? ''}|${q.query}`;

/** Ask the gallery for a list, or for more of it. The answers stay until you close Moss. */
export async function fetchList(q: Question, more = false): Promise<void> {
  const key = keyOf(q);
  const before = useStore.getState().found[key];
  if (before?.state === 'loading' || (before?.state === 'ready' && !more)) return;
  const cards = more ? (before?.cards ?? []) : [];
  const put = (f: Found) => useStore.setState((s) => ({ found: { ...s.found, [key]: f } }));
  const read = more ? (before?.read ?? 0) : 0;
  put({ state: 'loading', cards, read, total: before?.total ?? 0, error: null });
  const kind = q.kind ? kindOf(q.kind) : undefined;
  const words = [q.query, q.query ? '' : kind?.query].filter(Boolean).join(' ');
  try {
    const r = await kernel.call<{ extensions: Card[]; total: number }>(
      'ext.search',
      {
        query: words,
        sort: q.sort,
        offset: read,
        ...(kind?.category ? { category: kind.category } : {}),
      },
      40_000,
    );
    const fresh = r.extensions.filter(
      (c) => isOfKind(kind, c) && !cards.some((x) => sameId(x.id, c.id)),
    );
    put({
      state: 'ready',
      cards: [...cards, ...fresh],
      read: read + r.extensions.length,
      total: r.total,
      error: null,
    });
  } catch (e) {
    put({ state: 'failed', cards, read, total: 0, error: wordsOf(e) });
  }
}

export async function fetchDetails(id: string): Promise<Details | null> {
  const key = id.toLowerCase();
  const have = useStore.getState().details[key];
  if (have && !('error' in have)) return have;
  try {
    const d = await kernel.call<Details>('ext.details', { id }, 40_000);
    useStore.setState((s) => ({ details: { ...s.details, [key]: d } }));
    return d;
  } catch (e) {
    useStore.setState((s) => ({ details: { ...s.details, [key]: { error: wordsOf(e) } } }));
    return null;
  }
}

/**
 * Get an extension from its card. Its page opens in place of the install when nothing of it works in
 * Moss, or when the gallery does not tell: the page says why.
 */
export async function getFromCard(id: string): Promise<void> {
  const d = await fetchDetails(id);
  if (d?.parts && d.forThisMac && worksIn(d.parts)) void installExtension(id);
  else showDetail(id);
}

// ---- Pictures --------------------------------------------------------------------------------------------

const asked = new Set<string>();

/** Get the picture of a card through Enigma: the page itself loads nothing from the network. */
export function wantIcon(url: string): void {
  if (asked.has(url)) return;
  asked.add(url);
  kernel.call<{ data: string | null }>('ext.icon', { url }, 40_000).then(
    (r) => useStore.setState((s) => ({ icons: { ...s.icons, [url]: r.data ?? '' } })),
    // The next card that needs it asks again.
    () => asked.delete(url),
  );
}

// ---- The assistant -----------------------------------------------------------------------------------------

/**
 * Ask your assistant for extensions. It gets your words and the ids that you have. Each name that it
 * gives is looked up in the gallery: one that is not there does not show. You press Get yourself.
 */
export async function askAssistant(words: string): Promise<void> {
  const text = words.trim();
  if (!text) return;
  const start: Ask = {
    words: text,
    state: 'asking',
    say: '',
    search: [],
    picks: [],
    connect: false,
    missing: 0,
  };
  useStore.setState({ place: { at: 'ask' }, detail: null, query: text, ask: start });
  const mine = () =>
    useStore.getState().ask?.words === text && useStore.getState().ask?.state === 'asking';
  try {
    const have = useExtensions.getState().list.map((e) => e.id);
    const r = await kernel.call<{
      picks: Array<{ id: string; why: string }>;
      search: string[];
      say: string;
    }>('assist.find', { words: text, have }, 120_000);
    const found = await Promise.all(
      r.picks.map(async (p) => {
        const card = await fetchDetails(p.id);
        return card && !card.deprecated ? { card, why: p.why } : null;
      }),
    );
    if (!mine()) return;
    const picks = found.filter((p) => p !== null);
    useStore.setState({
      ask: {
        ...start,
        state: 'ready',
        say: r.say,
        search: r.search,
        picks,
        missing: r.picks.length - picks.length,
      },
    });
  } catch (e) {
    if (!mine()) return;
    if (e instanceof KernelCallError && e.code === 'E_CANCELLED') {
      useStore.setState({ ask: null, place: { at: 'discover' } });
      return;
    }
    const connect = e instanceof KernelCallError && e.details?.connect === true;
    useStore.setState({ ask: { ...start, state: 'failed', say: wordsOf(e), connect } });
  }
}

export function stopAsking(): void {
  useStore.setState({ ask: null, place: { at: 'discover' }, query: '' });
  void kernel.call('assist.findStop', {}).catch(() => {});
}
