/**
 * Small changes of the text of a request file, for the room of Pulse: a
 * header, the body, the method, the query. A try, an idea of Assist and a
 * card of a part all change the text through these, so the same change can
 * go out as a try (the file stays) or wait in "Changes to write".
 *
 * All functions here are pure.
 */
import { lineDiff } from '../../linediff.ts';
import { parseRequest, type RequestDoc, setQueryParam } from '../format.ts';

/** One change of a request. A change with the value null removes the part. */
export type Op =
  | { kind: 'query'; name: string; value: string | null }
  | { kind: 'header'; name: string; value: string | null }
  | { kind: 'body'; value: string | null }
  | { kind: 'method'; value: string }
  | { kind: 'url'; value: string };

interface Lines {
  rows: string[];
  eol: string;
  last: boolean;
}

function linesOf(text: string): Lines {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const rows = text.split(/\r?\n/);
  const last = rows.length > 1 && rows[rows.length - 1] === '';
  if (last) rows.pop();
  return { rows, eol, last };
}

function joinLines(l: Lines): string {
  return l.rows.join(l.eol) + (l.last ? l.eol : '');
}

/** Set a header (the first one of its name), add it after the others, or remove it (value null). */
export function setHeader(text: string, name: string, value: string | null): string {
  const doc = parseRequest(text);
  if (doc.requestLine === null) return text;
  const l = linesOf(text);
  const mine = doc.headers.filter((h) => h.name.toLowerCase() === name.toLowerCase());
  if (mine.length > 0) {
    for (let k = mine.length - 1; k >= 0; k--) {
      const h = mine[k] as (typeof mine)[number];
      if (k === 0 && value !== null) l.rows[h.line - 1] = `${h.name}: ${value}`;
      else l.rows.splice(h.line - 1, 1);
    }
    return joinLines(l);
  }
  if (value === null) return text;
  const after = doc.headers[doc.headers.length - 1]?.line ?? doc.requestLine;
  l.rows.splice(after, 0, `${name}: ${value}`);
  return joinLines(l);
}

/** Set the body (after one empty line under the headers), or remove it (null or empty). */
export function setBody(text: string, body: string | null): string {
  const doc = parseRequest(text);
  if (doc.requestLine === null) return text;
  const l = linesOf(text);
  const next = body === null || body === '' ? [] : body.split(/\r?\n/);
  if (doc.bodyLines) {
    const [a, b] = doc.bodyLines;
    if (next.length > 0) l.rows.splice(a - 1, b - a + 1, ...next);
    else {
      const from = a >= 2 && (l.rows[a - 2] as string).trim() === '' ? a - 2 : a - 1;
      l.rows.splice(from, b - from);
    }
    return joinLines(l);
  }
  if (next.length === 0) return text;
  const after = doc.headers[doc.headers.length - 1]?.line ?? doc.requestLine;
  l.rows.splice(after, 0, '', ...next);
  return joinLines(l);
}

/** Change the method or the address on the request line. A file with no such line yet gets one with its address. */
export function setRequestLine(text: string, method: string | null, url: string | null): string {
  const doc = parseRequest(text);
  const l = linesOf(text);
  if (doc.requestLine === null || doc.url === null || doc.method === null) {
    if (!url) return text;
    const check = l.rows.findIndex((r) => r.trim().startsWith('>'));
    const at = doc.requestLine !== null ? doc.requestLine - 1 : check < 0 ? l.rows.length : check;
    l.rows.splice(at, doc.requestLine !== null ? 1 : 0, `${method ?? 'GET'} ${url}`);
    return joinLines(l);
  }
  const row = l.rows[doc.requestLine - 1] as string;
  const at = row.lastIndexOf(doc.url);
  const tail = at < 0 ? '' : row.slice(at + doc.url.length);
  l.rows[doc.requestLine - 1] = `${method ?? doc.method} ${url ?? doc.url}${tail}`;
  return joinLines(l);
}

/** Remove the first check with this text (without its ">"). */
export function removeCheck(text: string, check: string): string {
  const hit = parseRequest(text).checks.find((c) => c.text.trim() === check.trim());
  if (!hit) return text;
  const l = linesOf(text);
  l.rows.splice(hit.line - 1, 1);
  return joinLines(l);
}

/** Apply changes to the text of a request, in their order. */
export function applyOps(text: string, ops: readonly Op[]): string {
  let out = text;
  for (const op of ops) {
    if (op.kind === 'query') out = setQueryParam(out, op.name, op.value);
    else if (op.kind === 'header') out = setHeader(out, op.name, op.value);
    else if (op.kind === 'body') out = setBody(out, op.value);
    else if (op.kind === 'method') out = setRequestLine(out, op.value.toUpperCase(), null);
    else out = setRequestLine(out, null, op.value);
  }
  return out;
}

/**
 * A method and an address that you typed over the ones of the file. They
 * hold while the file keeps the line that they were typed over (`was`).
 */
export interface LineDraft {
  method: string;
  url: string;
  was: string;
}

/** The request line of a file as one text. */
export function lineText(doc: Pick<RequestDoc, 'method' | 'url'>): string {
  return `${doc.method ?? ''} ${doc.url ?? ''}`;
}

/** An address from a field: one line, with no spaces (a space in it becomes %20, one in a {{ value }} goes). */
export function tidyUrl(url: string): string {
  return url
    .trim()
    .split(/(\{\{[^{}]*\}\})/)
    .map((p) => p.replace(/\s+/g, p.startsWith('{{') ? '' : '%20'))
    .join('');
}

/** The changes that a typed line makes: none when the file says the same, or changed since. */
export function lineOps(doc: Pick<RequestDoc, 'method' | 'url'>, line: LineDraft | null): Op[] {
  if (!line || line.was !== lineText(doc)) return [];
  const url = tidyUrl(line.url);
  const ops: Op[] = [];
  // The address first: a file with no request line gets one with it.
  if (url !== '' && url !== doc.url) ops.push({ kind: 'url', value: url });
  if (line.method !== doc.method) ops.push({ kind: 'method', value: line.method });
  return ops;
}

/** The method and the address that a page shows: the typed ones, or the ones of the file. */
export function shownLine(
  doc: Pick<RequestDoc, 'method' | 'url'>,
  line: LineDraft | null,
): { method: string; url: string } {
  const typed = line && line.was === lineText(doc) ? line : null;
  return { method: typed?.method ?? doc.method ?? 'GET', url: typed?.url ?? doc.url ?? '' };
}

const decode = (s: string) => {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
};

/** The query of an address as name → value (the first of each name). */
export function queryMap(url: string): Map<string, string> {
  const q = url.split('#')[0]?.split('?').slice(1).join('?') ?? '';
  const out = new Map<string, string>();
  for (const p of q.split('&')) {
    if (p === '') continue;
    const eq = p.indexOf('=');
    const name = decode(eq < 0 ? p : p.slice(0, eq));
    if (!out.has(name)) out.set(name, eq < 0 ? '' : decode(p.slice(eq + 1)));
  }
  return out;
}

/** The changes of a query string ("?page=2&limit=5"): each parameter set. */
export function queryOps(query: string): Op[] {
  return [...queryMap(query.startsWith('?') ? query : `?${query}`)].map(([name, value]) => ({
    kind: 'query' as const,
    name,
    value,
  }));
}

/** A request as it went (the address with the values; the secrets still names). */
export interface SentRequest {
  method: string;
  url: string;
  headers: ReadonlyArray<readonly [string, string]>;
  body: string | null;
}

/** Headers that Rumi or the room sets: a try never writes them back. */
const OWN_HEADERS = new Set(['host', 'content-length', 'user-agent']);

/**
 * The changes that turn the request of now into a try: its method, the
 * parameters of its query, its headers and its body. A try that went to
 * another path gives null: Pulse cannot write its address back with the values.
 */
export function opsFromTry(now: SentRequest, t: SentRequest): Op[] | null {
  const pathOf = (u: string) => u.split(/[?#]/)[0] ?? u;
  if (pathOf(now.url) !== pathOf(t.url)) return null;
  const ops: Op[] = [];
  if (now.method.toUpperCase() !== t.method.toUpperCase())
    ops.push({ kind: 'method', value: t.method });
  const a = queryMap(now.url);
  const b = queryMap(t.url);
  for (const [k, v] of b) if (a.get(k) !== v) ops.push({ kind: 'query', name: k, value: v });
  for (const k of a.keys()) if (!b.has(k)) ops.push({ kind: 'query', name: k, value: null });
  const ha = new Map(now.headers.map(([n, v]) => [n.toLowerCase(), [n, v] as const]));
  const hb = new Map(t.headers.map(([n, v]) => [n.toLowerCase(), [n, v] as const]));
  for (const [k, [n, v]] of hb)
    if (!OWN_HEADERS.has(k) && ha.get(k)?.[1] !== v)
      ops.push({ kind: 'header', name: n, value: v });
  for (const [k, [n]] of ha)
    if (!OWN_HEADERS.has(k) && !hb.has(k)) ops.push({ kind: 'header', name: n, value: null });
  if ((now.body ?? '') !== (t.body ?? '')) ops.push({ kind: 'body', value: t.body });
  return ops;
}

/**
 * The lines of a change of a text for "Changes to write": each line that
 * goes (-) and comes (+), with one line around each change (=). At most
 * `max` lines.
 */
export function changeLines(
  before: string,
  after: string,
  max = 40,
): Array<['+' | '-' | '=', string]> {
  const a = before.split('\n');
  const b = after.split('\n');
  const d = lineDiff(before, after);
  const removed = new Set(d.removed);
  const added = new Set(d.added);
  const all: Array<['+' | '-' | '=', string]> = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && removed.has(i + 1)) all.push(['-', a[i++] as string]);
    else if (j < b.length && added.has(j + 1)) all.push(['+', b[j++] as string]);
    else {
      all.push(['=', a[i] ?? '']);
      i++;
      j++;
    }
  }
  const isChange = (k: number) => {
    const row = all[k];
    return !!row && row[0] !== '=';
  };
  return all
    .filter(
      ([kind, line], k) =>
        kind !== '=' || ((isChange(k - 1) || isChange(k + 1)) && line.trim() !== ''),
    )
    .slice(0, max);
}
