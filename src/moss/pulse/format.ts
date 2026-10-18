/**
 * The files of Pulse, as plain text in the repo (git keeps their versions).
 *
 * A request is one `.http` file:
 *
 *     # Get one order
 *     GET {{base}}/orders/{{id}}
 *     Accept: application/json
 *     Authorization: Bearer {{secret:shop.token}}
 *
 *     {"optional": "body after one empty line"}
 *
 *     > status == 200
 *     > body.id == {{id}}
 *     > time < 500 ms
 *
 * - The first `#` line is the title. Other `#` lines before the request are notes.
 * - Then the method and the address, the headers (`Name: value`), an empty
 *   line and the body. Lines that start with `>` are checks (checks.ts).
 * - `{{name}}` takes its value from the place (a `<place>.values` file);
 *   `{{secret:name}}` stays as it is: Rumi puts in the value of its vault.
 *
 * A place is a `<place>.values` file with `name = value` lines and `#`
 * comments. Pulse reads the file of the place in the folder of the request
 * and in each folder above it; a value in a nearer file wins.
 *
 * All functions here are pure.
 */

/** A value of the place in a text: {{name}}. */
export const VALUE = /\{\{\s*([A-Za-z_][\w.-]*)\s*\}\}/g;
/** A secret of the Rumi vault in a text: {{secret:name}} (the names of user secrets of Rumi). */
export const SECRET = /\{\{secret:([a-z0-9][a-z0-9._-]{0,63})\}\}/g;
/** A word of a method of HTTP. */
const METHOD = /^[A-Za-z]{2,20}$/;
/** A header: a token, a colon, its value. */
const HEADER = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+)\s*:\s?(.*)$/;
/** Characters that hide or turn text around: C1 controls, zero-width marks, bidi controls, BOM. */
export const HIDDEN = /[\u0080-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;

export interface Problem {
  /** The line (1-based), or 0 for the whole file. */
  line: number;
  text: string;
}

export interface RequestDoc {
  title: string | null;
  titleLine: number | null;
  method: string | null;
  /** The address as written, with its {{values}}. */
  url: string | null;
  requestLine: number | null;
  headers: Array<{ name: string; value: string; line: number }>;
  body: string | null;
  /** The first and the last line of the body. */
  bodyLines: [number, number] | null;
  checks: Array<{ text: string; line: number }>;
  problems: Problem[];
  /** The line before which the answer opens: the first check, or the line after the last one. */
  answerAt: number;
  /** The number of lines of the file. */
  lines: number;
}

/** True for the file of a request. */
export function isRequestPath(path: string): boolean {
  return path.toLowerCase().endsWith('.http');
}

/** True for the file of a place. */
export function isPlacePath(path: string): boolean {
  return /(^|\/)[^/]+\.values$/i.test(path);
}

/** The name of the place of a `.values` file: "requests/local.values" gives "local". */
export function placeOfFile(path: string): string | null {
  const m = /(?:^|\/)([^/]+)\.values$/i.exec(path);
  return m ? (m[1] as string) : null;
}

/** The folder of a path ("" for a file at the root). */
export function dirOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

/** The name of a file without its folders. */
export function baseOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/** Read the text of a request file. */
export function parseRequest(text: string): RequestDoc {
  const lines = text.split(/\r?\n/);
  // A last line break makes no line of its own.
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  const doc: RequestDoc = {
    title: null,
    titleLine: null,
    method: null,
    url: null,
    requestLine: null,
    headers: [],
    body: null,
    bodyLines: null,
    checks: [],
    problems: [],
    answerAt: lines.length + 1,
    lines: lines.length,
  };
  let i = 0;
  const at = (n: number) => (lines[n] ?? '').trim();

  // The title and the notes.
  while (i < lines.length && (at(i) === '' || at(i).startsWith('#'))) {
    if (at(i).startsWith('#') && doc.title === null) {
      doc.title = at(i).replace(/^#+\s*/, '');
      doc.titleLine = i + 1;
    }
    i++;
  }

  // The method and the address.
  if (i < lines.length && !at(i).startsWith('>')) {
    const line = at(i);
    const m = /^(\S+)\s+(\S.*)$/.exec(line);
    if (m && METHOD.test(m[1] as string) && !/^[a-z][\w+.-]*:\/\//i.test(m[1] as string)) {
      doc.method = (m[1] as string).toUpperCase();
      doc.url = (m[2] as string).trim();
    } else if (/^(https?:\/\/|\{\{)/i.test(line)) {
      doc.method = 'GET';
      doc.url = line;
    } else {
      doc.problems.push({
        line: i + 1,
        text: `Line ${i + 1}: write the method and the address, for example GET https://example.com/`,
      });
    }
    doc.requestLine = i + 1;
    i++;
  }
  if (doc.requestLine === null)
    doc.problems.push({
      line: 0,
      text: 'Write the method and the address under the title, for example GET https://example.com/',
    });

  // The headers, up to an empty line or a check.
  while (i < lines.length && at(i) !== '' && !at(i).startsWith('>')) {
    const raw = lines[i] as string;
    if (raw.trim().startsWith('#')) {
      i++;
      continue;
    }
    const m = HEADER.exec(raw.trim());
    if (m) doc.headers.push({ name: m[1] as string, value: (m[2] as string).trim(), line: i + 1 });
    else
      doc.problems.push({
        line: i + 1,
        text: `Line ${i + 1} is not a header. Write a header as Name: value.`,
      });
    i++;
  }

  // The body: after one empty line, up to the first check.
  while (i < lines.length && at(i) === '') i++;
  const bodyStart = i;
  while (i < lines.length && !at(i).startsWith('>')) i++;
  let bodyEnd = i - 1;
  while (bodyEnd >= bodyStart && at(bodyEnd) === '') bodyEnd--;
  if (bodyEnd >= bodyStart) {
    doc.body = lines.slice(bodyStart, bodyEnd + 1).join('\n');
    doc.bodyLines = [bodyStart + 1, bodyEnd + 1];
  }

  // The checks, with empty lines and notes between them.
  for (; i < lines.length; i++) {
    const t = at(i);
    if (t === '' || t.startsWith('#')) continue;
    if (t.startsWith('>')) doc.checks.push({ text: t.slice(1).trim(), line: i + 1 });
    else
      doc.problems.push({
        line: i + 1,
        text: `Line ${i + 1}: after the checks, each line starts with >.`,
      });
  }
  const first = doc.checks[0];
  if (first) doc.answerAt = first.line;
  return doc;
}

/** The names of the secrets of a text, each once, in their order. */
export function secretsIn(...texts: ReadonlyArray<string | null | undefined>): string[] {
  const out: string[] = [];
  for (const t of texts) {
    if (!t) continue;
    for (const m of t.matchAll(SECRET)) if (!out.includes(m[1] as string)) out.push(m[1] as string);
  }
  return out;
}

/** The names of the values of a text ({{name}}, not the secrets), each once. */
export function valuesIn(...texts: ReadonlyArray<string | null | undefined>): string[] {
  const out: string[] = [];
  for (const t of texts) {
    if (!t) continue;
    for (const m of t.matchAll(VALUE)) if (!out.includes(m[1] as string)) out.push(m[1] as string);
  }
  return out;
}

// ---- Places ------------------------------------------------------------------------------------

export interface ValuesFile {
  values: Map<string, string>;
  /** Each value with its line (1-based). */
  rows: Array<{ name: string; value: string; line: number }>;
  problems: Problem[];
}

/** Read a `.values` file: `name = value` lines, `#` comments and empty lines. */
export function parseValues(text: string): ValuesFile {
  const out: ValuesFile = { values: new Map(), rows: [], problems: [] };
  text.split(/\r?\n/).forEach((raw, i) => {
    const t = raw.trim();
    if (t === '' || t.startsWith('#')) return;
    const m = /^([A-Za-z_][\w.-]*)\s*=\s?(.*)$/.exec(t);
    if (!m) {
      out.problems.push({ line: i + 1, text: `Line ${i + 1}: write a value as name = value.` });
      return;
    }
    const name = m[1] as string;
    const value = (m[2] as string).trim();
    out.values.set(name, value);
    out.rows.push({ name, value, line: i + 1 });
  });
  return out;
}

/** The places of a repo, from the names of its `.values` files: "local" first, then by name. */
export function placesIn(paths: readonly string[]): string[] {
  const names = new Set<string>();
  for (const p of paths) {
    const name = isPlacePath(p) ? placeOfFile(p) : null;
    if (name) names.add(name);
  }
  return [...names].sort((a, b) => (a === 'local' ? -1 : b === 'local' ? 1 : a.localeCompare(b)));
}

/** The files of a place for a request: in its folder and in each folder above it, the nearest first. */
export function placeFilesFor(
  requestPath: string,
  paths: readonly string[],
  place: string,
): string[] {
  const have = new Set(paths);
  const out: string[] = [];
  let dir = dirOf(requestPath);
  for (;;) {
    const file = dir ? `${dir}/${place}.values` : `${place}.values`;
    if (have.has(file)) out.push(file);
    if (!dir) break;
    dir = dirOf(dir);
  }
  return out;
}

/** The values of a place from its files (the nearest first): a nearer file wins. */
export function mergeValues(files: ReadonlyArray<ValuesFile>): Map<string, string> {
  const out = new Map<string, string>();
  for (let i = files.length - 1; i >= 0; i--)
    for (const [k, v] of (files[i] as ValuesFile).values) out.set(k, v);
  return out;
}

/** Put the values of a place in a text. The secrets stay. Returns the names with no value too. */
export function fillValues(
  text: string,
  values: ReadonlyMap<string, string>,
): { text: string; missing: string[] } {
  const missing: string[] = [];
  const filled = text.replace(VALUE, (all, name: string) => {
    const v = values.get(name);
    if (v === undefined) {
      if (!missing.includes(name)) missing.push(name);
      return all;
    }
    return v;
  });
  return { text: filled, missing };
}

/** The request to send: the values of the place are in it, the secrets are still names. */
export interface BuiltRequest {
  method: string;
  url: string;
  headers: Array<[string, string]>;
  body: string | null;
  /** The origin of the address, for example "https://api.shop.dev". */
  origin: string;
  /** The host for people, for example "api.shop.dev" or "localhost:8080". */
  host: string;
  secrets: string[];
}

export type BuildResult = { ok: true; request: BuiltRequest } | { ok: false; problem: string };

/** The host of an origin for people: no scheme, the port only when it is not the usual one. */
export function hostLabel(url: URL): string {
  return url.host;
}

/**
 * Build the request of a file with the values of a place. A value that is
 * missing stops it with a clear line ("No value for id in local.values").
 */
export function buildRequest(
  doc: RequestDoc,
  values: ReadonlyMap<string, string>,
  place: string | null,
): BuildResult {
  const problem = doc.problems[0];
  if (problem) return { ok: false, problem: problem.text };
  if (!doc.method || !doc.url)
    return { ok: false, problem: 'Write the method and the address under the title.' };
  const parts = [doc.url, ...doc.headers.map((h) => h.value), doc.body ?? ''];
  const missing = valuesIn(...parts).filter((n) => !values.has(n));
  if (missing.length > 0) {
    const name = missing[0] as string;
    return {
      ok: false,
      problem: place
        ? `No value for ${name} in ${place}.values`
        : `No value for ${name}: this repo has no .values file yet.`,
    };
  }
  // A value is plain text: a {{…}} in it would hide a secret or a value behind a plain name.
  const held = valuesIn(...parts).find((n) => values.get(n)?.includes('{{'));
  if (held !== undefined)
    return {
      ok: false,
      problem: 'A value cannot hold {{ … }}. Write {{secret:name}} in the request itself.',
    };
  const url = fillValues(doc.url, values).text.trim();
  if (HIDDEN.test(url))
    return {
      ok: false,
      problem: 'The address has a hidden character (a control, a zero-width or a bidi mark).',
    };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, problem: `The address is not complete: ${url}` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    return { ok: false, problem: 'Pulse sends only http and https requests.' };
  // A user part ("user:password@") hides the host behind a name: refuse it.
  if (parsed.username !== '' || parsed.password !== '' || authorityOf(url).includes('@'))
    return { ok: false, problem: 'Put the user in an Authorization header.' };
  const headers = doc.headers.map(
    (h) => [h.name, fillValues(h.value, values).text] as [string, string],
  );
  const body = doc.body === null ? null : fillValues(doc.body, values).text;
  return {
    ok: true,
    request: {
      method: doc.method,
      url,
      headers,
      body,
      origin: parsed.origin,
      host: hostLabel(parsed),
      secrets: secretsIn(url, ...headers.map(([, v]) => v), body),
    },
  };
}

/** The authority of an address as written: "user@host:8080" in "https://user@host:8080/x". */
export function authorityOf(url: string): string {
  const m = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]*)/.exec(url);
  return m ? (m[1] as string) : '';
}

/** The address with its values, for the quiet gloss after the request line ("→ https://…"). */
export function addressWith(doc: RequestDoc, values: ReadonlyMap<string, string>): string | null {
  if (!doc.url) return null;
  const { text, missing } = fillValues(doc.url, values);
  return missing.length > 0 ? null : text;
}

/** The parts of an address: plain text, a value (its name and its value), or a secret. */
export type AddressPart =
  | { kind: 'text'; text: string }
  | { kind: 'value'; name: string; value: string | null }
  | { kind: 'secret'; name: string };

/** Split a text into its plain parts, its values and its secrets. */
export function partsOf(text: string, values: ReadonlyMap<string, string>): AddressPart[] {
  const out: AddressPart[] = [];
  const re = /\{\{secret:([a-z0-9][a-z0-9._-]{0,63})\}\}|\{\{\s*([A-Za-z_][\w.-]*)\s*\}\}/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    const at = m.index ?? 0;
    if (at > last) out.push({ kind: 'text', text: text.slice(last, at) });
    if (m[1]) out.push({ kind: 'secret', name: m[1] });
    else
      out.push({ kind: 'value', name: m[2] as string, value: values.get(m[2] as string) ?? null });
    last = at + m[0].length;
  }
  if (last < text.length) out.push({ kind: 'text', text: text.slice(last) });
  return out;
}

/** The title of a request for lists: its title line, or its file name without ".http". */
export function titleOf(doc: RequestDoc, path: string): string {
  return doc.title || baseOf(path).replace(/\.http$/i, '');
}

/** A new request file: the title, an address with a value of the place, and one check. */
export function newRequestText(title: string): string {
  return `# ${title}\nGET {{base}}/\nAccept: application/json\n\n> status == 200\n`;
}

/** A name for a new request file that is not taken: "new-request.http", "new-request-2.http"… */
export function freeName(dir: string, taken: ReadonlySet<string>): string {
  const at = (n: number) => `${dir ? `${dir}/` : ''}new-request${n > 1 ? `-${n}` : ''}.http`;
  let n = 1;
  while (taken.has(at(n))) n++;
  return at(n);
}

/**
 * The format of the files, in plain words, for the README and the ⓘ card.
 * Each line is short; the example is a real file.
 */
export const FORMAT_LINES: readonly string[] = [
  '# Get one order',
  'GET {{base}}/orders/{{id}}',
  'Accept: application/json',
  'Authorization: Bearer {{secret:shop.token}}',
  '',
  '> status == 200',
  '> body.id == {{id}}',
  '> time < 500 ms',
];
