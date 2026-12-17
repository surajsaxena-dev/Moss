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
 * A request can say more, each part optional:
 *
 *     # Create a payment link
 *     # @timeout 10 s
 *     # @redirects off
 *     < {%
 *     request.variables.set('id', crypto.randomUUID());
 *     %}
 *     POST {{base}}/payment-links
 *     Content-Type: multipart/form-data
 *
 *     title = Spring sale
 *     logo < ./images/logo.png; type=image/png
 *
 *     > status == 201
 *     > {%
 *     client.global.set('link', response.body.id);
 *     %}
 *
 * - Settings: `# @name value` lines above the request line. Pulse knows
 *   @timeout (10 s, 500 ms), @redirects (0 to 20, or off), @cookies (on, off),
 *   @retry (0 to 3), @encode (on, off) and @token (`./login.http
 *   body.access_token`: {{token}} takes that value of the answer of the
 *   login request).
 * - Scripts: a `< {% … %}` block above the request line runs before it; a
 *   `> {% … %}` block after the body runs after the answer. `< ./file.js`
 *   and `> ./file.js` name a script file instead. One of each at most.
 * - A multipart body (Content-Type: multipart/form-data) has one part per
 *   line: `name = value`, or `name < ./path` for a file.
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

/** The settings of a request, from its `# @name value` lines. A setting that is not there is the default. */
export interface RequestSettings {
  /** `# @timeout 10 s`: the longest wait for the answer, in ms. */
  timeoutMs?: number;
  /** `# @redirects 5`: the most redirects to follow. 0 (`off`) follows none. */
  redirects?: number;
  /** `# @cookies off` or `on`. */
  cookies?: boolean;
  /** `# @retry 1`: the sends after a failure, 0 to 3. */
  retry?: number;
  /** `# @encode off` or `on`. */
  encode?: boolean;
  /**
   * `# @token ./login.http body.access_token`: the value {{token}} comes from
   * the answer of another request (its path as written, next to this file),
   * at a body path as a check writes it.
   */
  token?: TokenSetting;
}

/** Where {{token}} comes from: a login request and a path in the body of its answer. */
export interface TokenSetting {
  /** The login request, as written: "./login.http" or "../auth/login.http". */
  path: string;
  /** The path in the body of its answer, as written: "body.access_token". */
  from: string;
}

/** The names of the settings, as a file writes them after "@". */
export const SETTING_NAMES = [
  'timeout',
  'redirects',
  'cookies',
  'retry',
  'encode',
  'token',
] as const;
export type SettingName = (typeof SETTING_NAMES)[number];

/** A script of a request: a block in the file, or a link to a script file. */
export type ScriptRef =
  | {
      kind: 'inline';
      code: string;
      /** The line that opens the block ("< {%") and the line that closes it ("%}"). */
      lines: [number, number];
    }
  | { kind: 'file'; path: string; line: number };

/** A part of a multipart body: a value, or a file (its path as written). */
export interface MultipartPart {
  name: string;
  value?: string;
  file?: string;
  /** The media type of a file part: `; type=image/png`. */
  type?: string;
  line: number;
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
  /** The settings of the `# @name value` lines. */
  settings: RequestSettings;
  /** The lines of the settings (1-based), a bad one too. */
  settingLines: number[];
  /** The script that runs before the request, or null. */
  pre: ScriptRef | null;
  /** The script that runs after the answer, or null. */
  post: ScriptRef | null;
  /** The parts of a multipart body, or null when the body is not multipart. */
  parts: MultipartPart[] | null;
}

/** The forms of the settings, for a setting that Pulse does not know. */
const SETTING_FORMS = '@timeout, @redirects, @cookies, @retry, @encode, @token';
/** A setting line: "# @timeout 10 s". */
const SETTING = /^#+\s*@([A-Za-z][\w-]*)(?:\s+(.*))?$/;
/** A link to a script file: "./scripts/sign.pre.js". */
const SCRIPT_FILE = /^\.\.?\/\S+\.[cm]?js$/i;
/** The longest timeout: the kernel waits a little longer for its call. */
const MAX_TIMEOUT_MS = 120_000;
const MAX_REDIRECTS = 20;
const MAX_RETRY = 3;

function isSettingName(name: string): name is SettingName {
  return (SETTING_NAMES as readonly string[]).includes(name);
}

/** The number of edits between two short words. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++)
      next[j] = Math.min(
        (row[j] as number) + 1,
        (next[j - 1] as number) + 1,
        (row[j - 1] as number) + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    row = next;
  }
  return row[b.length] as number;
}

/** True for a name close to a setting ("@timout", "@redirect"): a typo, not a note. */
function nearSetting(name: string): boolean {
  return SETTING_NAMES.some(
    (s) => (name.length >= 3 && s.startsWith(name.slice(0, 3))) || distance(name, s) <= 2,
  );
}

/**
 * The repo path of a file that a request names, from the folder of the
 * request: "./login.http" next to "api/orders/get.http" is "api/orders/login.http".
 * Null when the path leaves the repo.
 */
export function pathFrom(requestPath: string, rel: string): string | null {
  const dir = dirOf(requestPath);
  const out = dir ? dir.split('/') : [];
  for (const part of rel.split('/')) {
    if (part === '' || part === '.') continue;
    if (part !== '..') out.push(part);
    else if (out.length === 0) return null;
    else out.pop();
  }
  return out.join('/');
}

/** The file of a body that is one line "< ./data.json": its path as written, or null for a text. */
export function bodyFileOf(body: string | null | undefined): string | null {
  return /^\s*<[ \t]+(\S[^\r\n]*?)\s*$/.exec(body ?? '')?.[1] ?? null;
}

/** True for a file outside the repo, by its full path or from your home folder. */
export const isOutside = (path: string) => path.startsWith('/') || path.startsWith('~/');

/**
 * The file that a request sends: "~/…" and a full path as they are, else
 * from the folder of the request. Null when a path with ".." leaves the repo.
 */
export function sentFile(requestPath: string, file: string): string | null {
  return isOutside(file) ? file : pathFrom(requestPath, file);
}

/** How a request file names a file of the repo: "api/data.json" for "api/a.http" is "./data.json". */
export function fileFrom(requestPath: string, file: string): string {
  if (isOutside(file)) return file;
  const from = dirOf(requestPath).split('/').filter(Boolean);
  const to = file.split('/').filter((p) => p !== '' && p !== '.');
  let same = 0;
  while (same < from.length && same < to.length - 1 && from[same] === to[same]) same++;
  return `${'../'.repeat(from.length - same) || './'}${to.slice(same).join('/')}`;
}

/** Read a token setting: "./login.http body.access_token". `self` is the path of the request, when known. */
function readToken(
  raw: string,
  self: string | null,
): { value: TokenSetting } | { problem: string } {
  const words = raw.trim().split(/\s+/).filter(Boolean);
  const [path, from] = words;
  if (words.length !== 2 || !path || !from)
    return {
      problem:
        'write @token as the login request and a body path, for example @token ./login.http body.access_token.',
    };
  if (!/^\.\.?\/\S+\.http$/i.test(path))
    return { problem: 'write the login request of @token as ./login.http or ../login.http.' };
  if (self !== null) {
    const target = pathFrom(self, path);
    if (target === null) return { problem: 'the login request of @token is outside the repo.' };
    if (target === self) return { problem: '@token names this request. Name the login request.' };
  }
  if (from.includes('[*]'))
    return { problem: 'a token is one value: write body.items[0].token, not [*].' };
  if (!/^body(?:\.[A-Za-z_$][\w$-]*|\[\d+\])*$/.test(from))
    return { problem: 'write the body path of @token as body or body.access_token.' };
  return { value: { path, from } };
}

/** Read the value of one setting: its value, or the words of its problem. */
function readSetting(
  name: SettingName,
  raw: string,
  self: string | null,
): { value: number | boolean | TokenSetting } | { problem: string } {
  const v = raw.trim().toLowerCase();
  switch (name) {
    case 'token':
      return readToken(raw, self);
    case 'timeout': {
      const m = /^(\d+(?:\.\d+)?)\s*(ms|s)$/.exec(v);
      const ms = m ? Number(m[1]) * (m[2] === 's' ? 1000 : 1) : Number.NaN;
      return ms >= 1 && ms <= MAX_TIMEOUT_MS
        ? { value: Math.round(ms) }
        : { problem: 'write the timeout as 10 s or 500 ms, up to 120 s.' };
    }
    case 'redirects':
      if (v === 'off') return { value: 0 };
      return /^\d+$/.test(v) && Number(v) <= MAX_REDIRECTS
        ? { value: Number(v) }
        : { problem: 'write @redirects as a number from 0 to 20, or off.' };
    case 'retry':
      return /^\d$/.test(v) && Number(v) <= MAX_RETRY
        ? { value: Number(v) }
        : { problem: 'write @retry as a number from 0 to 3.' };
    case 'cookies':
    case 'encode':
      return v === 'on' || v === 'off'
        ? { value: v === 'on' }
        : { problem: `write @${name} on or @${name} off.` };
  }
}

/** Put the value of a setting in the settings. */
function assignSetting(
  s: RequestSettings,
  name: SettingName,
  value: number | boolean | TokenSetting,
): void {
  if (name === 'timeout') s.timeoutMs = value as number;
  else if (name === 'redirects') s.redirects = value as number;
  else if (name === 'retry') s.retry = value as number;
  else if (name === 'cookies') s.cookies = value as boolean;
  else if (name === 'encode') s.encode = value as boolean;
  else s.token = value as TokenSetting;
}

/**
 * Read a script at line i (0-based): a block from "< {%" to "%}" (or on one
 * line), or a link to a file. `open` is true for a block with no "%}".
 */
function readScript(
  lines: readonly string[],
  i: number,
  sign: '<' | '>',
): { ref: ScriptRef | null; next: number; problem: string | null; open: boolean } {
  const rest = (lines[i] ?? '').trim().slice(1).trim();
  if (rest.startsWith('{%')) {
    const first = rest.slice(2).trim();
    if (first.endsWith('%}'))
      return {
        ref: { kind: 'inline', code: first.slice(0, -2).trim(), lines: [i + 1, i + 1] },
        next: i + 1,
        problem: null,
        open: false,
      };
    const code: string[] = first === '' ? [] : [first];
    for (let j = i + 1; j < lines.length; j++) {
      const raw = (lines[j] as string).trimEnd();
      if (raw.endsWith('%}')) {
        const before = raw.slice(0, -2).trimEnd();
        if (before.trim() !== '') code.push(before);
        return {
          ref: { kind: 'inline', code: code.join('\n'), lines: [i + 1, j + 1] },
          next: j + 1,
          problem: null,
          open: false,
        };
      }
      code.push(lines[j] as string);
    }
    return {
      ref: null,
      next: lines.length,
      problem: `Line ${i + 1}: close the script with %}.`,
      open: true,
    };
  }
  if (SCRIPT_FILE.test(rest))
    return {
      ref: { kind: 'file', path: rest, line: i + 1 },
      next: i + 1,
      problem: null,
      open: false,
    };
  return {
    ref: null,
    next: i + 1,
    problem: `Line ${i + 1}: write a script as ${sign} {% … %} or ${sign} ./file.js.`,
    open: false,
  };
}

/** Read one line of a multipart body: "name = value" or "name < ./file; type=image/png". */
function readPart(text: string, line: number): MultipartPart | null {
  const m = /^([^\s=<]+)\s*([=<])\s*(.*)$/.exec(text);
  if (!m) return null;
  const name = m[1] as string;
  const rest = (m[3] as string).trim();
  if (m[2] === '=') return { name, value: rest, line };
  const f = /^(.+?)(?:\s*;\s*type=([^\s;]+))?$/.exec(rest);
  if (!f) return null;
  return f[2]
    ? { name, file: f[1] as string, type: f[2], line }
    : { name, file: f[1] as string, line };
}

/** True for a Content-Type of a multipart form. */
function isMultipart(value: string): boolean {
  return /^\s*multipart\/form-data\b/i.test(value);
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

/**
 * Read the text of a request file. With its path (from the root of the
 * repo), a @token that names the file itself is a problem too.
 */
export function parseRequest(text: string, path?: string): RequestDoc {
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
    settings: {},
    settingLines: [],
    pre: null,
    post: null,
    parts: null,
  };
  let i = 0;
  const at = (n: number) => (lines[n] ?? '').trim();
  const problem = (line: number, text: string) =>
    doc.problems.push({ line, text: `Line ${line}: ${text}` });
  /** A setting below the request line does nothing: say where it goes. */
  const misplaced = (n: number) => {
    const s = SETTING.exec(at(n));
    const name = s ? (s[1] as string).toLowerCase() : '';
    if (isSettingName(name)) problem(n + 1, `put @${name} above the request line.`);
  };
  /** The first line of each setting. */
  const seen = new Map<string, number>();
  /** A script with no "%}" took the rest of the file. */
  let swallowed = false;

  // The title, the notes, the settings and the script before the request.
  while (i < lines.length) {
    const t = at(i);
    if (t === '') {
      i++;
      continue;
    }
    if (t.startsWith('#')) {
      const s = SETTING.exec(t);
      const name = s ? (s[1] as string).toLowerCase() : null;
      if (s && name && isSettingName(name)) {
        doc.settingLines.push(i + 1);
        const before = seen.get(name);
        if (before !== undefined) problem(i + 1, `@${name} is already set on line ${before}.`);
        else {
          seen.set(name, i + 1);
          const r = readSetting(name, s[2] ?? '', path ?? null);
          if ('problem' in r) problem(i + 1, r.problem);
          else assignSetting(doc.settings, name, r.value);
        }
      } else if (s && name && nearSetting(name)) {
        problem(i + 1, `Pulse knows these settings: ${SETTING_FORMS}.`);
      } else if (doc.title === null) {
        doc.title = t.replace(/^#+\s*/, '');
        doc.titleLine = i + 1;
      }
      i++;
      continue;
    }
    if (t.startsWith('<')) {
      const r = readScript(lines, i, '<');
      if (r.problem) doc.problems.push({ line: i + 1, text: r.problem });
      if (r.ref) {
        if (doc.pre) problem(i + 1, 'a request runs one script before it.');
        else doc.pre = r.ref;
      }
      swallowed = r.open;
      i = r.next;
      continue;
    }
    break;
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
  if (doc.requestLine === null && !swallowed)
    doc.problems.push({
      line: 0,
      text: 'Write the method and the address under the title, for example GET https://example.com/',
    });

  // The headers, up to an empty line or a check.
  while (i < lines.length && at(i) !== '' && !at(i).startsWith('>')) {
    const raw = lines[i] as string;
    if (raw.trim().startsWith('#')) {
      misplaced(i);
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

  // A multipart body: one part per line.
  const type = doc.headers.find((h) => h.name.toLowerCase() === 'content-type');
  if (type && isMultipart(type.value)) {
    doc.parts = [];
    const [from, to] = doc.bodyLines ?? [1, 0];
    for (let n = from; n <= to; n++) {
      const t = at(n - 1);
      if (t === '' || t.startsWith('#')) continue;
      const part = readPart(t, n);
      if (part) doc.parts.push(part);
      else problem(n, 'write a part as name = value or name < ./file.');
    }
  }

  // The checks and the script after the answer, with empty lines and notes between them.
  for (; i < lines.length; i++) {
    const t = at(i);
    if (t === '') continue;
    if (t.startsWith('#')) {
      misplaced(i);
      continue;
    }
    if (t.startsWith('>')) {
      const rest = t.slice(1).trim();
      if (rest.startsWith('{%') || SCRIPT_FILE.test(rest)) {
        const r = readScript(lines, i, '>');
        if (r.problem) doc.problems.push({ line: i + 1, text: r.problem });
        if (r.ref) {
          if (doc.post) problem(i + 1, 'a request runs one script after it.');
          else doc.post = r.ref;
        }
        i = r.next - 1;
        continue;
      }
      doc.checks.push({ text: rest, line: i + 1 });
    } else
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
  /** The text of the body; null for no body and for a multipart body (see parts). */
  body: string | null;
  /** The parts of a multipart body, with the values of the place: the page builds its bytes. */
  parts?: Array<Omit<MultipartPart, 'line'>>;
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
  if (doc.parts) {
    const parts = multipartParts(doc, values).map(({ line: _, ...p }) => p);
    return {
      ok: true,
      request: {
        method: doc.method,
        url,
        headers,
        body: null,
        parts,
        origin: parsed.origin,
        host: hostLabel(parsed),
        secrets: secretsIn(
          url,
          ...headers.map(([, v]) => v),
          ...parts.flatMap((p) => [p.value, p.file]),
        ),
      },
    };
  }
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

/** The parts of a multipart body with the values of a place in them ([] for another body). */
export function multipartParts(
  doc: RequestDoc,
  values: ReadonlyMap<string, string> = new Map(),
): MultipartPart[] {
  return (doc.parts ?? []).map((p) => {
    const out: MultipartPart = { name: fillValues(p.name, values).text, line: p.line };
    if (p.value !== undefined) out.value = fillValues(p.value, values).text;
    if (p.file !== undefined) out.file = fillValues(p.file, values).text;
    if (p.type !== undefined) out.type = p.type;
    return out;
  });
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

// ---- Writers -------------------------------------------------------------------------------------
//
// Each writer returns the new text of a file. It changes the lines it must
// and keeps every other line as it was, with its own line break.

/** A line of a file with its line break ("" for a last line with none). */
interface Row {
  text: string;
  eol: string;
}

function rowsOf(text: string): Row[] {
  const out: Row[] = [];
  let last = 0;
  for (const m of text.matchAll(/\r?\n/g)) {
    const at = m.index ?? 0;
    out.push({ text: text.slice(last, at), eol: m[0] });
    last = at + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last), eol: '' });
  return out;
}

/** Remove `remove` lines at a line (0-based) and put lines there. The end of the file stays as it was. */
function edit(text: string, at: number, remove: number, add: readonly string[]): string {
  const rows = rowsOf(text);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const bare = rows.length > 0 && (rows[rows.length - 1] as Row).eol === '';
  rows.splice(at, remove, ...add.map((t) => ({ text: t, eol })));
  rows.forEach((r, k) => {
    if (k < rows.length - 1 && r.eol === '') r.eol = eol;
  });
  const end = rows[rows.length - 1];
  if (end) end.eol = bare ? '' : end.eol || eol;
  return rows.map((r) => r.text + r.eol).join('');
}

/** Remove the lines from..to (0-based), and one empty line next to them when they stood between two. */
function cut(text: string, from: number, to: number): string {
  const rows = rowsOf(text);
  const blank = (k: number) => k >= 0 && k < rows.length && (rows[k] as Row).text.trim() === '';
  const afterEnds = to + 1 >= rows.length;
  if (blank(from - 1) && (blank(to + 1) || afterEnds))
    return edit(text, from - 1, to - from + 2, []);
  if (from === 0 && blank(to + 1)) return edit(text, 0, to + 2, []);
  return edit(text, from, to - from + 1, []);
}

/** The text of a timeout for a setting line: "10 s", or "1500 ms". */
function timeoutText(ms: number): string {
  return ms % 1000 === 0 ? `${ms / 1000} s` : `${ms} ms`;
}

/** The setting lines of settings, in the order of SETTING_NAMES. */
export function settingsLines(s: RequestSettings): string[] {
  const out: string[] = [];
  if (s.timeoutMs !== undefined) out.push(`# @timeout ${timeoutText(s.timeoutMs)}`);
  if (s.redirects !== undefined)
    out.push(`# @redirects ${s.redirects === 0 ? 'off' : s.redirects}`);
  if (s.cookies !== undefined) out.push(`# @cookies ${s.cookies ? 'on' : 'off'}`);
  if (s.retry !== undefined) out.push(`# @retry ${s.retry}`);
  if (s.encode !== undefined) out.push(`# @encode ${s.encode ? 'on' : 'off'}`);
  if (s.token !== undefined) out.push(`# @token ${s.token.path} ${s.token.from}`);
  return out;
}

/** The lines of a script block: "< {%" (or "> {%"), the code, "%}". Empty lines at its ends go. */
export function scriptLines(phase: 'pre' | 'post', code: string): string[] {
  const body = code.split(/\r?\n/);
  while (body.length > 0 && (body[0] as string).trim() === '') body.shift();
  while (body.length > 0 && (body[body.length - 1] as string).trim() === '') body.pop();
  return [`${phase === 'pre' ? '<' : '>'} {%`, ...body, '%}'];
}

/**
 * Put a script block in a file, change it, or remove it (code null or blank).
 * A block before the request goes just above the request line; a block after
 * the answer goes after the last check (or after the body). A link to a
 * script file of the same phase gives way to the block; a removal keeps a link.
 */
export function setScript(text: string, phase: 'pre' | 'post', code: string | null): string {
  const doc = parseRequest(text);
  const ref = phase === 'pre' ? doc.pre : doc.post;
  const remove = code === null || code.trim() === '';
  if (remove) return ref?.kind === 'inline' ? cut(text, ref.lines[0] - 1, ref.lines[1] - 1) : text;
  const block = scriptLines(phase, code);
  if (ref?.kind === 'inline')
    return edit(text, ref.lines[0] - 1, ref.lines[1] - ref.lines[0] + 1, block);
  if (ref?.kind === 'file') return edit(text, ref.line - 1, 1, block);
  const rows = rowsOf(text);
  if (phase === 'pre') {
    if (doc.requestLine !== null) return edit(text, doc.requestLine - 1, 0, block);
    let k = 0;
    while (k < rows.length && /^(#|$)/.test((rows[k] as Row).text.trim())) k++;
    return edit(text, k, 0, block);
  }
  const anchor =
    doc.checks.reduce((m, c) => Math.max(m, c.line), 0) ||
    doc.bodyLines?.[1] ||
    doc.headers[doc.headers.length - 1]?.line ||
    doc.requestLine ||
    rows.length;
  const before = rows[anchor - 1];
  return edit(text, anchor, 0, before && before.text.trim() !== '' ? ['', ...block] : block);
}

/**
 * Set a setting (`# @timeout 10 s`), change it, or remove it (value null).
 * A new setting goes after the other settings, or after the title. A name
 * that Pulse does not know changes nothing.
 */
export function setSetting(text: string, name: string, value: string | null): string {
  const key = name.trim().replace(/^@/, '').toLowerCase();
  if (!isSettingName(key)) return text;
  const doc = parseRequest(text);
  const rows = rowsOf(text);
  const mine = doc.settingLines.filter(
    (n) => SETTING.exec((rows[n - 1]?.text ?? '').trim())?.[1]?.toLowerCase() === key,
  );
  const line = value === null ? null : `# @${key} ${value.trim()}`.trimEnd();
  if (mine.length === 0) {
    if (line === null) return text;
    return edit(text, doc.settingLines[doc.settingLines.length - 1] ?? doc.titleLine ?? 0, 0, [
      line,
    ]);
  }
  let out = text;
  // From the bottom up: the lines above keep their numbers.
  for (let k = mine.length - 1; k >= 0; k--) {
    const n = mine[k] as number;
    out = edit(out, n - 1, 1, k === 0 && line !== null ? [line] : []);
  }
  return out;
}

/**
 * Add checks after the last check, or after the body when there is none
 * yet. A leading ">" is optional; a check that the file has already stays once.
 */
export function addChecks(text: string, lines: readonly string[]): string {
  const doc = parseRequest(text);
  const have = new Set(doc.checks.map((c) => c.text));
  const add: string[] = [];
  for (const l of lines) {
    const t = l.trim().replace(/^>\s*/, '').trim();
    if (t === '' || have.has(t)) continue;
    have.add(t);
    add.push(`> ${t}`);
  }
  if (add.length === 0) return text;
  const last = doc.checks.reduce((m, c) => Math.max(m, c.line), 0);
  if (last > 0) return edit(text, last, 0, add);
  const rows = rowsOf(text);
  const anchor =
    doc.bodyLines?.[1] ||
    doc.headers[doc.headers.length - 1]?.line ||
    doc.requestLine ||
    rows.length;
  const next = rows[anchor];
  if (next && next.text.trim() === '') return edit(text, anchor + 1, 0, add);
  return edit(text, anchor, 0, ['', ...add]);
}

/** A part of a query in the form of an address: plain text is encoded, {{values}} stay. */
function encodeQuery(s: string, name: boolean): string {
  return s
    .split(/(\{\{[^{}]*\}\})/)
    .map((part, k) =>
      k % 2 === 1
        ? part
        : part.replace(name ? /[^\w\-.~!$'()*,;:@/?]/gu : /[^\w\-.~!$'()*,;:@/?=]/gu, (c) => {
            try {
              return encodeURIComponent(c);
            } catch {
              return '%EF%BF%BD';
            }
          }),
    )
    .join('');
}

function decodeQuery(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
}

/** An address with a query parameter set (the first one of its name), or removed (value null). */
export function withQueryParam(url: string, name: string, value: string | null): string {
  const hashAt = url.indexOf('#');
  const hash = hashAt < 0 ? '' : url.slice(hashAt);
  const noHash = hashAt < 0 ? url : url.slice(0, hashAt);
  const q = noHash.indexOf('?');
  const base = q < 0 ? noHash : noHash.slice(0, q);
  const params = q < 0 ? [] : noHash.slice(q + 1).split('&');
  const pair = value === null ? null : `${encodeQuery(name, true)}=${encodeQuery(value, false)}`;
  const isIt = (p: string) => {
    const n = p.split('=')[0] as string;
    return n === name || decodeQuery(n) === name;
  };
  const out: string[] = [];
  let done = false;
  for (const p of params) {
    if (!isIt(p)) out.push(p);
    else if (pair !== null && !done) {
      out.push(pair);
      done = true;
    }
  }
  if (pair !== null && !done) out.push(pair);
  const kept = out.filter((p) => p !== '');
  return `${base}${kept.length > 0 ? `?${kept.join('&')}` : ''}${hash}`;
}

/** Set a query parameter of the address on the request line, or remove it (value null). */
export function setQueryParam(text: string, name: string, value: string | null): string {
  const doc = parseRequest(text);
  if (doc.requestLine === null || doc.url === null || doc.method === null) return text;
  const row = rowsOf(text)[doc.requestLine - 1];
  if (!row) return text;
  const at = row.text.lastIndexOf(doc.url);
  if (at < 0) return text;
  const url = withQueryParam(doc.url, name, value);
  if (url === doc.url) return text;
  const line = row.text.slice(0, at) + url + row.text.slice(at + doc.url.length);
  return edit(text, doc.requestLine - 1, 1, [line]);
}
