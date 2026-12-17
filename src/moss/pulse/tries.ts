/**
 * The tries of a request: each send, kept on this computer with the request
 * as it went and the short facts of its answer, so no variant gets lost and
 * Stats can draw the time of the last sends. The first try of a request (or
 * the cURL that you pasted for it) is the original: it stays pinned until
 * you unpin it. Other tries go away after 30 days; a request keeps at most
 * 200. Tries never go into the repo.
 *
 * - The request of a try holds no secret value: the names stay
 *   ({{secret:name}}), as Pulse sends them to Rumi.
 * - The pure parts (triesDiff, triesStats, keepTry) have no state; the store
 *   keeps the tries in IndexedDB and in memory for the page.
 */
import { useEffect } from 'react';
import { create } from 'zustand';

export interface Try {
  id: string;
  /** When it went (ms since 1970). */
  at: number;
  place: string | null;
  method: string;
  /** The address with the values; the secrets are still names. */
  url: string;
  headers: Array<[string, string]>;
  /** The body as it went (at most 64 KB kept). */
  body: string | null;
  /** The answer: its status (0 when nothing came), its time and its size. */
  status: number;
  ms: number;
  bytes: number;
  /** The checks and the tests that passed, of all of them. */
  passed: number;
  of: number;
  /** The original of the request: it stays pinned. */
  pin?: boolean;
  /** Where the original came from: "paste" for a pasted cURL. */
  from?: 'paste' | 'send';
  /** Why nothing came, when status is 0. */
  problem?: string;
}

export const KEEP_TRIES = 200;
export const TRY_DAYS = 30;
const MAX_AGE = TRY_DAYS * 86_400_000;
const MAX_BODY = 64 * 1024;

/** The tries of a request, newest last, after a new one: the pin stays, old and extra ones go. */
export function keepTry(list: readonly Try[], t: Try, now = Date.now()): Try[] {
  const kept = [
    ...list,
    { ...t, body: t.body && t.body.length > MAX_BODY ? t.body.slice(0, MAX_BODY) : t.body },
  ];
  if (!kept.some((x) => x.pin)) (kept[0] as Try).pin = true;
  const live = kept.filter((x) => x.pin || now - x.at < MAX_AGE);
  while (live.length > KEEP_TRIES) {
    const i = live.findIndex((x) => !x.pin);
    if (i < 0) break;
    live.splice(i, 1);
  }
  return live;
}

function queryOf(url: string): Map<string, string> {
  const out = new Map<string, string>();
  const q = url.indexOf('?');
  if (q < 0) return out;
  for (const part of url.slice(q + 1).split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const k = decodeSafe(eq < 0 ? part : part.slice(0, eq));
    out.set(k, eq < 0 ? '' : decodeSafe(part.slice(eq + 1)));
  }
  return out;
}

function decodeSafe(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
}

function jsonKeys(body: string | null): Map<string, string> | null {
  if (!body) return null;
  try {
    const v = JSON.parse(body) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    return new Map(
      Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, JSON.stringify(x)]),
    );
  } catch {
    return null;
  }
}

/**
 * What a try changed from another one, in short chips: "limit 10 → 500",
 * "+ status=succeeded", "− expand", "POST", "body.amount 4200 → 0",
 * "+ header X-Id". At most `max` chips; the rest count as "+3 more".
 */
export function triesDiff(base: Try, t: Try, max = 4): string[] {
  const out: string[] = [];
  if (base.method !== t.method) out.push(t.method);
  const pathOf = (u: string) => u.split('?')[0] ?? u;
  if (pathOf(base.url) !== pathOf(t.url))
    out.push(`path ${pathOf(t.url).replace(/^https?:\/\/[^/]+/, '')}`);
  const a = queryOf(base.url);
  const b = queryOf(t.url);
  for (const [k, v] of b) {
    if (!a.has(k)) out.push(`+ ${k}=${v}`);
    else if (a.get(k) !== v) out.push(`${k} ${a.get(k)} → ${v}`);
  }
  for (const k of a.keys()) if (!b.has(k)) out.push(`− ${k}`);
  const ha = new Map(base.headers.map(([n, v]) => [n.toLowerCase(), v]));
  const hb = new Map(t.headers.map(([n, v]) => [n.toLowerCase(), v]));
  for (const [k, v] of hb)
    if (!ha.has(k)) out.push(`+ header ${k}`);
    else if (ha.get(k) !== v) out.push(`header ${k} changed`);
  for (const k of ha.keys()) if (!hb.has(k)) out.push(`− header ${k}`);
  const ja = jsonKeys(base.body);
  const jb = jsonKeys(t.body);
  if (ja && jb) {
    for (const [k, v] of jb) {
      if (!ja.has(k)) out.push(`+ ${k} ${v}`);
      else if (ja.get(k) !== v) out.push(`${k} ${ja.get(k)} → ${v}`);
    }
    for (const k of ja.keys()) if (!jb.has(k)) out.push(`− ${k}`);
  } else if ((base.body ?? '') !== (t.body ?? '')) out.push('body changed');
  if (out.length > max) return [...out.slice(0, max), `+${out.length - max} more`];
  return out;
}

/** The stats of the last sends: their times, the share that passed, the status codes and sizes. */
export function triesStats(list: readonly Try[], last = 30) {
  const sent = list.filter((t) => t.status > 0).slice(-last);
  const times = sent.map((t) => t.ms);
  const sorted = [...times].sort((x, y) => x - y);
  const rank = (p: number) =>
    sorted.length
      ? (sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] as number)
      : 0;
  const codes = new Map<number, number>();
  for (const t of sent) codes.set(t.status, (codes.get(t.status) ?? 0) + 1);
  const slowest = sent.reduce<Try | null>((m, t) => (!m || t.ms > m.ms ? t : m), null);
  const sizes = sent.map((t) => t.bytes);
  return {
    n: sent.length,
    times,
    p50: rank(50),
    p95: rank(95),
    slowest,
    passed: sent.filter((t) => t.of === 0 || t.passed === t.of).length,
    codes: [...codes.entries()].sort((x, y) => y[1] - x[1]),
    size: sizes.length ? Math.round(sizes.reduce((s, x) => s + x, 0) / sizes.length) : 0,
    sizeMin: sizes.length ? Math.min(...sizes) : 0,
    sizeMax: sizes.length ? Math.max(...sizes) : 0,
  };
}

// ---- The store ------------------------------------------------------------------------------------

export const tryKey = (repoId: string, path: string) => `${repoId}\n${path}`;

interface TriesStore {
  byKey: Record<string, Try[]>;
}

export const useTries = create<TriesStore>(() => ({ byKey: {} }));

const DB = 'moss-pulse-tries';
const STORE = 'tries';
let db: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  db ??= new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => {
      if (!r.result.objectStoreNames.contains(STORE)) r.result.createObjectStore(STORE);
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return db;
}

function idb<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function readTries(key: string): Promise<Try[]> {
  if (typeof indexedDB === 'undefined') return [];
  try {
    const d = await open();
    const v = await idb(d.transaction(STORE, 'readonly').objectStore(STORE).get(key));
    return Array.isArray(v) ? (v as Try[]) : [];
  } catch {
    return [];
  }
}

async function writeTries(key: string, list: Try[]): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  try {
    const d = await open();
    await idb(d.transaction(STORE, 'readwrite').objectStore(STORE).put(list, key));
  } catch {
    // The page keeps them in memory.
  }
}

const loaded = new Set<string>();

/** Load the tries of a request (once). */
export async function loadTries(repoId: string, path: string): Promise<Try[]> {
  const key = tryKey(repoId, path);
  if (loaded.has(key)) return useTries.getState().byKey[key] ?? [];
  loaded.add(key);
  const list = await readTries(key);
  useTries.setState((s) => ({ byKey: { ...s.byKey, [key]: [...list, ...(s.byKey[key] ?? [])] } }));
  return useTries.getState().byKey[key] ?? [];
}

let n = 0;

/** Keep one try of a request. */
export async function addTry(repoId: string, path: string, t: Omit<Try, 'id'>): Promise<Try> {
  await loadTries(repoId, path);
  const key = tryKey(repoId, path);
  const full: Try = { ...t, id: `t${Date.now().toString(36)}${(++n).toString(36)}` };
  const list = keepTry(useTries.getState().byKey[key] ?? [], full);
  useTries.setState((s) => ({ byKey: { ...s.byKey, [key]: list } }));
  await writeTries(key, list);
  return full;
}

/** Pin a try as the original (the one before loses its pin), or unpin it. */
export async function pinTry(
  repoId: string,
  path: string,
  id: string,
  pin: boolean,
): Promise<void> {
  const key = tryKey(repoId, path);
  const list = (useTries.getState().byKey[key] ?? []).map((t) => ({
    ...t,
    pin: pin ? t.id === id : t.id === id ? false : t.pin,
  }));
  useTries.setState((s) => ({ byKey: { ...s.byKey, [key]: list } }));
  await writeTries(key, list);
}

/** Forget the tries of a request. */
export async function forgetTries(repoId: string, path: string): Promise<void> {
  const key = tryKey(repoId, path);
  useTries.setState((s) => ({ byKey: { ...s.byKey, [key]: [] } }));
  await writeTries(key, []);
}

/** The tries of a request for a component (loaded on first use). */
export function useTriesOf(repoId: string, path: string): Try[] {
  const key = tryKey(repoId, path);
  const list = useTries((s) => s.byKey[key]);
  useEffect(() => {
    void loadTries(repoId, path);
  }, [repoId, path]);
  return list ?? EMPTY;
}

const EMPTY: Try[] = [];
