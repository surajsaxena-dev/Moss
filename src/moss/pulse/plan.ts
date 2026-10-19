/**
 * The plan of a set run. Before a set runs (⇧⌘↩, "Run the set" in a page,
 * the sheet or the room), Pulse shows what it will send and sends nothing
 * until you say yes: each request in order with its method, its host (the
 * origin after the values of the place) and each secret that it names, with
 * where the secret goes (a header, the query, the path, the body).
 *
 * - The plan shows on the part of Moss where you asked for it: the request
 *   page, the sheet or the room. ↩ sends, Esc puts the plan away.
 * - A yes runs the requests of the plan with its place. A request that
 *   changed after the plan (another host, other secrets) sends nothing.
 * - The pure parts (secretPlaces, planSignature) have no state.
 */
import { create } from 'zustand';
import { type BuiltRequest, dirOf, SECRET, secretsIn } from './format.ts';
import { noteRun, surfaceNow } from './front.ts';
import { useHosts } from './net.ts';
import { readRequests, setOfPath, valuesFor } from './repo.ts';
import {
  type Expected,
  loadPlaces,
  needsConsent,
  placeOf,
  prepare,
  runSet,
  sendRequest,
  setKey,
  usePulse,
} from './run.ts';
import { loadRequests, useRequests } from './sets.ts';

/** Where a secret goes in a request. */
export type SecretPlace =
  | { kind: 'header'; name: string }
  | { kind: 'query'; name: string }
  | { kind: 'path' }
  | { kind: 'body' }
  | { kind: 'user' }
  | { kind: 'host' };

export interface PlanSecret {
  name: string;
  places: SecretPlace[];
}

export interface PlanItem {
  path: string;
  title: string;
  method: string | null;
  /** The origin after the values: "https://api.shop.dev". */
  origin: string | null;
  /** "https:" or "http:". */
  scheme: string | null;
  /** The host for people: "api.shop.dev". */
  host: string | null;
  /** The path and the query, for people: "/orders/1042". */
  rest: string | null;
  secrets: PlanSecret[];
  /** Rumi asks first: the host or a secret is new for this repo (false while the hosts are not known). */
  ask: boolean;
  /** Why the request cannot go, or null. */
  problem: string | null;
}

/** The part of Moss that shows the plan. */
export type PlanWhere = 'page' | 'sheet' | 'room';

export interface SetPlan {
  repoId: string;
  dir: string;
  /** The request that the plan came from: its page shows the plan. */
  path: string;
  where: PlanWhere;
  place: string | null;
  items: PlanItem[];
  /** The number of requests that can go. */
  ready: number;
  /** The requests changed after you saw the plan: this is the new plan. */
  changed: boolean;
  /** The plan of one request (a request that is not a GET, to a live place). */
  single: boolean;
  /** The place is live (`live = true` in its file): the card shows the coral mark. */
  live: boolean;
  /** A new number for each plan. */
  n: number;
}

// ---- Where a secret goes ------------------------------------------------------------------------

/** The places of the secrets in an address, by the position of each one. */
function addressPlaces(url: string): Array<{ name: string; place: SecretPlace }> {
  const out: Array<{ name: string; place: SecretPlace }> = [];
  const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.exec(url);
  const start = scheme ? scheme[0].length : 0;
  let end = start;
  while (end < url.length && !'/?#'.includes(url[end] as string)) end++;
  const at = url.lastIndexOf('@', end - 1);
  const user = at >= start ? at : -1;
  const q = url.indexOf('?', end);
  const hash = url.indexOf('#', end);
  const queryEnd = hash < 0 ? url.length : hash;
  for (const m of url.matchAll(SECRET)) {
    const i = m.index ?? 0;
    const name = m[1] as string;
    let place: SecretPlace;
    if (i < end) place = user >= 0 && i < user ? { kind: 'user' } : { kind: 'host' };
    else if (q >= 0 && i > q && i < queryEnd) {
      // The name of the query parameter: "token" in "?a=1&token={{secret:x}}".
      const from = Math.max(url.lastIndexOf('&', i), url.lastIndexOf('?', i)) + 1;
      const part = url.slice(from, i);
      const eq = part.indexOf('=');
      place = { kind: 'query', name: eq >= 0 ? part.slice(0, eq) : '' };
    } else place = { kind: 'path' };
    out.push({ name, place });
  }
  return out;
}

const sameplace = (a: SecretPlace, b: SecretPlace) =>
  a.kind === b.kind &&
  (a.kind !== 'header' || (b.kind === 'header' && a.name.toLowerCase() === b.name.toLowerCase())) &&
  (a.kind !== 'query' || (b.kind === 'query' && a.name === b.name));

/** Each secret of a request, in the order of the request, with where it goes. */
export function secretPlaces(
  request: Pick<BuiltRequest, 'url' | 'headers' | 'body'>,
): PlanSecret[] {
  const found: Array<{ name: string; place: SecretPlace }> = [...addressPlaces(request.url)];
  for (const [name, value] of request.headers)
    for (const m of value.matchAll(SECRET))
      found.push({ name: m[1] as string, place: { kind: 'header', name } });
  if (request.body)
    for (const m of request.body.matchAll(SECRET))
      found.push({ name: m[1] as string, place: { kind: 'body' } });
  const out: PlanSecret[] = [];
  for (const f of found) {
    let s = out.find((x) => x.name === f.name);
    if (!s) {
      s = { name: f.name, places: [] };
      out.push(s);
    }
    if (!s.places.some((p) => sameplace(p, f.place))) s.places.push(f.place);
  }
  return out;
}

/** Where a secret goes, for people: "the header Authorization", "the query token", "the body". */
export function placeText(p: SecretPlace): string {
  switch (p.kind) {
    case 'header':
      return `the header ${p.name}`;
    case 'query':
      return p.name ? `the query ${p.name}` : 'the query';
    case 'path':
      return 'the path';
    case 'body':
      return 'the body';
    case 'user':
      return 'the user part';
    case 'host':
      return 'the host';
  }
}

/** "in the header Authorization and the body". */
export function placesText(places: readonly SecretPlace[]): string {
  const words = places.map(placeText);
  if (words.length <= 1) return `in ${words[0] ?? 'the request'}`;
  return `in ${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

/** What a plan sends, as one text: two plans with the same text send the same. */
export function planSignature(p: Pick<SetPlan, 'place' | 'items'>): string {
  return [
    p.place ?? '',
    ...p.items.map((i) =>
      [
        i.path,
        i.method ?? '',
        i.origin ?? '',
        i.problem ?? '',
        ...i.secrets.map((s) => `${s.name}=${s.places.map(placeText).join('+')}`),
      ].join('|'),
    ),
  ].join('\n');
}

/** The host and the secrets that each request of a plan must still have when it goes. */
export function expectedOf(p: SetPlan): Map<string, Expected> {
  const out = new Map<string, Expected>();
  for (const i of p.items)
    if (i.origin) out.set(i.path, { origin: i.origin, secrets: i.secrets.map((s) => s.name) });
  return out;
}

// ---- The plan of a set ------------------------------------------------------------------------------

/** The plan of the set of a request: each of its requests with the values of the place. */
export async function makePlan(
  repoId: string,
  path: string,
  where: PlanWhere,
  fixed?: string | null,
  single = false,
): Promise<SetPlan | null> {
  if (!usePulse.getState().places[repoId]) await loadPlaces(repoId).catch(() => []);
  // The place in front, or the place of a plan that shows already.
  const place = fixed !== undefined ? fixed : placeOf(repoId);
  const repo = useRequests.getState().repos[repoId] ?? (await loadRequests(repoId));
  const set = setOfPath(repo.sets, path);
  if (!set) return null;
  const infos = await readRequests(repoId, single ? [path] : set.files);
  const { values: placeValues } = await valuesFor(repoId, path, place).catch(() => ({
    values: new Map<string, string>(),
  }));
  const known = useHosts.getState().hosts !== null;
  const items = await Promise.all(
    infos.map(async (info): Promise<PlanItem> => {
      const base = {
        path: info.path,
        title: info.title,
        method: info.doc.method,
        origin: null,
        scheme: null,
        host: null,
        rest: null,
        ask: false,
      };
      let prep: Awaited<ReturnType<typeof prepare>>;
      try {
        prep = await prepare(repoId, info.path, place);
      } catch (error) {
        prep = { ok: false, problem: (error as Error).message };
      }
      if (!prep.ok) {
        const doc = info.doc;
        const names = secretsIn(doc.url, ...doc.headers.map((h) => h.value), doc.body);
        return {
          ...base,
          secrets: names.map((name) => ({ name, places: [] })),
          problem: prep.problem,
        };
      }
      const r = prep.request;
      const url = new URL(r.url);
      return {
        ...base,
        method: r.method,
        origin: r.origin,
        scheme: url.protocol,
        host: r.host,
        rest: r.url.slice(r.origin.length) || '/',
        secrets: secretPlaces(r),
        ask: known && needsConsent(repoId, r),
        problem: null,
      };
    }),
  );
  return {
    repoId,
    dir: set.dir,
    path,
    where,
    place,
    items,
    ready: items.filter((i) => i.problem === null).length,
    changed: false,
    single,
    live: placeValues.get('live')?.trim().toLowerCase() === 'true',
    n: ++counter,
  };
}

let counter = 0;

interface PlanStore {
  plan: SetPlan | null;
  /** The number of plan cards on the screen now: ↩ and Esc act only on a plan that shows. */
  shown: number;
  /** A plan is being read (a second ⇧⌘↩ waits for it). */
  busy: boolean;
}

export const usePlan = create<PlanStore>(() => ({ plan: null, shown: 0, busy: false }));

/** Show the plan of the set of a request (where you asked for it). Nothing is sent. */
export async function openPlan(
  repoId: string,
  path: string,
  where: PlanWhere = surfaceNow(),
): Promise<SetPlan | null> {
  const now = usePlan.getState();
  if (now.busy) return null;
  // The plan of this set shows already: it stays as it is.
  if (now.plan && now.plan.repoId === repoId && now.plan.dir === dirOf(path)) return now.plan;
  if (usePulse.getState().sets[setKey(repoId, dirOf(path))]?.running) return null;
  usePlan.setState({ busy: true });
  try {
    const plan = await makePlan(repoId, path, where);
    usePlan.setState({ plan });
    return plan;
  } finally {
    usePlan.setState({ busy: false });
  }
}

/**
 * Show the plan of one request: a request that is not a GET, to a live
 * place, always asks first, even alone. Return sends, as in a plan of a set.
 */
export async function openRequestPlan(
  repoId: string,
  path: string,
  where: PlanWhere = surfaceNow(),
): Promise<SetPlan | null> {
  if (usePlan.getState().busy) return null;
  usePlan.setState({ busy: true });
  try {
    const plan = await makePlan(repoId, path, where, undefined, true);
    usePlan.setState({ plan });
    return plan;
  } finally {
    usePlan.setState({ busy: false });
  }
}

/** Put the plan away: nothing is sent. */
export function cancelPlan(): void {
  usePlan.setState({ plan: null });
}

/**
 * Yes to the plan: the set runs with the place of the plan. When the
 * requests changed since you saw the plan, the new plan shows instead, and
 * nothing is sent.
 */
export async function confirmPlan(): Promise<'ran' | 'changed' | 'none'> {
  const { plan, busy } = usePlan.getState();
  if (!plan || busy || plan.ready === 0) return 'none';
  usePlan.setState({ busy: true });
  let again: SetPlan | null;
  try {
    again = await makePlan(plan.repoId, plan.path, plan.where, plan.place, plan.single);
  } finally {
    usePlan.setState({ busy: false });
  }
  if (usePlan.getState().plan !== plan) return 'none';
  if (!again || planSignature(again) !== planSignature(plan)) {
    usePlan.setState({ plan: again ? { ...again, changed: true } : null });
    return 'changed';
  }
  usePlan.setState({ plan: null });
  if (plan.single) {
    const expect = expectedOf(plan).get(plan.path);
    noteRun(plan.repoId, plan.path, 'send');
    void sendRequest(plan.repoId, plan.path, { place: plan.place, ...(expect ? { expect } : {}) });
    return 'ran';
  }
  noteRun(plan.repoId, plan.path, 'set');
  void runSet(
    plan.repoId,
    plan.dir,
    plan.items.map((i) => i.path),
    { place: plan.place, expect: expectedOf(plan) },
  );
  return 'ran';
}

/** The place of the repo changed while its plan shows: the plan follows it. */
usePulse.subscribe((s, b) => {
  const plan = usePlan.getState().plan;
  if (!plan || s.place[plan.repoId] === b.place[plan.repoId]) return;
  // The places of the repo are read again: no choice yet.
  if (!(plan.repoId in s.place)) return;
  const place = s.place[plan.repoId] ?? null;
  if (place === plan.place) return;
  void makePlan(plan.repoId, plan.path, plan.where, place, plan.single).then((next) => {
    if (usePlan.getState().plan === plan) usePlan.setState({ plan: next });
  });
});

/** A plan that shows now (its card is on the screen), or null. */
export function shownPlan(): SetPlan | null {
  const s = usePlan.getState();
  return s.plan && s.shown > 0 ? s.plan : null;
}
