/**
 * The answers stay on this computer, never in git: Pulse keeps the last
 * answers of each request and place in the storage of the app (IndexedDB),
 * so "What changed since the last run" can compare them.
 *
 * - Secrets are never here: Rumi masks them in each answer before Moss gets it.
 * - A cookie that a host sets (Set-Cookie) is never kept.
 * - An answer older than 30 days goes away. "Pulse: Forget the answers of
 *   this repo" removes all the answers of a repo.
 */
import type { CheckResult } from './checks.ts';
import type { Timings } from './timing.ts';

export interface StoredAnswer {
  /** When the answer came (ms since 1970). */
  at: number;
  place: string | null;
  method: string;
  /** The address with the values of the place; the secrets are still names. */
  url: string;
  /** The host for people, for example "api.shop.dev". */
  host: string;
  status: number;
  statusText: string;
  httpVersion: string;
  headers: Array<[string, string]>;
  body?: string;
  bodyBase64?: string;
  bytes: number;
  truncated: boolean;
  timings: Timings;
  checks: CheckResult[];
}

/** How many answers Pulse keeps for each request and place. */
export const KEEP = 5;
/** A larger body is not kept: it stays in the page while it is open. */
const MAX_KEPT_BODY = 2_000_000;
/** An answer older than this goes away. */
export const KEEP_DAYS = 30;
const MAX_AGE = KEEP_DAYS * 86_400_000;

export interface AnswerStore {
  get(key: string): Promise<StoredAnswer[]>;
  put(key: string, list: StoredAnswer[]): Promise<void>;
  /** The keys of all the kept answers. */
  keys(): Promise<string[]>;
  delete(key: string): Promise<void>;
}

/** The headers that are never kept: the cookies that a host sets. */
const NOT_KEPT = /^set-cookie2?$/i;

/** The key of the answers of a request in a place. */
export const answerKey = (repoId: string, path: string, place: string | null) =>
  `${repoId}\n${path}\n${place ?? ''}`;

/** A store in memory: for the tests, and for a page with no IndexedDB. */
export function memoryStore(): AnswerStore {
  const m = new Map<string, StoredAnswer[]>();
  return {
    get: async (key) => m.get(key) ?? [],
    put: async (key, list) => {
      m.set(key, list);
    },
    keys: async () => [...m.keys()],
    delete: async (key) => {
      m.delete(key);
    },
  };
}

const DB = 'moss-pulse';
const STORE = 'answers';

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

/** The store of IndexedDB. A page that cannot open it keeps the answers in memory. */
function indexedStore(): AnswerStore {
  let db: Promise<IDBDatabase> | null = null;
  const open = () => {
    db ??= new Promise((resolve, reject) => {
      const r = indexedDB.open(DB, 1);
      r.onupgradeneeded = () => {
        if (!r.result.objectStoreNames.contains(STORE)) r.result.createObjectStore(STORE);
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    return db;
  };
  const fallback = memoryStore();
  return {
    async get(key) {
      try {
        const d = await open();
        const v = await request(d.transaction(STORE, 'readonly').objectStore(STORE).get(key));
        return Array.isArray(v) ? (v as StoredAnswer[]) : [];
      } catch {
        return fallback.get(key);
      }
    },
    async put(key, list) {
      try {
        const d = await open();
        await request(d.transaction(STORE, 'readwrite').objectStore(STORE).put(list, key));
      } catch {
        await fallback.put(key, list);
      }
    },
    async keys() {
      try {
        const d = await open();
        const keys = await request(
          d.transaction(STORE, 'readonly').objectStore(STORE).getAllKeys(),
        );
        return keys.filter((k): k is string => typeof k === 'string');
      } catch {
        return fallback.keys();
      }
    },
    async delete(key) {
      try {
        const d = await open();
        await request(d.transaction(STORE, 'readwrite').objectStore(STORE).delete(key));
      } catch {
        await fallback.delete(key);
      }
    },
  };
}

let store: AnswerStore | null = null;

function current(): AnswerStore {
  store ??= typeof indexedDB === 'undefined' ? memoryStore() : indexedStore();
  return store;
}

/** Use another store (the tests use a store in memory). */
export function setAnswerStore(s: AnswerStore): void {
  store = s;
}

const fresh = (list: readonly StoredAnswer[], now: number) =>
  list.filter((a) => typeof a?.at === 'number' && now - a.at < MAX_AGE);

/** The kept answers of a request in a place, the newest first. Answers older than 30 days go away. */
export async function keptAnswers(
  repoId: string,
  path: string,
  place: string | null,
  now = Date.now(),
): Promise<StoredAnswer[]> {
  const key = answerKey(repoId, path, place);
  const list = await current().get(key);
  const live = fresh(list, now);
  if (live.length !== list.length) {
    if (live.length === 0) await current().delete(key);
    else await current().put(key, live);
  }
  return live;
}

/** The newest kept answers of each request of a repo, by request and place (none is older than 30 days). */
export async function answersOfRepo(
  repoId: string,
  now = Date.now(),
): Promise<Array<{ path: string; answers: StoredAnswer[] }>> {
  const keys = (await current().keys()).filter((k) => k.startsWith(`${repoId}\n`));
  const all = await Promise.all(
    keys.map(async (key) => ({
      path: key.split('\n')[1] ?? '',
      answers: fresh(await current().get(key), now),
    })),
  );
  return all.filter((a) => a.path && a.answers.length > 0);
}

/** An answer as Pulse keeps it: with no cookie that the host set, and no body that is too large. */
export function keptForm(a: StoredAnswer): StoredAnswer {
  const headers = a.headers.filter(([name]) => !NOT_KEPT.test(name));
  const big = (a.body?.length ?? 0) > MAX_KEPT_BODY || (a.bodyBase64?.length ?? 0) > MAX_KEPT_BODY;
  return {
    ...a,
    headers,
    ...(big ? { body: undefined, bodyBase64: undefined } : {}),
  };
}

/** Keep an answer. The oldest goes when there are more than KEEP. */
export async function keepAnswer(repoId: string, path: string, a: StoredAnswer): Promise<void> {
  const key = answerKey(repoId, path, a.place);
  const before = fresh(await current().get(key), Date.now());
  await current().put(key, [keptForm(a), ...before].slice(0, KEEP));
}

/** Remove the answers that are older than 30 days, of each request (once when Pulse starts). */
export async function forgetOldAnswers(now = Date.now()): Promise<number> {
  let gone = 0;
  for (const key of await current().keys()) {
    const list = await current().get(key);
    const live = fresh(list, now);
    if (live.length === list.length) continue;
    gone += list.length - live.length;
    if (live.length === 0) await current().delete(key);
    else await current().put(key, live);
  }
  return gone;
}

/** Remove the kept answers of a repo, or of one request. Returns how many requests had answers. */
export async function forgetAnswers(repoId: string, path?: string): Promise<number> {
  const of = path === undefined ? `${repoId}\n` : answerKey(repoId, path, null);
  let n = 0;
  for (const key of await current().keys()) {
    if (!key.startsWith(of)) continue;
    await current().delete(key);
    n++;
  }
  return n;
}
