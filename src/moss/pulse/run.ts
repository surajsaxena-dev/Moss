/**
 * The runs of Pulse: send one request, or run a set (a folder of requests,
 * in the order of their file names), with its checks, and keep each answer
 * on this computer to show what changed since the last run.
 *
 * - The values come from the place in front (a `<place>.values` file); the
 *   secrets stay names: Rumi puts in their values, only for a host that the
 *   person allowed with that secret in this repo.
 * - A host that is new for the repo: Rumi asks the person in a dialog of the
 *   system (net.allow), then Pulse sends again, once. "No" sends nothing.
 * - A set runs only after the person says yes to its plan (plan.ts). Its
 *   place is fixed when it starts. It stops at the first "no" in a dialog of
 *   Rumi, and at the first failure of a request that names a secret.
 * - The state of each request and set is in a store, for the request page,
 *   the sheet and the room.
 */
import { create } from 'zustand';
import { keepAnswer, keptAnswers, type StoredAnswer } from './answers.ts';
import { type CheckResult, passedOf, runChecks } from './checks.ts';
import {
  type BuiltRequest,
  bodyFileOf,
  buildRequest,
  parseRequest,
  placesIn,
  type RequestDoc,
  secretsIn,
  sentFile,
  titleOf,
} from './format.ts';
import { type DiffMarks, jsonDiff, noChange, nodeCount, parseJson } from './json.ts';
import {
  allowedHost,
  type BodyPiece,
  fileAllow,
  type NetAnswer,
  netAllow,
  netSend,
  problemOf,
  problemText,
  useHosts,
  WORDS,
} from './net.ts';
import {
  cookieHeader,
  DEFAULT_REDIRECTS,
  headersForHop,
  keepCookies,
  keepRunValues,
  keptToken,
  layeredValues,
  multipartBody,
  patchedRequest,
  proposeSaves,
  redirectOf,
  retryable,
  scriptSources,
  testsAsChecks,
  tokenFor,
  valuesForScripts,
  withInheritedAuth,
} from './pipeline.ts';
import { placePaths, readRequests, textOf } from './repo.ts';
import {
  keepScriptResult,
  runScripts,
  runValuesOf,
  type ScriptResult,
  type ScriptSign,
  scriptErrorText,
} from './scripts.ts';
import { addTry } from './tries.ts';

/** The state of a request now. */
export type Phase =
  /** Nothing is out. A kept answer can show. */
  | 'idle'
  /** The dialog of Rumi is open: "Waiting for your answer in the Rumi dialog". */
  | 'waiting'
  /** The request is out. */
  | 'sending'
  /** The answer came. */
  | 'done'
  /** The person said no to the host: nothing was sent. */
  | 'no'
  /** It could not go: a line tells why. */
  | 'failed';

/** One answer of a request, with the answer before it. */
export interface Shot {
  /** A new number for each answer: the motion of a new answer plays once. */
  n: number;
  answer: StoredAnswer;
  /** The answer before it, of the same place (for "What changed"), or null. */
  prev: StoredAnswer | null;
  /** True for an answer that came now; false for a kept answer of an earlier run. */
  fresh: boolean;
}

export interface RequestRun {
  phase: Phase;
  /** The words of a problem, or of "no". */
  text: string | null;
  /** The host of the request, for people. */
  host: string | null;
  shot: Shot | null;
}

/** The state of a request of a set run. "skip": the set stopped before it, nothing was sent. */
export type ItemState = 'wait' | 'out' | 'ok' | 'bad' | 'no' | 'failed' | 'skip';

export interface SetItem {
  path: string;
  title: string;
  method: string | null;
  state: ItemState;
  shot: Shot | null;
  text: string | null;
  passed: number;
  of: number;
}

export interface SetRun {
  repoId: string;
  dir: string;
  place: string | null;
  at: number;
  running: boolean;
  items: SetItem[];
  passed: number;
  of: number;
  /** The time of all its requests, in ms. */
  ms: number;
  /** Why the set stopped before its end ("The set stopped: …"), or null. */
  stopped: string | null;
}

interface PulseStore {
  runs: Record<string, RequestRun>;
  sets: Record<string, SetRun>;
  /** The places of each repo (from its .values files), "local" first. */
  places: Record<string, string[]>;
  /** The place in front of each repo. */
  place: Record<string, string | null>;
}

export const usePulse = create<PulseStore>(() => ({ runs: {}, sets: {}, places: {}, place: {} }));

/** No places yet: one list for each selector, so a selector gives the same value each time. */
export const NO_PLACES: readonly string[] = Object.freeze([]) as readonly string[];

export const runKey = (repoId: string, path: string) => `${repoId}:${path}`;
export const setKey = (repoId: string, dir: string) => `${repoId}:${dir}`;

const IDLE: RequestRun = { phase: 'idle', text: null, host: null, shot: null };

export function runOf(repoId: string, path: string): RequestRun {
  return usePulse.getState().runs[runKey(repoId, path)] ?? IDLE;
}

function patchRun(key: string, patch: Partial<RequestRun>): void {
  usePulse.setState((s) => ({
    runs: { ...s.runs, [key]: { ...(s.runs[key] ?? IDLE), ...patch } },
  }));
}

let counter = 0;

// ---- The place of each repo ---------------------------------------------------------------------

const placeKey = (repoId: string) => `rumi.moss.pulse.place.${repoId}`;

function readPlace(repoId: string): string | null {
  try {
    return localStorage.getItem(placeKey(repoId));
  } catch {
    return null;
  }
}

/**
 * The place of a repo when it is read again: the one that you chose (if it
 * is still there), else "local". Pulse never picks another place by itself:
 * the values of "staging" go to its hosts only when you pick it.
 */
export function pickPlace(
  list: readonly string[],
  now: string | null | undefined,
  saved: string | null,
): string | null {
  if (now && list.includes(now)) return now;
  if (saved && list.includes(saved)) return saved;
  return list.includes('local') ? 'local' : null;
}

/** Read the places of a repo from its files. The place that you chose stays (for each repo). */
export async function loadPlaces(repoId: string): Promise<string[]> {
  const list = placesIn(await placePaths(repoId));
  const saved = readPlace(repoId);
  usePulse.setState((s) => ({
    places: { ...s.places, [repoId]: list },
    place: { ...s.place, [repoId]: pickPlace(list, s.place[repoId], saved) },
  }));
  return list;
}

/** True while a set of the repo runs: its place stays. */
export function setRunning(repoId: string): boolean {
  const sets = usePulse.getState().sets;
  return Object.values(sets).some((r) => r.repoId === repoId && r.running);
}

/** The place in front of a repo (null with no place). */
export function placeOf(repoId: string): string | null {
  return usePulse.getState().place[repoId] ?? null;
}

/** Choose the place of a repo. The choice stays for this repo. Not while a set of it runs. */
export function setPlace(repoId: string, place: string): void {
  if (setRunning(repoId)) return;
  try {
    localStorage.setItem(placeKey(repoId), place);
  } catch {
    // The choice stays for this page.
  }
  usePulse.setState((s) => ({ place: { ...s.place, [repoId]: place } }));
  // The kept answers of the other place are not the answers of this one.
  void showKept(repoId);
}

// ---- One request ---------------------------------------------------------------------------------

/** What prepare gives: the request with its values, and what the send needs of its file. */
export interface Prepared {
  ok: true;
  request: BuiltRequest;
  values: Map<string, string>;
  checks: Array<{ text: string; line: number }>;
  title: string;
  doc: RequestDoc;
  /** The nearest file of the place (a value that a script saves goes there). */
  placeFile: string | null;
  /** The place is live (`live = true` in its file). */
  live: boolean;
}

/**
 * The request of a file with its values (of the scripts of this run, of its
 * version, of the place) and its auth (its own, or of its version or
 * collection), or a problem. No script runs here and nothing is sent: a token
 * from a login request is the one that Pulse keeps, else a stand-in.
 */
export async function prepare(
  repoId: string,
  path: string,
  place = placeOf(repoId),
  /** The text of a try: it goes in place of the text of the file, and the file does not change. */
  text?: string,
  /** The token of a login request, when the send has it now. */
  token?: string,
): Promise<Prepared | { ok: false; problem: string }> {
  const doc = withInheritedAuth(
    parseRequest(text ?? (await textOf(repoId, path)), path),
    repoId,
    path,
  );
  const { values, placeFile, live } = await layeredValues(repoId, path, place);
  const setting = doc.settings.token;
  if (setting)
    values.set('token', token ?? keptToken(repoId, path, place, setting) ?? 'token-from-login');
  const built = buildRequest(doc, values, place);
  if (!built.ok) {
    const places = usePulse.getState().places[repoId] ?? [];
    // Values are missing because no place is picked: say so, with the places to pick from.
    if (!place && places.length > 0 && built.problem.startsWith('No value for '))
      return { ok: false, problem: pickText(places) };
    return built;
  }
  return {
    ok: true,
    request: built.request,
    values,
    checks: doc.checks,
    title: titleOf(doc, path),
    doc,
    placeFile,
    live,
  };
}

/** "Pick a place for the values: staging or ci." */
export function pickText(places: readonly string[]): string {
  const list =
    places.length <= 1
      ? (places[0] ?? '')
      : `${places.slice(0, -1).join(', ')} or ${places[places.length - 1]}`;
  return `Pick a place for the values: ${list}.`;
}

/** A host that is new for Moss in this repo, or a secret that the host may not use yet. */
export function needsConsent(repoId: string, request: BuiltRequest): boolean {
  const h = allowedHost(repoId, request.origin);
  if (!h) return true;
  return request.secrets.some((s) => !h.secrets.includes(s));
}

/**
 * Why a send waits for Rumi, in the words of its card: the host is new (with
 * the secrets that it asks for), or a known host asks for secrets that it may
 * not use yet. The request file chooses the secrets, so the card names each one.
 */
export function holdText(repoId: string, request: BuiltRequest | null, host: string): string {
  if (!request) return `${host} is a new host`;
  const h = allowedHost(repoId, request.origin);
  const asked = h ? request.secrets.filter((s) => !h.secrets.includes(s)) : [...request.secrets];
  const names = asked.length === 1 ? `secret: ${asked[0]}` : `secrets: ${asked.join(', ')}`;
  if (!h) return asked.length > 0 ? `${host} is a new host · ${names}` : `${host} is a new host`;
  return asked.length > 0 ? `${host} · new ${names}` : `${host} is a new host`;
}

/** Ask for a host or a file in a repo (Rumi shows its own dialog). True for a yes. */
async function askDialog(key: string, allow: () => Promise<unknown>): Promise<boolean> {
  patchRun(key, { phase: 'waiting', text: WORDS.waiting });
  try {
    await allow();
    return true;
  } catch (error) {
    const p = problemOf(error);
    if (p.kind === 'no') patchRun(key, { phase: 'no', text: WORDS.no });
    else patchRun(key, { phase: 'failed', text: problemText(p) });
    if (p.kind === 'old' || p.kind === 'blocked') useHosts.setState({ support: p.kind });
    return false;
  }
}

/** The answer of Rumi as an answer of Pulse, with its checks. */
export function toStored(
  a: NetAnswer,
  request: BuiltRequest,
  place: string | null,
  checks: CheckResult[],
): StoredAnswer {
  return {
    at: Date.now(),
    place,
    method: request.method,
    url: request.url,
    host: request.host,
    status: a.status,
    statusText: a.statusText,
    httpVersion: a.httpVersion,
    headers: a.headers,
    ...(a.body !== undefined ? { body: a.body } : {}),
    ...(a.bodyBase64 !== undefined ? { bodyBase64: a.bodyBase64 } : {}),
    bytes: a.bytes,
    truncated: a.truncated,
    timings: a.timings,
    checks,
  };
}

/** The checks of a file on an answer of Rumi. */
export function checkAnswer(
  a: NetAnswer,
  checks: ReadonlyArray<{ text: string; line: number }>,
  values: ReadonlyMap<string, string>,
): CheckResult[] {
  const text = a.body ?? null;
  return runChecks(checks, values, {
    status: a.status,
    headers: a.headers,
    json: text !== null ? parseJson(text) : null,
    text,
    totalMs: a.timings.total,
  });
}

/** What a send of a set run must still be: the host and the secrets of its plan. */
export interface Expected {
  origin: string;
  secrets: readonly string[];
}

/**
 * Send the request of a file. Returns the answer, or null when nothing came
 * (a problem, a missing value, a "no" in the dialog of Rumi, a script that
 * stopped). The way of a send is in pipeline.ts.
 *
 * - `place`: the place of a set run (fixed when the set starts); else the place in front.
 * - `declined`: in a run of a set, a host that got a "no" is not asked again.
 * - `expect`: in a run of a set, the host and the secrets of its plan. A
 *   request that changed after the plan sends nothing.
 * - `repeat`: a send of Repeat in Stats: its answer does not land with motion.
 * - `text`: a try with a changed request (from the tries, or an idea of
 *   Assist). It goes in place of the text of the file; the file stays.
 */
/**
 * The post-response scripts that run now, for each repo. A send waits for them
 * first: a value that a script keeps reaches the next request, also when you
 * send it at once.
 */
const settling = new Map<string, Promise<void>>();

export async function sendRequest(
  repoId: string,
  path: string,
  opts: {
    declined?: Set<string>;
    place?: string | null;
    expect?: Expected;
    repeat?: boolean;
    text?: string;
    /** The depth of login requests (@token): a login of a login stops at 2. */
    depth?: number;
    /** A send of a pasted cURL (the first try of a request is its pinned original). */
    from?: 'paste';
  } = {},
): Promise<Shot | null> {
  const { declined } = opts;
  const key = runKey(repoId, path);
  const now = runOf(repoId, path);
  if (now.phase === 'sending' || now.phase === 'waiting') return null;
  await settling.get(repoId);
  if (!usePulse.getState().places[repoId]) await loadPlaces(repoId).catch(() => []);
  const place = opts.place !== undefined ? opts.place : placeOf(repoId);
  const fail = (text: string, host?: string) => {
    patchRun(key, { phase: 'failed', text, ...(host ? { host } : {}) });
    return null;
  };
  const support = useHosts.getState().support;
  if (support === 'old' || support === 'blocked')
    return fail(support === 'old' ? WORDS.old : WORDS.blocked);

  // A token from a login request: kept, or sent first.
  let token: string | undefined;
  const sendLogin = async (login: string) => {
    if ((opts.depth ?? 0) >= 2) return null;
    const shot = await sendRequest(repoId, login, {
      place,
      ...(declined ? { declined } : {}),
      depth: (opts.depth ?? 0) + 1,
    });
    return shot ? asNet(shot.answer) : null;
  };
  const getToken = async (fresh: boolean): Promise<boolean> => {
    let doc: RequestDoc;
    try {
      doc = parseRequest(opts.text ?? (await textOf(repoId, path)), path);
    } catch (error) {
      fail((error as Error).message);
      return false;
    }
    if (!doc.settings.token) return true;
    patchRun(key, { phase: 'sending', text: null });
    const t = await tokenFor(repoId, path, place, doc.settings.token, fresh, sendLogin);
    if (!t.ok) {
      fail(t.problem);
      return false;
    }
    token = t.value;
    return true;
  };
  if (!(await getToken(false))) return null;

  // The request of the file, then its pre-request scripts.
  const build = async (): Promise<
    | {
        ok: true;
        prep: Prepared;
        request: BuiltRequest;
        signs: ScriptSign[];
        pre: ScriptResult | null;
      }
    | { ok: false }
  > => {
    let prep: Prepared | { ok: false; problem: string };
    try {
      prep = await prepare(repoId, path, place, opts.text, token);
    } catch (error) {
      fail((error as Error).message);
      return { ok: false };
    }
    if (!prep.ok) {
      fail(prep.problem);
      return { ok: false };
    }
    let request = prep.request;
    let signs: ScriptSign[] = [];
    let pre: ScriptResult | null = null;
    const sources = await scriptSources(repoId, path, prep.doc, 'pre');
    if (sources.length > 0) {
      try {
        pre = await runScripts({
          repoId,
          phase: 'pre',
          sources,
          request: {
            method: request.method,
            url: request.url,
            headers: request.headers,
            body: request.body,
          },
          values: valuesForScripts(prep.values),
        });
      } catch (error) {
        fail(scriptCallText(error), request.host);
        return { ok: false };
      }
      keepScriptResult(repoId, path, 'pre', pre);
      keepRunValues(repoId, prep.values, pre.values);
      if (pre.error) {
        fail(scriptErrorText(pre.error), request.host);
        return { ok: false };
      }
      if (pre.request) {
        const patched = patchedRequest(request, pre.request);
        if (!patched.ok) {
          fail(patched.problem, request.host);
          return { ok: false };
        }
        // A script never turns a GET to a live place into a change: that goes through its plan.
        if (
          prep.live &&
          !opts.expect &&
          request.method === 'GET' &&
          patched.request.method !== 'GET'
        ) {
          fail(
            'The pre-request script made this request a change to a live place. Nothing was sent.',
            request.host,
          );
          return { ok: false };
        }
        request = patched.request;
      }
      signs = pre.signs;
    }
    return { ok: true, prep, request, signs, pre };
  };
  let built = await build();
  if (!built.ok) return null;
  const { prep } = built;
  let { request, signs } = built;
  const secretsOf = (r: BuiltRequest, g: readonly ScriptSign[]) => [
    ...new Set([...r.secrets, ...g.map((x) => x.secret)]),
  ];
  // The plan names the host and the secrets that go to it; the key of a signature never goes.
  if (opts.expect && !samePlan(opts.expect, request))
    return fail('This request changed after the plan. Nothing was sent.', request.host);
  patchRun(key, { host: request.host, text: null });

  // A host that the person did not allow yet: Rumi asks first, in its own dialog.
  if (declined?.has(request.origin)) {
    patchRun(key, { phase: 'no', text: WORDS.no });
    return null;
  }
  const ask = async (origin: string, secrets: readonly string[]) => {
    const yes = await askDialog(key, () => netAllow(origin, secrets, repoId));
    if (!yes && runOf(repoId, path).phase === 'no') declined?.add(origin);
    return yes;
  };
  const asked = new Set<string>();
  if (
    useHosts.getState().hosts !== null &&
    needsConsent(repoId, { ...request, secrets: secretsOf(request, signs) })
  ) {
    asked.add(request.origin);
    if (!(await ask(request.origin, secretsOf(request, signs)))) return null;
  }

  const settings = prep.doc.settings;
  const maxHops = settings.redirects ?? DEFAULT_REDIRECTS;
  const retries = settings.retry ?? 0;
  const cookies = settings.cookies ?? true;

  /** One send of the request (with its redirects). */
  const sendOnce = async (): Promise<{
    answer: NetAnswer;
    url: string;
    method: string;
    ms: number;
  } | null> => {
    let url = request.url;
    let method = request.method;
    let headers: Array<[string, string]> = request.headers.map(([n, v]) => [n, v]);
    let body: { body?: string; pieces?: BodyPiece[] } = {};
    const named = bodyFileOf(request.body);
    if (request.parts) {
      const form = multipartBody(path, request.parts);
      if (!form.ok) return fail(form.problem, request.host);
      headers = [
        ...headers.filter(([n]) => n.toLowerCase() !== 'content-type'),
        ['Content-Type', form.contentType],
      ];
      body = { pieces: form.pieces };
    } else if (named !== null) {
      const file = sentFile(path, named);
      if (!file) return fail(`The file ${named} is outside the repo.`, request.host);
      body = { pieces: [{ file }] };
    } else if (request.body !== null && request.body !== '') body = { body: request.body };
    let total = 0;
    for (let hop = 0; ; hop++) {
      const origin = new URL(url).origin;
      const jar =
        cookies && !headers.some(([n]) => n.toLowerCase() === 'cookie')
          ? cookieHeader(repoId, place, origin)
          : null;
      const args = {
        repoId,
        method,
        url,
        headers: jar ? [...headers, ['Cookie', jar] as [string, string]] : headers,
        ...body,
        ...(settings.timeoutMs ? { timeoutMs: settings.timeoutMs } : {}),
        ...(signs.length > 0 && hop === 0 ? { signs } : {}),
      };
      let answer: NetAnswer | null = null;
      for (let attempt = 0; answer === null; attempt++) {
        patchRun(key, { phase: 'sending', text: null });
        try {
          answer = await netSend(args);
        } catch (error) {
          const p = problemOf(error);
          // Rumi needs a consent: it asks, then Pulse sends again, once for each host. Only for this repo.
          if (
            p.kind === 'consent' &&
            !asked.has(p.host) &&
            (p.repoId === null || p.repoId === repoId)
          ) {
            asked.add(p.host);
            const secrets = p.secrets.length > 0 ? p.secrets : secretsOf(request, signs);
            if (!(await ask(p.host, secrets))) return null;
            continue;
          }
          // A file outside the repo: the dialog names it, then Pulse sends again, once for each file.
          if (p.kind === 'file' && !asked.has(p.file)) {
            asked.add(p.file);
            if (!(await askDialog(key, () => fileAllow(repoId, p.file)))) return null;
            continue;
          }
          if (p.kind === 'old' || p.kind === 'blocked')
            useHosts.setState({ hosts: [], support: p.kind });
          if (p.kind === 'other' && retryable(p.code) && attempt < retries) {
            await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
            continue;
          }
          return fail(problemText(p));
        }
      }
      total += answer.timings.total;
      if (cookies) keepCookies(repoId, place, origin, answer.headers);
      const next = hop < maxHops ? redirectOf(answer, url, method) : null;
      if (!next)
        return {
          answer: { ...answer, timings: { ...answer.timings, total } },
          url,
          method,
          ms: total,
        };
      const same = new URL(next.url).origin === origin;
      headers = headersForHop(headers, same, next.keepBody);
      if (!next.keepBody) body = {};
      url = next.url;
      method = next.method;
      // A redirect to another host never carries a secret, a signature or a cookie of this one.
      const o = new URL(url).origin;
      if (
        !same &&
        useHosts.getState().hosts !== null &&
        needsConsent(repoId, { ...request, origin: o, secrets: [] })
      ) {
        if (declined?.has(o) || asked.has(o))
          return fail(
            `The answer sent Pulse to ${new URL(url).host}. You did not allow that host.`,
          );
        asked.add(o);
        if (!(await ask(o, []))) return null;
      }
    }
  };

  let sent = await sendOnce();
  if (!sent) return null;
  // A 401 with a token from a login request: a new token, and one more send.
  if (sent.answer.status === 401 && prep.doc.settings.token && (opts.depth ?? 0) === 0) {
    if (!(await getToken(true))) return null;
    built = await build();
    if (!built.ok) return null;
    request = built.request;
    signs = built.signs;
    sent = await sendOnce();
    if (!sent) return null;
  }
  const answer = sent.answer;

  // The post-response scripts: tests, values, a drawing, saved values.
  let post: ScriptResult | null = null;
  const sources = await scriptSources(repoId, path, prep.doc, 'post');
  if (sources.length > 0) {
    const values = new Map([...prep.values, ...runValuesOf(repoId)]);
    let settled = () => {};
    const done = new Promise<void>((resolve) => {
      settled = resolve;
    });
    const before = settling.get(repoId);
    settling.set(repoId, before ? before.then(() => done) : done);
    try {
      post = await runScripts({
        repoId,
        phase: 'post',
        sources,
        request: {
          method: sent.method,
          url: sent.url,
          headers: request.headers,
          body: request.body,
        },
        response: {
          status: answer.status,
          statusText: answer.statusText,
          headers: answer.headers,
          ...(answer.body !== undefined ? { body: answer.body } : {}),
          time: answer.timings.total,
          bytes: answer.bytes,
        },
        values: valuesForScripts(values),
      });
      keepScriptResult(repoId, path, 'post', post);
      keepRunValues(repoId, values, post.values);
      void proposeSaves(repoId, path, place, prep.placeFile, post.saves);
    } catch (error) {
      post = null;
      keepScriptResult(repoId, path, 'post', {
        values: {},
        tests: [],
        logs: [],
        saves: [],
        signs: [],
        error: { level: 'request', path, message: scriptCallText(error) },
        ms: 0,
      });
    } finally {
      settled();
      if (settling.get(repoId) === done) settling.delete(repoId);
    }
  }

  const results = [...checkAnswer(answer, prep.checks, prep.values), ...testsAsChecks(post)];
  const stored = toStored(
    answer,
    { ...request, method: sent.method, url: sent.url },
    place,
    results,
  );
  const before = await keptAnswers(repoId, path, place).catch(() => [] as StoredAnswer[]);
  await keepAnswer(repoId, path, stored).catch(() => {});
  const shot: Shot = { n: ++counter, answer: stored, prev: before[0] ?? null, fresh: !opts.repeat };
  patchRun(key, {
    phase: 'done',
    text: post?.error ? scriptErrorText(post.error) : null,
    shot,
  });
  const { passed, of } = passedOf(results);
  // A try keeps no token of a login request: its name stays.
  const hide = (t: string) => (token ? t.split(token).join('{{token}}') : t);
  void addTry(repoId, path, {
    at: stored.at,
    place,
    method: request.method,
    url: hide(request.url),
    headers: request.headers.map(([n, v]) => [n, hide(v)] as [string, string]),
    body: request.body === null ? null : hide(request.body),
    status: answer.status,
    ms: answer.timings.total,
    bytes: answer.bytes,
    passed,
    of,
    from: opts.from ?? 'send',
  }).catch(() => {});
  return shot;
}

/** A kept answer as an answer of Rumi (for the token of a login request). */
function asNet(a: StoredAnswer): NetAnswer {
  return {
    status: a.status,
    statusText: a.statusText,
    httpVersion: a.httpVersion,
    headers: a.headers,
    ...(a.body !== undefined ? { body: a.body } : {}),
    ...(a.bodyBase64 !== undefined ? { bodyBase64: a.bodyBase64 } : {}),
    bytes: a.bytes,
    truncated: a.truncated,
    timings: a.timings,
    remoteAddress: null,
  };
}

/** The words of a call of net.script that failed (an older Rumi has none). */
function scriptCallText(error: unknown): string {
  const p = problemOf(error);
  if (p.kind === 'old') return 'The kernel of Moss cannot run the scripts of Pulse yet. Update it.';
  if (p.kind === 'blocked') return WORDS.blocked;
  return `The scripts did not run: ${problemText(p)}`;
}

/**
 * Send the same GET to another place, quietly: the page of the request
 * keeps its own answer, and no answer or try is kept. For the Diff view.
 * A host that is not allowed yet is not asked here: send once on that place.
 */
export async function compareWith(
  repoId: string,
  path: string,
  place: string,
): Promise<{ ok: true; answer: NetAnswer } | { ok: false; problem: string }> {
  let prep: Awaited<ReturnType<typeof prepare>>;
  try {
    prep = await prepare(repoId, path, place);
  } catch (error) {
    return { ok: false, problem: (error as Error).message };
  }
  if (!prep.ok) return prep;
  const { request } = prep;
  if (request.method !== 'GET')
    return { ok: false, problem: 'Pulse compares places only with a GET.' };
  if (needsConsent(repoId, request))
    return {
      ok: false,
      problem: `Send once on ${place} first: Moss asks you about ${request.host} then.`,
    };
  try {
    const answer = await netSend({
      repoId,
      method: request.method,
      url: request.url,
      headers: request.headers,
    });
    return { ok: true, answer };
  } catch (error) {
    return { ok: false, problem: problemText(problemOf(error)) };
  }
}

/** The host and the secrets of a request are still those of its plan. */
function samePlan(e: Expected, r: BuiltRequest): boolean {
  return (
    e.origin === r.origin &&
    e.secrets.length === r.secrets.length &&
    e.secrets.every((s) => r.secrets.includes(s))
  );
}

/** Show the kept answers of the requests that a page shows, for the place in front (folded). */
export async function showKept(repoId: string, paths?: readonly string[]): Promise<void> {
  const place = placeOf(repoId);
  const runs = usePulse.getState().runs;
  const keys =
    paths ??
    Object.keys(runs)
      .filter((k) => k.startsWith(`${repoId}:`))
      .map((k) => k.slice(repoId.length + 1));
  for (const path of keys) {
    const run = runOf(repoId, path);
    if (run.phase === 'sending' || run.phase === 'waiting') continue;
    if (run.shot && run.shot.answer.place === place && (run.shot.fresh || run.phase === 'done'))
      continue;
    const kept = await keptAnswers(repoId, path, place).catch(() => [] as StoredAnswer[]);
    const last = kept[0];
    patchRun(runKey(repoId, path), {
      phase: 'idle',
      text: null,
      shot: last ? { n: ++counter, answer: last, prev: kept[1] ?? null, fresh: false } : null,
    });
  }
}

/** Forget the motion of an answer: it showed once. */
export function settleShot(repoId: string, path: string): void {
  const run = runOf(repoId, path);
  if (run.shot?.fresh) patchRun(runKey(repoId, path), { shot: { ...run.shot, fresh: false } });
}

// ---- What changed --------------------------------------------------------------------------------

export type Change =
  | { kind: 'first' }
  | { kind: 'same'; at: number }
  | { kind: 'json'; at: number; marks: DiffMarks }
  | { kind: 'text'; at: number }
  /** Two answers too large to compare part by part: "Too large to compare". */
  | { kind: 'big'; at: number };

/** Above these sizes Pulse does not compare two JSON answers part by part. */
export const DIFF_BUDGET = { bytes: 512 * 1024, nodes: 20_000 };

/** What changed in an answer since the answer before it. */
export function changeOf(shot: Shot): Change {
  const hit = changes.get(shot.n);
  if (hit && hit.answer === shot.answer && hit.prev === shot.prev) return hit.change;
  const change = computeChange(shot.answer, shot.prev);
  changes.set(shot.n, { answer: shot.answer, prev: shot.prev, change });
  // Keep the last few: each page shows a few answers at a time.
  if (changes.size > 64) changes.delete(changes.keys().next().value as number);
  return change;
}

/** The changes of the last answers, by the number of their shot. */
const changes = new Map<
  number,
  { answer: StoredAnswer; prev: StoredAnswer | null; change: Change }
>();

export function computeChange(a: StoredAnswer, prev: StoredAnswer | null): Change {
  if (!prev) return { kind: 'first' };
  const same =
    prev.status === a.status &&
    (prev.body ?? prev.bodyBase64 ?? '') === (a.body ?? a.bodyBase64 ?? '');
  if (same) return { kind: 'same', at: prev.at };
  if (prev.body === undefined || a.body === undefined) return { kind: 'text', at: prev.at };
  if (prev.body.length > DIFF_BUDGET.bytes || a.body.length > DIFF_BUDGET.bytes)
    return { kind: 'big', at: prev.at };
  const before = parseJson(prev.body);
  const now = before ? parseJson(a.body) : null;
  if (before && now) {
    if (
      nodeCount(before, DIFF_BUDGET.nodes) > DIFF_BUDGET.nodes ||
      nodeCount(now, DIFF_BUDGET.nodes) > DIFF_BUDGET.nodes
    )
      return { kind: 'big', at: prev.at };
    const marks = jsonDiff(before, now);
    if (noChange(marks)) return { kind: 'same', at: prev.at };
    return { kind: 'json', at: prev.at, marks };
  }
  return { kind: 'text', at: prev.at };
}

// ---- A set ---------------------------------------------------------------------------------------

/**
 * Run the requests of a set, one after the other, in the order of their file
 * names. The place is fixed when the set starts (`place`, else the place in
 * front). The set stops at the first "no" in a dialog of Rumi, and at the
 * first failure of a request that names a secret: the requests after it
 * send nothing. With a plan, each request must still go to the host of its plan.
 */
export async function runSet(
  repoId: string,
  dir: string,
  paths: readonly string[],
  opts: { place?: string | null; expect?: ReadonlyMap<string, Expected> } = {},
): Promise<SetRun | null> {
  const key = setKey(repoId, dir);
  if (usePulse.getState().sets[key]?.running) return null;
  if (!usePulse.getState().places[repoId]) await loadPlaces(repoId).catch(() => []);
  const place = opts.place !== undefined ? opts.place : placeOf(repoId);
  const infos = await readRequests(repoId, paths);
  const run: SetRun = {
    repoId,
    dir,
    place,
    at: Date.now(),
    running: true,
    items: infos.map((r) => ({
      path: r.path,
      title: r.title,
      method: r.doc.method,
      state: 'wait',
      shot: null,
      text: null,
      passed: 0,
      of: r.doc.checks.length,
    })),
    passed: 0,
    of: 0,
    ms: 0,
    stopped: null,
  };
  const put = (patch: Partial<SetRun>) => {
    Object.assign(run, patch);
    usePulse.setState((s) => ({ sets: { ...s.sets, [key]: { ...run, items: [...run.items] } } }));
  };
  put({});
  const declined = new Set<string>();
  for (let i = 0; i < run.items.length; i++) {
    const item = run.items[i] as SetItem;
    if (run.stopped !== null) {
      run.items[i] = { ...item, state: 'skip', text: 'Not sent: the set stopped.' };
      put({ of: run.of + item.of });
      continue;
    }
    run.items[i] = { ...item, state: 'out' };
    put({});
    const expect = opts.expect?.get(item.path);
    const shot = await sendRequest(repoId, item.path, {
      declined,
      place,
      ...(expect ? { expect } : {}),
    });
    const after = runOf(repoId, item.path);
    if (shot) {
      const { passed, of } = passedOf(shot.answer.checks);
      run.items[i] = {
        ...item,
        state: passed === of ? 'ok' : 'bad',
        shot,
        text: null,
        passed,
        of,
      };
      put({
        passed: run.passed + passed,
        of: run.of + of,
        ms: run.ms + shot.answer.timings.total,
      });
      continue;
    }
    const no = after.phase === 'no';
    run.items[i] = { ...item, state: no ? 'no' : 'failed', text: after.text, of: item.of };
    let stopped: string | null = null;
    if (no) stopped = `The set stopped: you said no to ${after.host ?? 'a host'}.`;
    else if (expect ? expect.secrets.length > 0 : await namesSecret(repoId, item.path))
      stopped = `The set stopped: “${item.title}” names a secret, and it failed.`;
    put({ of: run.of + item.of, stopped });
  }
  put({ running: false });
  return run;
}

/** True when the file of a request names a secret ({{secret:name}}). */
async function namesSecret(repoId: string, path: string): Promise<boolean> {
  try {
    const doc = parseRequest(await textOf(repoId, path));
    return secretsIn(doc.url, ...doc.headers.map((h) => h.value), doc.body).length > 0;
  } catch {
    return false;
  }
}

/** Forget the answers that show for a repo (its kept answers are gone). */
export function dropShots(repoId: string): void {
  usePulse.setState((s) => {
    const runs = { ...s.runs };
    for (const k of Object.keys(runs))
      if (k.startsWith(`${repoId}:`) && runs[k]?.phase !== 'sending')
        runs[k] = { ...(runs[k] as RequestRun), shot: null };
    const sets = { ...s.sets };
    for (const k of Object.keys(sets))
      if (k.startsWith(`${repoId}:`) && !sets[k]?.running) delete sets[k];
    return { runs, sets };
  });
}

/** The set run of a folder, or null. */
export function setRunOf(repoId: string, dir: string): SetRun | null {
  return usePulse.getState().sets[setKey(repoId, dir)] ?? null;
}
