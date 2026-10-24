/**
 * The way of one request of Pulse, between its file and Rumi:
 *
 * 1. The values: of a script of this run, of its version (version.pulse),
 *    of the place. A nearer layer wins.
 * 2. The auth: its own Authorization header, else the `auth` of its version
 *    or of its collection.
 * 3. A token from a request (`# @token ./login.http body.access_token`):
 *    Pulse sends the login request first, keeps the token in memory, and
 *    sends it again once after a 401.
 * 4. The pre-request scripts (collection, version, request) in the sealed
 *    worker of Rumi (net.script). They can change the request and ask for
 *    a signature ({{sign:N}}): Rumi signs when it sends.
 * 5. The send, with the settings of the file: the timeout, the redirects
 *    (5 by default), the cookies of the place (in memory), the retries
 *    after a network error, and a form with files.
 * 6. The post-response scripts (request, version, collection): tests,
 *    values for the next requests, a drawing. A value that a script saves
 *    for the file of the place waits in "Changes to write".
 *
 * Nothing here writes a file.
 */
import { kernel } from '@rumi/app-sdk';
import type { CheckResult } from './checks.ts';
import { parsePath } from './checks.ts';
import { parseVersionMeta, setKeys, versionOf } from './collections.ts';
import {
  type BuiltRequest,
  baseOf,
  dirOf,
  HIDDEN,
  type MultipartPart,
  pathFrom,
  type RequestDoc,
  secretsIn,
} from './format.ts';
import { nodeAt, parseJson } from './json.ts';
import type { NetAnswer } from './net.ts';
import { propose } from './pending.ts';
import { textOf, valuesFor } from './repo.ts';
import { authOf } from './room/auth.ts';
import { changeLines } from './room/edits.ts';
import {
  runValuesOf,
  type ScriptPhase,
  type ScriptResult,
  type ScriptSource,
  setRunValues,
} from './scripts.ts';
import { useRequests } from './sets.ts';

/** The words of a method and of a header name (a "token" of HTTP). */
const TOKEN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
/** The most redirects that Pulse follows when the file says nothing. */
export const DEFAULT_REDIRECTS = 5;

// ---- 1. Values ----------------------------------------------------------------------------------

/** The values of a request: of the scripts of this run, of its version, of the place. */
export async function layeredValues(
  repoId: string,
  path: string,
  place: string | null,
): Promise<{ values: Map<string, string>; placeFile: string | null; live: boolean }> {
  const fromPlace = await valuesFor(repoId, path, place);
  const repo = useRequests.getState().repos[repoId];
  const at = repo ? versionOf(repo.collections, path) : null;
  const version = at
    ? parseVersionMeta(repo?.metaTexts.get(`${at.version.dir}/version.pulse`) ?? '').values
    : new Map<string, string>();
  version.delete('auth');
  const values = new Map(fromPlace.values);
  for (const [k, v] of version) values.set(k, v);
  for (const [k, v] of runValuesOf(repoId)) values.set(k, v);
  return {
    values,
    placeFile: fromPlace.files[0] ?? null,
    live: fromPlace.values.get('live')?.trim().toLowerCase() === 'true',
  };
}

// ---- 2. Auth ------------------------------------------------------------------------------------

/** The request with the auth of its version or collection, when it has none of its own. */
export function withInheritedAuth(doc: RequestDoc, repoId: string, path: string): RequestDoc {
  const auth = authOf(doc, path, repoId);
  if (auth.from === 'own' || auth.from === 'none' || !auth.value) return doc;
  return {
    ...doc,
    headers: [...doc.headers, { name: 'Authorization', value: auth.value, line: 0 }],
  };
}

// ---- 3. A token from a request --------------------------------------------------------------------

const tokens = new Map<string, string>();
const tokenKey = (repoId: string, place: string | null, login: string) =>
  `${repoId}\n${place}\n${login}`;

/** Forget the tokens of a repo (a new place, Clear in Values from scripts). */
export function forgetTokens(repoId: string): void {
  for (const k of [...tokens.keys()]) if (k.startsWith(`${repoId}\n`)) tokens.delete(k);
}

/** The token of a request that Pulse keeps now, or null. */
export function keptToken(
  repoId: string,
  path: string,
  place: string | null,
  setting: { path: string },
): string | null {
  const login = pathFrom(path, setting.path);
  return login ? (tokens.get(tokenKey(repoId, place, login)) ?? null) : null;
}

/** The token of a request: kept, or from a new send of its login request. */
export async function tokenFor(
  repoId: string,
  path: string,
  place: string | null,
  setting: { path: string; from: string },
  fresh: boolean,
  send: (login: string) => Promise<NetAnswer | null>,
): Promise<{ ok: true; value: string } | { ok: false; problem: string }> {
  const login = pathFrom(path, setting.path);
  if (!login) return { ok: false, problem: 'The login request of @token is outside the repo.' };
  const key = tokenKey(repoId, place, login);
  const kept = tokens.get(key);
  if (kept !== undefined && !fresh) return { ok: true, value: kept };
  const answer = await send(login);
  const name = baseOf(login);
  if (!answer) return { ok: false, problem: `The login request ${name} gave no answer.` };
  if (answer.status >= 400)
    return { ok: false, problem: `The login request ${name} answered ${answer.status}.` };
  const root = answer.body !== undefined ? parseJson(answer.body) : null;
  const parts = parsePath(setting.from.replace(/^body\.?/, ''));
  const node = root && parts ? nodeAt(root, parts) : undefined;
  if (!node || (node.t !== 'str' && node.t !== 'num'))
    return { ok: false, problem: `The answer of ${name} has no ${setting.from}.` };
  const value = node.t === 'str' ? node.value : node.raw;
  tokens.set(key, value);
  return { ok: true, value };
}

// ---- 4. Scripts ---------------------------------------------------------------------------------

/** The scripts of a phase, in their order: collection, version, request; after the send the other way. */
export async function scriptSources(
  repoId: string,
  path: string,
  doc: RequestDoc,
  phase: ScriptPhase,
): Promise<ScriptSource[]> {
  const repo = useRequests.getState().repos[repoId];
  const at = repo ? versionOf(repo.collections, path) : null;
  const out: ScriptSource[] = [];
  const add = async (level: ScriptSource['level'], p: string | null | undefined) => {
    if (!p) return;
    const text = await textOf(repoId, p).catch(() => '');
    if (text.trim() !== '') out.push({ level, path: p, text });
  };
  const ref = phase === 'pre' ? doc.pre : doc.post;
  const own = async () => {
    if (!ref) return;
    if (ref.kind === 'inline') {
      if (ref.code.trim() !== '') out.push({ level: 'request', path, text: ref.code });
    } else await add('request', pathFrom(path, ref.path));
  };
  if (phase === 'pre') {
    await add('collection', at?.collection.scripts.pre);
    await add('version', at?.version.scripts.pre);
    await own();
  } else {
    await own();
    await add('version', at?.version.scripts.post);
    await add('collection', at?.collection.scripts.post);
  }
  return out;
}

/** The values of a run for the scripts (at most 300). */
export function valuesForScripts(values: ReadonlyMap<string, string>): Record<string, string> {
  return Object.fromEntries([...values].slice(0, 300));
}

/** Keep the values that the scripts set or changed, for the next requests of the repo. */
export function keepRunValues(
  repoId: string,
  before: ReadonlyMap<string, string>,
  after: Readonly<Record<string, string>>,
): void {
  const run = Object.fromEntries(runValuesOf(repoId));
  let changed = false;
  for (const [k, v] of Object.entries(after))
    if (before.get(k) !== v) {
      run[k] = v;
      changed = true;
    }
  for (const k of Object.keys(run))
    if (!(k in after)) {
      delete run[k];
      changed = true;
    }
  if (changed) setRunValues(repoId, run);
}

/** The request after the pre-request scripts, checked as Pulse checks a file. */
export function patchedRequest(
  before: BuiltRequest,
  r: NonNullable<ScriptResult['request']>,
): { ok: true; request: BuiltRequest } | { ok: false; problem: string } {
  const method = r.method.toUpperCase();
  if (!/^[A-Z]{2,20}$/.test(method))
    return {
      ok: false,
      problem: `The pre-request script set a method that Pulse cannot send: ${r.method}.`,
    };
  if (HIDDEN.test(r.url))
    return { ok: false, problem: 'The pre-request script put a hidden character in the address.' };
  let url: URL;
  try {
    url = new URL(r.url);
  } catch {
    return {
      ok: false,
      problem: `The pre-request script made an address that is not complete: ${r.url}`,
    };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    return { ok: false, problem: 'Pulse sends only http and https requests.' };
  if (url.username !== '' || url.password !== '')
    return { ok: false, problem: 'Put the user in an Authorization header.' };
  for (const [name, value] of r.headers) {
    if (!TOKEN.test(name))
      return {
        ok: false,
        problem: `The pre-request script set a header that is not a name: ${name}.`,
      };
    if (/[\r\n\0]/.test(value))
      return { ok: false, problem: `The header ${name} has a line break.` };
  }
  const body = before.parts ? null : r.body;
  return {
    ok: true,
    request: {
      ...before,
      method,
      url: r.url,
      headers: r.headers,
      body,
      origin: url.origin,
      host: url.host,
      secrets: secretsIn(
        r.url,
        ...r.headers.map(([, v]) => v),
        body,
        ...(before.parts ?? []).flatMap((p) => [p.value, p.file]),
      ),
    },
  };
}

/** The tests of the scripts as checks of the answer (line 0: from a script). */
export function testsAsChecks(r: ScriptResult | null): CheckResult[] {
  return (r?.tests ?? []).map((t) => ({
    line: 0,
    text: t.name,
    ok: t.ok,
    got: t.ok ? 'passed' : (t.message ?? 'failed'),
    want: null,
    problem: null,
  }));
}

/** The values that a script saves (pulse.values.save) wait in "Changes to write". */
export async function proposeSaves(
  repoId: string,
  path: string,
  place: string | null,
  placeFile: string | null,
  saves: ReadonlyArray<{ name: string; value: string }>,
): Promise<void> {
  if (saves.length === 0) return;
  const file = placeFile ?? `${dirOf(path) ? `${dirOf(path)}/` : ''}${place ?? 'local'}.values`;
  const updates = Object.fromEntries(saves.map((s) => [s.name, s.value.replace(/\r?\n/g, ' ')]));
  const make = (text: string) => setKeys(text, updates);
  const now = await textOf(repoId, file).catch(() => '');
  const lines = changeLines(now, make(now));
  if (lines.every(([k]) => k === '=')) return;
  propose({
    repoId,
    path: file,
    from: `Values that a script of ${baseOf(path)} saved.`,
    lines,
    make,
  });
}

// ---- 5. The send: a form with files, cookies, redirects ----------------------------------------------

/** A form with files as the bytes of a body, with its boundary. Files come from the repo. */
export async function multipartBody(
  repoId: string,
  path: string,
  parts: ReadonlyArray<Omit<MultipartPart, 'line'>>,
): Promise<
  | { ok: true; body?: string; bodyBase64?: string; contentType: string }
  | { ok: false; problem: string }
> {
  const boundary = `----PulseForm${Math.random().toString(36).slice(2, 12)}${Date.now().toString(36)}`;
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  let binary = false;
  let secrets = false;
  const quote = (s: string) => s.replace(/["\r\n]/g, (c) => (c === '"' ? '%22' : ' '));
  for (const p of parts) {
    let head = `--${boundary}\r\nContent-Disposition: form-data; name="${quote(p.name)}"`;
    let data: Uint8Array;
    if (p.file !== undefined) {
      const file = pathFrom(path, p.file);
      if (!file) return { ok: false, problem: `The file ${p.file} is outside the repo.` };
      let r: { content: string; encoding: string; truncated?: boolean };
      try {
        r = await kernel.call('fs.read', { repoId, path: file, maxBytes: 5 * 1024 * 1024 });
      } catch {
        return { ok: false, problem: `Pulse cannot read the file ${p.file}.` };
      }
      if (r.truncated) return { ok: false, problem: `The file ${p.file} is larger than 5 MB.` };
      if (r.encoding === 'base64') {
        binary = true;
        data = Uint8Array.from(atob(r.content), (c) => c.charCodeAt(0));
      } else data = enc.encode(r.content);
      head += `; filename="${quote(baseOf(file))}"\r\nContent-Type: ${p.type ?? typeOf(file)}`;
    } else {
      if (/\{\{secret:/.test(p.value ?? '')) secrets = true;
      data = enc.encode(p.value ?? '');
    }
    chunks.push(enc.encode(`${head}\r\n\r\n`), data, enc.encode('\r\n'));
  }
  chunks.push(enc.encode(`--${boundary}--\r\n`));
  const size = chunks.reduce((n, c) => n + c.length, 0);
  if (size > 5 * 1024 * 1024) return { ok: false, problem: 'A form can have 5 MB at most.' };
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.length;
  }
  const contentType = `multipart/form-data; boundary=${boundary}`;
  if (!binary) return { ok: true, body: new TextDecoder().decode(all), contentType };
  if (secrets)
    return { ok: false, problem: 'A form with a binary file cannot name a secret in a field yet.' };
  let text = '';
  for (let i = 0; i < all.length; i += 0x8000)
    text += String.fromCharCode(...all.subarray(i, i + 0x8000));
  return { ok: true, bodyBase64: btoa(text), contentType };
}

function typeOf(file: string): string {
  const ext = file.slice(file.lastIndexOf('.') + 1).toLowerCase();
  const types: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    pdf: 'application/pdf',
    json: 'application/json',
    txt: 'text/plain',
    csv: 'text/csv',
    html: 'text/html',
    xml: 'application/xml',
    zip: 'application/zip',
  };
  return types[ext] ?? 'application/octet-stream';
}

/** The cookies of each place, in memory: by repo, place and origin. */
const jars = new Map<string, Map<string, string>>();
const jarKey = (repoId: string, place: string | null, origin: string) =>
  `${repoId}\n${place}\n${origin}`;

/** The Cookie header of a place for an origin, or null. */
export function cookieHeader(repoId: string, place: string | null, origin: string): string | null {
  const jar = jars.get(jarKey(repoId, place, origin));
  if (!jar || jar.size === 0) return null;
  return [...jar].map(([n, v]) => `${n}=${v}`).join('; ');
}

/** Keep the cookies of an answer (Set-Cookie): a cookie with Max-Age=0 or a past date goes. */
export function keepCookies(
  repoId: string,
  place: string | null,
  origin: string,
  headers: ReadonlyArray<readonly [string, string]>,
): void {
  const key = jarKey(repoId, place, origin);
  const jar = jars.get(key) ?? new Map<string, string>();
  for (const [n, v] of headers) {
    if (n.toLowerCase() !== 'set-cookie') continue;
    const [pair, ...attrs] = v.split(';');
    const eq = pair?.indexOf('=') ?? -1;
    if (!pair || eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    const gone = attrs.some((a) => {
      const [k, x] = a.split('=').map((s) => s.trim());
      if (k?.toLowerCase() === 'max-age') return Number(x) <= 0;
      if (k?.toLowerCase() === 'expires') return Date.parse(x ?? '') < Date.now();
      return false;
    });
    if (gone) jar.delete(name);
    else jar.set(name, value);
  }
  if (jar.size > 0) jars.set(key, jar);
  else jars.delete(key);
}

/** Forget the cookies of a repo (of one place, or of each). */
export function clearCookies(repoId: string, place?: string | null): number {
  let n = 0;
  for (const k of [...jars.keys()])
    if (
      k.startsWith(`${repoId}\n`) &&
      (place === undefined || k.startsWith(`${repoId}\n${place}\n`))
    ) {
      n += jars.get(k)?.size ?? 0;
      jars.delete(k);
    }
  return n;
}

/** The next hop of a redirect, or null: the address, the method and the body. */
export function redirectOf(
  answer: NetAnswer,
  url: string,
  method: string,
): { url: string; method: string; keepBody: boolean } | null {
  if (![301, 302, 303, 307, 308].includes(answer.status)) return null;
  const location = answer.headers.find(([n]) => n.toLowerCase() === 'location')?.[1];
  if (!location) return null;
  let next: URL;
  try {
    next = new URL(location, url);
  } catch {
    return null;
  }
  if (next.protocol !== 'http:' && next.protocol !== 'https:') return null;
  const toGet =
    answer.status === 303 ||
    ((answer.status === 301 || answer.status === 302) && method !== 'GET' && method !== 'HEAD');
  return { url: next.href, method: toGet ? 'GET' : method, keepBody: !toGet };
}

/**
 * The headers of a redirect to another origin: no Authorization, no Cookie,
 * and no header that names a secret or a signature. The new host gets none of them.
 */
export function headersForHop(
  headers: ReadonlyArray<readonly [string, string]>,
  sameOrigin: boolean,
  keepBody: boolean,
): Array<[string, string]> {
  return headers
    .filter(([n, v]) => {
      const name = n.toLowerCase();
      if (!keepBody && (name === 'content-type' || name === 'content-length')) return false;
      if (sameOrigin) return true;
      return name !== 'authorization' && name !== 'cookie' && !/\{\{(secret|sign):/.test(v);
    })
    .map(([n, v]) => [n, v] as [string, string]);
}

/** A send failed for the network (not a consent, a refusal or a wrong request): a retry can help. */
export function retryable(code: string): boolean {
  return ![
    'E_DENIED',
    'E_INVALID',
    'E_CONFIRM_DENIED',
    'E_UNKNOWN_CALL',
    'E_LIMIT',
    'E_NOT_FOUND',
    'E_CANCELLED',
  ].includes(code);
}
