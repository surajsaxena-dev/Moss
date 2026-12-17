/**
 * cURL in Pulse: read a pasted curl command, find the secrets in it, and
 * write a request back as curl, fetch or Python.
 *
 * - parseCurl reads the bash form ('…', "…", $'…', \ at the end of a line)
 *   and the cmd form that browsers copy for Windows (^" … ^", ^ at the end
 *   of a line). The word "curl" and a "$ " prompt are optional.
 * - The flags that Pulse cannot follow give a note; nothing is left out
 *   without one, except the flags that only change what curl prints.
 * - sniffSecrets finds the values that belong in the vault: Authorization,
 *   keys and tokens in headers, session cookies, the password of -u, and
 *   tokens in the query. useVault puts {{secret:name}} in their place.
 * - The writers keep {{name}} and {{secret:name}} as they are: they never
 *   fill in a value.
 *
 * - A file (-d @file, --data-binary @file, --json @file, -T file, -F
 *   name=@file) keeps its path: the body is the line "< path", as in a
 *   request file, and Enigma reads the file when the request goes. A path
 *   with no "/" or "~/" in front is from the root of the repo.
 *
 * All functions here are pure.
 */
import {
  bodyFileOf,
  fileFrom,
  type RequestSettings,
  scriptLines,
  sentFile,
  settingsLines,
} from './format.ts';
import { parseJson } from './json.ts';

/** A part of a multipart form: a value, or a file (its path). */
export interface CurlPart {
  name: string;
  value?: string;
  file?: string;
  type?: string;
}

export type BodyKind = 'none' | 'json' | 'text' | 'form' | 'multipart' | 'file';

export interface CurlRequest {
  method: string;
  url: string;
  headers: Array<[string, string]>;
  body: string | null;
  bodyKind: BodyKind;
  parts?: CurlPart[];
  settings: { followRedirects?: boolean; timeoutMs?: number };
}

/** A flag that Pulse left out or changed, and why. */
export interface CurlNote {
  flag: string;
  text: string;
}

/** A value of a request that belongs in the vault. */
export interface SniffedSecret {
  where: 'header' | 'cookie' | 'user' | 'query';
  /** The header, the cookie, "password" (for -u), or the query parameter. */
  name: string;
  /**
   * The text in the request, as it stands there. For -u it is the Basic
   * token (the base64 of user:password): Rumi puts the text of a secret in
   * the header as it is.
   */
  value: string;
  /** A name for the vault: "payments.token". */
  suggest: string;
}

export type CurlResult =
  | { ok: true; request: CurlRequest; notes: CurlNote[]; secrets: SniffedSecret[] }
  | { ok: false; problem: string };

/** A request to write as curl, fetch or Python. */
export interface PlainRequest {
  method: string;
  url: string;
  headers: ReadonlyArray<readonly [string, string]>;
  body: string | null;
  /** The parts of a multipart body: they take the place of the body. */
  parts?: ReadonlyArray<CurlPart>;
}

/** The name of a secret of the vault. */
const SECRET_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const FILE_NOTE =
  'Pulse sends a file as the whole body or as a part of a form. Write its text here.';

/** The path of a file in a paste: "$HOME/x" is "~/x", and "./x" is "x". */
const fileOf = (path: string) =>
  path
    .trim()
    .replace(/^\$(?:HOME|\{HOME\})\//, '~/')
    .replace(/^(?:\.\/)+/, '');

// ---- The words of a command line ----------------------------------------------------------------

/** The length of a line break at i: 2 for \r\n, 1 for \n, else 0. */
function breakAt(s: string, i: number): number {
  if (s[i] === '\n') return 1;
  if (s[i] === '\r' && s[i + 1] === '\n') return 2;
  return 0;
}

/** A $'…' string: the escapes of C (\n, \t, \xNN, \uNNNN…), from i (after the quote). */
function ansiC(s: string, i: number): { text: string; next: number; open: boolean } {
  let out = '';
  let bytes: number[] = [];
  // \xNN and octal escapes are bytes: a run of them is UTF-8.
  const flush = () => {
    if (bytes.length === 0) return;
    out += new TextDecoder().decode(Uint8Array.from(bytes));
    bytes = [];
  };
  const SIMPLE: Record<string, string> = {
    n: '\n',
    t: '\t',
    r: '\r',
    a: '\x07',
    b: '\b',
    e: '\x1b',
    E: '\x1b',
    f: '\f',
    v: '\v',
    '\\': '\\',
    "'": "'",
    '"': '"',
    '?': '?',
  };
  while (i < s.length) {
    const c = s[i] as string;
    if (c === "'") {
      flush();
      return { text: out, next: i + 1, open: false };
    }
    if (c !== '\\') {
      flush();
      out += c;
      i++;
      continue;
    }
    const n = s[i + 1] ?? '';
    const hex = (len: number) => new RegExp(`^[0-9A-Fa-f]{1,${len}}`).exec(s.slice(i + 2))?.[0];
    if (n === 'x') {
      const h = hex(2);
      if (h) {
        bytes.push(Number.parseInt(h, 16));
        i += 2 + h.length;
        continue;
      }
    } else if (n === 'u' || n === 'U') {
      const h = hex(n === 'u' ? 4 : 8);
      const code = h ? Number.parseInt(h, 16) : -1;
      if (h && code <= 0x10ffff) {
        flush();
        out += n === 'u' ? String.fromCharCode(code) : String.fromCodePoint(code);
        i += 2 + h.length;
        continue;
      }
    } else if (/[0-7]/.test(n)) {
      const o = /^[0-7]{1,3}/.exec(s.slice(i + 1))?.[0] as string;
      bytes.push(Number.parseInt(o, 8) & 0xff);
      i += 1 + o.length;
      continue;
    } else if (SIMPLE[n] !== undefined) {
      flush();
      out += SIMPLE[n];
      i += 2;
      continue;
    }
    // An escape that bash does not know keeps its backslash.
    flush();
    out += `\\${n}`;
    i += 2;
  }
  flush();
  return { text: out, next: i, open: true };
}

/** A "…" string from i (after the quote): \ escapes only " \ $ ` and a line break. */
function doubleQuoted(s: string, i: number): { text: string; next: number; open: boolean } {
  let out = '';
  while (i < s.length) {
    const c = s[i] as string;
    if (c === '"') return { text: out, next: i + 1, open: false };
    if (c === '\\') {
      const br = breakAt(s, i + 1);
      if (br > 0) {
        i += 1 + br;
        continue;
      }
      const n = s[i + 1];
      if (n === '"' || n === '\\' || n === '$' || n === '`') {
        out += n;
        i += 2;
        continue;
      }
    }
    out += c;
    i++;
  }
  return { text: out, next: i, open: true };
}

/** The words of a bash command line. A pipe, a list or a redirect ends the command. */
function bashWords(s: string): { words: string[]; open: boolean } {
  const words: string[] = [];
  let word = '';
  let has = false;
  const end = () => {
    if (has) words.push(word);
    word = '';
    has = false;
  };
  let i = 0;
  while (i < s.length) {
    const c = s[i] as string;
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
      end();
      i++;
      continue;
    }
    if (c === '\\') {
      const br = breakAt(s, i + 1);
      if (br > 0) i += 1 + br;
      else {
        if (i + 1 < s.length) word += s[i + 1];
        has = true;
        i += 2;
      }
      continue;
    }
    if (c === "'") {
      const close = s.indexOf("'", i + 1);
      if (close < 0) return { words: [...words, word + s.slice(i + 1)], open: true };
      word += s.slice(i + 1, close);
      has = true;
      i = close + 1;
      continue;
    }
    if (c === '"' || (c === '$' && (s[i + 1] === '"' || s[i + 1] === "'"))) {
      const r =
        c === '$' && s[i + 1] === "'" ? ansiC(s, i + 2) : doubleQuoted(s, i + (c === '$' ? 2 : 1));
      word += r.text;
      has = true;
      if (r.open) return { words: [...words, word], open: true };
      i = r.next;
      continue;
    }
    if (!has && '|;&<>'.includes(c)) break;
    if (!has && c === '#') {
      while (i < s.length && s[i] !== '\n') i++;
      continue;
    }
    word += c;
    has = true;
    i++;
  }
  end();
  return { words, open: false };
}

/**
 * The words of a cmd command line, as browsers copy it for Windows. cmd
 * reads first: ^ keeps the next character, ^ at the end of a line joins
 * the next line, and ^ before two line breaks is one line break of the
 * text. Then the words: "…" groups, and "" in a quoted part is a quote.
 * Browsers write each \ as \\ and each " as \", so \\ and \" read back
 * as \ and "; any other \ stays.
 */
function cmdWords(s: string): { words: string[]; open: boolean } {
  let flat = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i] as string;
    if (c !== '^') {
      flat += c;
      continue;
    }
    const br = breakAt(s, i + 1);
    if (br > 0) {
      const br2 = breakAt(s, i + 1 + br);
      if (br2 > 0) flat += '\n';
      i += br + br2;
      continue;
    }
    if (i + 1 < s.length) flat += s[++i];
  }
  const words: string[] = [];
  let word = '';
  let has = false;
  let quoted = false;
  let i = 0;
  while (i < flat.length) {
    const c = flat[i] as string;
    if (!quoted && (c === ' ' || c === '\t' || c === '\n' || c === '\r')) {
      if (has) words.push(word);
      word = '';
      has = false;
      i++;
      continue;
    }
    // Browsers write each \ as \\ and each " as \": read them back.
    if (c === '\\' && (flat[i + 1] === '\\' || flat[i + 1] === '"')) {
      word += flat[i + 1];
      has = true;
      i += 2;
      continue;
    }
    if (c === '"') {
      if (quoted && flat[i + 1] === '"') {
        word += '"';
        i += 2;
        continue;
      }
      quoted = !quoted;
      has = true;
      i++;
      continue;
    }
    word += c;
    has = true;
    i++;
  }
  if (has) words.push(word);
  return { words, open: quoted };
}

/** True for the cmd form: a word that opens with ^", or a ^ at the end of a line. */
function isCmd(s: string): boolean {
  return /(^|\s)\^"/.test(s) || /\s\^\r?\n/.test(s);
}

function wordsOf(text: string): { words: string[]; open: boolean } {
  const s = text.replace(/^\s*\$\s+/, '');
  return isCmd(s) ? cmdWords(s) : bashWords(s);
}

/** The words of a command line (bash or cmd), with the quotes and escapes read. */
export function tokenize(text: string): string[] {
  return wordsOf(text).words;
}

// ---- The flags of curl ---------------------------------------------------------------------------

/** The short flags, by the long name that curl gives them. */
const SHORT: Record<string, string> = {
  X: 'request',
  H: 'header',
  d: 'data',
  u: 'user',
  b: 'cookie',
  G: 'get',
  I: 'head',
  A: 'user-agent',
  e: 'referer',
  L: 'location',
  m: 'max-time',
  F: 'form',
  k: 'insecure',
  s: 'silent',
  S: 'show-error',
  v: 'verbose',
  i: 'include',
  N: 'no-buffer',
  '#': 'progress-bar',
  g: 'globoff',
  f: 'fail',
  '0': 'http1.0',
  o: 'output',
  w: 'write-out',
  x: 'proxy',
  U: 'proxy-user',
  T: 'upload-file',
  c: 'cookie-jar',
  D: 'dump-header',
  K: 'config',
  r: 'range',
  C: 'continue-at',
  E: 'cert',
  Y: 'speed-limit',
  y: 'speed-time',
  z: 'time-cond',
  Q: 'quote',
  t: 'telnet-option',
  P: 'ftp-port',
};

/** Other long names of the same flag. */
const ALIAS: Record<string, string> = {
  'location-trusted': 'location',
};

/** The flags that take a value: the next word, or the rest of a short flag (-XPOST). */
const WITH_VALUE = new Set([
  'request',
  'header',
  'data',
  'data-raw',
  'data-binary',
  'data-ascii',
  'data-urlencode',
  'json',
  'user',
  'cookie',
  'url',
  'user-agent',
  'referer',
  'max-time',
  'form',
  'form-string',
  'oauth2-bearer',
  'output',
  'write-out',
  'proxy',
  'proxy-user',
  'upload-file',
  'cookie-jar',
  'dump-header',
  'config',
  'range',
  'continue-at',
  'cert',
  'key',
  'cacert',
  'capath',
  'speed-limit',
  'speed-time',
  'time-cond',
  'quote',
  'telnet-option',
  'ftp-port',
  'connect-timeout',
  'retry',
  'retry-delay',
  'retry-max-time',
  'max-redirs',
  'limit-rate',
  'resolve',
  'connect-to',
  'interface',
  'local-port',
  'max-filesize',
  'proto',
  'proto-redir',
  'proto-default',
  'cert-type',
  'key-type',
  'pass',
  'ciphers',
  'unix-socket',
  'abstract-unix-socket',
  'dns-servers',
  'doh-url',
  'noproxy',
  'preproxy',
  'proxy-header',
  'socks4',
  'socks4a',
  'socks5',
  'socks5-hostname',
  'request-target',
  'aws-sigv4',
  'url-query',
  'variable',
  'stderr',
  'trace',
  'trace-ascii',
  'pinnedpubkey',
  'tls-max',
  'output-dir',
  'netrc-file',
  'keepalive-time',
  'expect100-timeout',
  'happy-eyeballs-timeout-ms',
  'parallel-max',
  'rate',
  'hsts',
  'alt-svc',
  'etag-save',
  'etag-compare',
]);

/** The flags that change only what curl prints or how it talks: Pulse leaves them out with no note. */
const SILENT = new Set([
  'compressed',
  'silent',
  'show-error',
  'verbose',
  'include',
  'http1.0',
  'http1.1',
  'http2',
  'http2-prior-knowledge',
  'http3',
  'no-buffer',
  'progress-bar',
  'no-progress-meter',
  'globoff',
  'fail',
  'fail-with-body',
  'basic',
]);

/** The flags of curl as a strict URL encoder writes them: all but A-Z a-z 0-9 - . _ ~. */
function urlEncode(s: string): string {
  return encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** The base64 of the UTF-8 of a text. */
function base64(s: string): string {
  let bin = '';
  for (const b of new TextEncoder().encode(s)) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** The value of a header, by its name (any case). */
function headerOf(headers: ReadonlyArray<readonly [string, string]>, name: string) {
  const n = name.toLowerCase();
  return headers.find(([h]) => h.toLowerCase() === n)?.[1];
}

/** A value and its params after ";": "a.png;type=image/png" → a.png and image/png. */
function formValue(s: string): { main: string; type?: string } {
  let main = s;
  let rest = '';
  if (s.startsWith('"')) {
    let i = 1;
    let text = '';
    while (i < s.length && s[i] !== '"') {
      if (s[i] === '\\' && i + 1 < s.length) i++;
      text += s[i];
      i++;
    }
    main = text;
    rest = s.slice(i + 1);
  } else {
    const at = s.search(/;\s*(type|filename|headers|encoder)=/i);
    if (at >= 0) {
      main = s.slice(0, at);
      rest = s.slice(at);
    }
  }
  const type = /;\s*type=([^;]+)/i.exec(rest)?.[1]?.trim();
  return type ? { main, type } : { main };
}

/** The parts of a multipart body as browsers copy it (--data-raw with the boundary), or null. */
function partsOfBody(body: string, boundary: string, notes: CurlNote[]): CurlPart[] | null {
  const chunks = body.split(`--${boundary}`);
  const parts: CurlPart[] = [];
  for (const chunk of chunks.slice(1)) {
    if (chunk.startsWith('--')) break;
    const c = chunk.replace(/^\r?\n/, '').replace(/\r?\n$/, '');
    const split = /\r?\n\r?\n/.exec(c);
    if (!split) return null;
    const head = c.slice(0, split.index);
    const content = c.slice(split.index + split[0].length);
    const disposition = /content-disposition:\s*form-data\s*;([^\r\n]*)/i.exec(head)?.[1];
    const name = disposition ? /\bname="([^"]*)"/i.exec(disposition)?.[1] : undefined;
    if (disposition === undefined || name === undefined) return null;
    const filename = /\bfilename="([^"]*)"/i.exec(disposition)?.[1];
    const type = /content-type:\s*([^\r\n;]+)/i.exec(head)?.[1]?.trim();
    if (filename !== undefined) {
      parts.push(type ? { name, file: filename, type } : { name, file: filename });
      notes.push({
        flag: '--data-raw',
        text: `The paste has no file for the part ${name}. Write the path of ${filename || 'the file'} in the body.`,
      });
    } else parts.push({ name, value: content });
  }
  return parts.length > 0 ? parts : null;
}

/** True for a first word that could be an address: "https://…", "api.shop.dev/x", "localhost:8080". */
function looksLikeUrl(s: string): boolean {
  return (
    /^[a-z][\w+.-]*:\/\//i.test(s) ||
    s.startsWith('{{') ||
    /^[\w-]+(\.[\w-]+)+([:/?#]|$)/.test(s) ||
    /^localhost([:/?#]|$)/i.test(s) ||
    /^[\w.-]+:\d+/.test(s)
  );
}

/** Add a query to an address, before its #fragment. */
function addQuery(url: string, query: string): string {
  if (query === '') return url;
  const hashAt = url.indexOf('#');
  const head = hashAt < 0 ? url : url.slice(0, hashAt);
  const hash = hashAt < 0 ? '' : url.slice(hashAt);
  const join = !head.includes('?') ? '?' : /[?&]$/.test(head) ? '' : '&';
  return `${head}${join}${query}${hash}`;
}

/** Read a pasted curl command. */
export function parseCurl(text: string): CurlResult {
  const { words, open } = wordsOf(text);
  if (open)
    return { ok: false, problem: 'A quote in the command is not closed. Paste the whole command.' };
  let args = words;
  if (args[0] !== undefined && /^curl(\.exe)?$/i.test(args[0])) args = args.slice(1);
  if (args.length === 0)
    return { ok: false, problem: 'Paste a curl command, for example curl https://example.com/' };
  const head = args[0] as string;
  if (!head.startsWith('-') && !looksLikeUrl(head))
    return { ok: false, problem: 'Pulse reads curl commands. Start the paste with curl.' };

  const notes: CurlNote[] = [];
  const note = (flag: string, t: string) => {
    if (!notes.some((n) => n.flag === flag && n.text === t)) notes.push({ flag, text: t });
  };
  const headers: Array<[string, string]> = [];
  const data: Array<{ text: string; join: string }> = [];
  /** The files of -d @file and -T, each with its flag. */
  const files: Array<{ path: string; flag: string }> = [];
  let upload: string | null = null;
  const parts: CurlPart[] = [];
  const settings: CurlRequest['settings'] = {};
  let method: string | null = null;
  let url: string | null = null;
  let hasData = false;
  let hasForm = false;
  let json = false;
  let get = false;
  let headOnly = false;
  let user: string | null = null;
  let bearer: string | null = null;
  /** The headers that "Name:" removed (curl sends none of them). */
  const removed = new Set<string>();

  const addUrl = (u: string) => {
    if (url === null) url = u;
    else note('--url', `Pulse keeps the first address. It left out ${u}.`);
  };
  const addData = (value: string, flag: string, named: boolean, join = '&') => {
    hasData = true;
    if (named && value === '@-') note(flag, 'A paste has no input to read. Write the body here.');
    else if (named && value.startsWith('@')) files.push({ path: fileOf(value.slice(1)), flag });
    else data.push({ text: value, join });
  };
  const apply = (name: string, flag: string, value: string) => {
    switch (name) {
      case 'request':
        method = value.trim().toUpperCase();
        return;
      case 'header': {
        if (value.startsWith('@')) {
          note(flag, 'Pulse cannot read a file of headers. Write each header with -H.');
          return;
        }
        const empty = /^\s*([^\s:;]+)\s*;\s*$/.exec(value);
        if (empty) {
          headers.push([empty[1] as string, '']);
          return;
        }
        const colon = value.indexOf(':');
        const n = colon > 0 ? value.slice(0, colon).trim() : '';
        if (n === '') {
          note(flag, `Pulse left out the header ${value}. Write a header as Name: value.`);
          return;
        }
        const v = value.slice(colon + 1).trim();
        if (v === '') removed.add(n.toLowerCase());
        else headers.push([n, v]);
        return;
      }
      case 'data':
      case 'data-ascii':
      case 'data-binary':
        addData(value, flag, true);
        return;
      case 'data-raw':
        addData(value, flag, false);
        return;
      case 'json':
        json = true;
        addData(value, flag, true, '');
        return;
      case 'data-urlencode': {
        hasData = true;
        // content, =content, name=content, @file or name@file: the first of "=" and "@" decides.
        const at = value.search(/[=@]/);
        if (at >= 0 && value[at] === '@') note(flag, FILE_NOTE);
        else if (at >= 0) {
          const n = value.slice(0, at);
          const content = urlEncode(value.slice(at + 1));
          data.push({ text: n === '' ? content : `${n}=${content}`, join: '&' });
        } else data.push({ text: urlEncode(value), join: '&' });
        return;
      }
      case 'user':
        user = value;
        return;
      case 'oauth2-bearer':
        bearer = value;
        return;
      case 'cookie': {
        if (!value.includes('=')) {
          note(flag, 'Pulse cannot read a cookie file. Write the cookies in a Cookie header.');
          return;
        }
        const k = headers.findIndex(([h]) => h.toLowerCase() === 'cookie');
        if (k >= 0) {
          const [h, v] = headers[k] as [string, string];
          headers[k] = [h, `${v}; ${value}`];
        } else headers.push(['Cookie', value]);
        return;
      }
      case 'get':
        get = true;
        return;
      case 'head':
        headOnly = true;
        return;
      case 'url':
        addUrl(value);
        return;
      case 'user-agent':
        headers.push(['User-Agent', value]);
        return;
      case 'referer':
        headers.push(['Referer', value]);
        return;
      case 'location':
        settings.followRedirects = true;
        return;
      case 'max-time': {
        const s = Number(value);
        if (Number.isFinite(s) && s > 0) settings.timeoutMs = Math.round(s * 1000);
        else note(flag, `The flag ${flag} needs a number of seconds.`);
        return;
      }
      case 'form':
      case 'form-string': {
        hasForm = true;
        const eq = value.indexOf('=');
        if (eq <= 0) {
          note(flag, `Pulse left out the part ${value}. Write a part as name=value.`);
          return;
        }
        const n = value.slice(0, eq);
        const content = value.slice(eq + 1);
        if (name === 'form-string') parts.push({ name: n, value: content });
        else if (content.startsWith('@')) {
          const f = formValue(content.slice(1));
          const file = fileOf(f.main);
          parts.push(f.type ? { name: n, file, type: f.type } : { name: n, file });
        } else if (content.startsWith('<')) {
          note(flag, FILE_NOTE);
          parts.push({ name: n, value: '' });
        } else {
          const f = formValue(content);
          parts.push(
            f.type ? { name: n, value: f.main, type: f.type } : { name: n, value: f.main },
          );
        }
        return;
      }
      case 'upload-file':
        if (value === '-' || value === '.')
          note(flag, 'A paste has no input to read. Choose a file.');
        else {
          upload = fileOf(value);
          files.push({ path: upload, flag });
        }
        return;
      case 'insecure':
        note(
          flag,
          'The flag --insecure was left out. Pulse always checks the certificate of a server.',
        );
        return;
      default:
        if (!SILENT.has(name)) note(flag, `The flag ${flag} was left out.`);
    }
  };

  let rest = false;
  for (let k = 0; k < args.length; k++) {
    const a = args[k] as string;
    if (rest || !a.startsWith('-') || a === '-') {
      addUrl(a);
      continue;
    }
    if (a === '--') {
      rest = true;
      continue;
    }
    if (a.startsWith('--')) {
      const long = a.slice(2);
      const name = ALIAS[long] ?? long;
      if (!WITH_VALUE.has(name)) {
        apply(name, a, '');
        continue;
      }
      const value = args[k + 1];
      if (value === undefined) {
        note(a, `The flag ${a} has no value.`);
        continue;
      }
      k++;
      apply(name, a, value);
      continue;
    }
    // A group of short flags: -sSL, -XPOST, -H'Accept: …'.
    for (let j = 1; j < a.length; j++) {
      const ch = a[j] as string;
      const name = SHORT[ch] ?? `-${ch}`;
      if (!WITH_VALUE.has(name)) {
        apply(name, `-${ch}`, '');
        continue;
      }
      let value: string | undefined = a.slice(j + 1);
      if (value === '') {
        value = args[k + 1];
        if (value === undefined) note(`-${ch}`, `The flag -${ch} has no value.`);
        else k++;
      }
      if (value !== undefined) apply(name, `-${ch}`, value);
      break;
    }
  }

  if (url === null)
    return { ok: false, problem: 'The command has no address. Write the URL after curl.' };
  let address: string = url;
  if (!/^[a-z][\w+.-]*:\/\//i.test(address) && !address.startsWith('{{'))
    address = `http://${address}`;

  // -T to a folder: curl adds the name of the file to the address.
  if (upload !== null && /\/$/.test(address.split(/[?#]/)[0] ?? ''))
    address = address.replace(/(?=[?#]|$)/, encodeURIComponent(fileName(upload)));

  let body: string | null =
    data.length > 0 || (hasData && files.length === 0)
      ? data.reduce((acc, d, i) => (i === 0 ? d.text : `${acc}${d.join}${d.text}`), '')
      : null;
  // One file is the body. A file next to a text, in an address or in a form stays out, with a note.
  const only = files.length === 1 && body === null && !get && !hasForm ? files[0] : undefined;
  if (only) body = `< ${only.path}`;
  else for (const f of files) note(f.flag, FILE_NOTE);
  if (get && body !== null) {
    address = addQuery(address, body);
    body = null;
  }
  if (hasForm && body !== null) {
    note('-F', 'A request sends a form or data, not both. Pulse keeps the form.');
    body = null;
  }

  // The headers that curl adds: Authorization of -u (or --oauth2-bearer), and the types of --json and -F.
  let basic: string | null = null;
  if (user !== null && headerOf(headers, 'authorization') === undefined) {
    const u: string = user;
    const colon = u.indexOf(':');
    if (colon < 0) note('-u', 'The flag -u has no password. Add it to the Authorization header.');
    basic = base64(colon < 0 ? `${u}:` : u);
    headers.push(['Authorization', `Basic ${basic}`]);
  }
  if (bearer !== null && headerOf(headers, 'authorization') === undefined)
    headers.push(['Authorization', `Bearer ${bearer}`]);
  const absent = (n: string) => headerOf(headers, n) === undefined && !removed.has(n);
  // curl sends the file of -d as a form when no header says else. A .json file says JSON, as a JSON text does.
  if (only && upload === null && !json && absent('content-type'))
    headers.push([
      'Content-Type',
      /\.json$/i.test(only.path) ? 'application/json' : 'application/x-www-form-urlencoded',
    ]);
  if (json && body !== null) {
    if (absent('content-type')) headers.push(['Content-Type', 'application/json']);
    if (absent('accept')) headers.push(['Accept', 'application/json']);
  }
  if (hasForm && absent('content-type')) headers.push(['Content-Type', 'multipart/form-data']);

  // A multipart body that a browser copied as text: read its parts.
  const type = headerOf(headers, 'content-type') ?? '';
  if (!hasForm && body !== null && /^\s*multipart\/form-data\b/i.test(type)) {
    const boundary = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(type);
    const found = boundary
      ? partsOfBody(body, (boundary[1] ?? boundary[2]) as string, notes)
      : null;
    if (found) {
      parts.push(...found);
      hasForm = true;
      body = null;
      const k = headers.findIndex(([h]) => h.toLowerCase() === 'content-type');
      headers[k] = [(headers[k] as [string, string])[0], 'multipart/form-data'];
    }
  }

  const finalMethod =
    method ??
    (headOnly
      ? 'HEAD'
      : get
        ? 'GET'
        : upload !== null
          ? 'PUT'
          : hasData || hasForm
            ? 'POST'
            : 'GET');
  const request: CurlRequest = {
    method: finalMethod,
    url: address,
    headers,
    body,
    bodyKind: kindOf(body, hasForm, headerOf(headers, 'content-type'), hasData && !json),
    settings,
  };
  if (hasForm) request.parts = parts;
  return { ok: true, request, notes, secrets: sniffSecrets(request, basic) };
}

/** The kind of a body: by its Content-Type, by its text, and by how curl sends -d data. */
function kindOf(
  body: string | null,
  form: boolean,
  type: string | undefined,
  plainData: boolean,
): BodyKind {
  if (form) return 'multipart';
  if (body === null) return 'none';
  if (bodyFileOf(body) !== null) return 'file';
  const t = (type ?? '').toLowerCase();
  if (/\bjson\b|\+json/.test(t)) return 'json';
  const trimmed = body.trim();
  if (/^[[{]/.test(trimmed) && parseJson(trimmed) !== null) return 'json';
  if (t.includes('application/x-www-form-urlencoded')) return 'form';
  // curl sends -d data as a form when no Content-Type says else.
  if (type === undefined && plainData) return 'form';
  return 'text';
}

// ---- Secrets ------------------------------------------------------------------------------------

/** The name of a header that holds a key, a token or a session. */
export const SECRET_HEADER = /api[-_]?key|token|secret|session|auth|password|passwd|credential/i;
/** The name of a cookie of a session or a token. */
const SECRET_COOKIE = /sess|sid|token|auth|jwt|secret|remember|credential/i;
/** The name of a query parameter that holds a secret. */
const SECRET_QUERY =
  /^(token|access[_-]?token|auth[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|key|secret|client[_-]?secret|signature|sig|auth|password)$/i;
/** A token against forged requests, not a secret: it comes with each page. */
const NOT_SECRET = /csrf|xsrf|authority/i;

/** True for a value to leave as it is: empty, {{…}}, $VAR, <placeholder>, or a small number. */
function isPlaceholder(v: string): boolean {
  return (
    v.trim() === '' ||
    v.includes('{{') ||
    /^\$\{?[A-Za-z_]\w*\}?$/.test(v) ||
    /^<[^<>]*>$/.test(v) ||
    /^\d{1,3}$/.test(v)
  );
}

/** Lower case, the characters of a name of the vault, no "-" or "." at the ends. */
function cleanName(s: string): string {
  return s
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-z0-9.-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[.-]+$/, '');
}

/** The label of a host that names its secrets: "api.payments.dev" → "payments", "shop.co.uk" → "shop". */
export function prefixOfHost(url: string): string {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
  if (host === 'localhost' || /^[\d.]+$/.test(host) || host.startsWith('[')) return '';
  const labels = host.split('.').filter(Boolean);
  if (labels.length < 2) return cleanName(labels[0] ?? '');
  let k = labels.length - 2;
  const tld = labels[labels.length - 1] as string;
  if (k > 0 && tld.length === 2 && /^(co|com|net|org|gov|ac|edu)$/.test(labels[k] as string)) k--;
  return cleanName(labels[k] as string);
}

/**
 * A name for the vault for a secret of a request: "payments.token",
 * "payments.session", "payments.api-key". It matches the names of the vault
 * (a-z, 0-9, ".", "_", "-", up to 64 characters).
 */
export function suggestSecretName(
  where: SniffedSecret['where'],
  name: string,
  prefix = '',
): string {
  const n = name.toLowerCase();
  let base: string;
  if (where === 'user') base = 'password';
  else if (where === 'header' && /^(proxy-)?authorization$/.test(n)) base = 'token';
  else if (where === 'cookie' && /sess|sid/.test(n)) base = 'session';
  else if (/api[-_]?key|^key$/.test(n)) base = 'api-key';
  else if (/^sig(nature)?$/.test(n)) base = 'signature';
  else base = n.replace(/^x-/, '');
  base = cleanName(base) || 'secret';
  const head = cleanName(prefix);
  const full = (head ? `${head}.${base}` : base).slice(0, 64).replace(/[._-]+$/, '');
  return SECRET_NAME.test(full) ? full : 'secret';
}

/** The parts of the query of an address, as written: name and value. */
function queryParts(url: string): Array<{ name: string; value: string }> {
  const q = url.split('#')[0]?.split('?').slice(1).join('?') ?? '';
  return q
    .split('&')
    .filter((p) => p !== '')
    .map((p) => {
      const eq = p.indexOf('=');
      return eq < 0 ? { name: p, value: '' } : { name: p.slice(0, eq), value: p.slice(eq + 1) };
    });
}

/** The cookies of a Cookie header: name and value. */
function cookiesOf(value: string): Array<{ name: string; value: string }> {
  return value
    .split(';')
    .map((c) => c.trim())
    .filter((c) => c.includes('='))
    .map((c) => {
      const eq = c.indexOf('=');
      return { name: c.slice(0, eq).trim(), value: c.slice(eq + 1).trim() };
    });
}

/** The token of an Authorization value: "Bearer abc" → "abc", a value with no scheme as it is. */
function tokenOf(value: string): string {
  const m = /^[A-Za-z][\w.-]*\s+(\S.*)$/.exec(value.trim());
  return m ? (m[1] as string).trim() : value.trim();
}

/**
 * The values of a request that belong in the vault, in the order of the
 * request. `basic` is the token that -u gave the Authorization header: it
 * shows as the password of -u, not as a header.
 */
export function sniffSecrets(request: CurlRequest, basic: string | null = null): SniffedSecret[] {
  const prefix = prefixOfHost(request.url);
  const out: SniffedSecret[] = [];
  const add = (where: SniffedSecret['where'], name: string, value: string) => {
    if (isPlaceholder(value)) return;
    if (out.some((s) => s.where === where && s.name === name && s.value === value)) return;
    out.push({ where, name, value, suggest: suggestSecretName(where, name, prefix) });
  };
  for (const [name, value] of request.headers) {
    const n = name.toLowerCase();
    if (/^(proxy-)?authorization$/.test(n)) {
      const token = tokenOf(value);
      if (basic !== null && n === 'authorization' && token === basic)
        add('user', 'password', basic);
      else add('header', name, token);
    } else if (n === 'cookie') {
      for (const c of cookiesOf(value))
        if (SECRET_COOKIE.test(c.name) && !NOT_SECRET.test(c.name)) add('cookie', c.name, c.value);
    } else if (SECRET_HEADER.test(n) && !NOT_SECRET.test(n)) add('header', name, value.trim());
  }
  for (const p of queryParts(request.url))
    if (SECRET_QUERY.test(p.name)) add('query', p.name, p.value);
  // Two values with one name: the second takes "-2".
  const taken = new Map<string, string>();
  for (const s of out) {
    let name = s.suggest;
    for (let k = 2; taken.has(name) && taken.get(name) !== s.value; k++)
      name = `${s.suggest.slice(0, 61)}-${k}`;
    taken.set(name, s.value);
    s.suggest = name;
  }
  return out;
}

/** The request with another text in the place of a secret. The rest of its header, cookie or query stays. */
export function withSecret(request: CurlRequest, s: SniffedSecret, text: string): CurlRequest {
  if (s.value === '') return request;
  if (s.where === 'query') {
    const url = request.url.replace(
      /([?&])([^=&#]*)=([^&#]*)/g,
      (all, sep: string, n: string, v: string) =>
        n === s.name && v === s.value ? `${sep}${n}=${text}` : all,
    );
    return { ...request, url };
  }
  const want = s.where === 'user' ? 'authorization' : s.name.toLowerCase();
  const headers = request.headers.map(([name, value]): [string, string] => {
    const n = name.toLowerCase();
    if (s.where === 'cookie') {
      if (n !== 'cookie') return [name, value];
      const cookies = value.split(';').map((c) => {
        const eq = c.indexOf('=');
        if (eq < 0 || c.slice(0, eq).trim() !== s.name || c.slice(eq + 1).trim() !== s.value)
          return c;
        return `${c.slice(0, eq + 1)}${c.slice(eq + 1).replace(s.value, () => text)}`;
      });
      return [name, cookies.join(';')];
    }
    return [name, n === want ? value.replace(s.value, () => text) : value];
  });
  return { ...request, headers };
}

/**
 * Put {{secret:name}} in the place of each moved value. The scheme of an
 * Authorization stays ("Bearer {{secret:x}}"), and so do the other cookies
 * and the other parameters of the query. A move with a name that the vault
 * cannot hold changes nothing.
 */
export function useVault(
  request: CurlRequest,
  moves: ReadonlyArray<{ secret: SniffedSecret; name: string }>,
): CurlRequest {
  let out = request;
  for (const { secret, name } of moves)
    if (SECRET_NAME.test(name)) out = withSecret(out, secret, `{{secret:${name}}}`);
  return out;
}

/** A secret of a paste, and what happens with it. */
export interface SecretMove {
  secret: SniffedSecret;
  /** Its name in the vault. */
  name: string;
  /** It goes to the vault. False: it stays in the file as plain text. */
  keep: boolean;
  /** The vault has it now. */
  stored: boolean;
}

/**
 * The secrets of a request that you changed. A secret that is still there
 * keeps its name and its state, also under another header or parameter. A
 * new value of it keeps the name, or takes the next one when the vault has
 * the old value. `known` has the values of the names that the sheet showed:
 * they stay secrets wherever they come back.
 */
export function movesAfter(
  request: CurlRequest,
  before: readonly SecretMove[],
  known: ReadonlyMap<string, string> = new Map(),
): SecretMove[] {
  const basic = before.find((m) => m.secret.where === 'user')?.secret.value ?? null;
  const found = sniffSecrets(request, basic);
  const names = new Map([...known].map(([name, value]) => [value, name]));
  const hold = (where: 'header' | 'query', name: string, value: string) => {
    const suggest = names.get(value);
    if (suggest && !found.some((s) => s.value === value))
      found.push({ where, name, value, suggest });
  };
  for (const [name, value] of request.headers) hold('header', name, tokenOf(value));
  for (const p of queryParts(request.url)) hold('query', p.name, p.value);

  const left = [...before];
  const take = (fits: (m: SecretMove) => boolean) => {
    const at = left.findIndex(fits);
    return at < 0 ? undefined : left.splice(at, 1)[0];
  };
  const same = found.map((s) => take((m) => m.secret.value === s.value));
  // The password of -u that changed is the token of its header now: it is the same secret.
  const place = (s: SniffedSecret) =>
    s.where === 'user' ? 'header:authorization' : `${s.where}:${s.name.toLowerCase()}`;
  const out = found.map((secret, i): SecretMove => {
    const old = same[i];
    if (old) return { ...old, secret };
    const was = take((m) => place(m.secret) === place(secret));
    if (was)
      return {
        secret,
        name: was.stored ? nextName(was.name) : was.name,
        keep: was.keep,
        stored: false,
      };
    return { secret, name: names.get(secret.value) ?? secret.suggest, keep: true, stored: false };
  });
  // Two values never share a name: the one that the vault has keeps it.
  const taken = new Map(out.filter((m) => m.stored).map((m) => [m.name, m.secret.value]));
  for (const m of out) {
    while (taken.has(m.name) && taken.get(m.name) !== m.secret.value) m.name = nextName(m.name);
    taken.set(m.name, m.secret.value);
  }
  return out;
}

/** A new value of a secret, from a field: the token alone, also when you paste "Bearer …" or "user:password". */
export function secretText(s: SniffedSecret, typed: string): string {
  const text = typed.trim();
  if (s.where === 'user') return text.includes(':') ? base64(text) : text;
  if (s.where === 'header') return tokenOf(text);
  if (s.where === 'query') return text.replace(/[&#\s]/g, encodeURIComponent);
  return text.replace(/[;\s]/g, '');
}

/** "shop.token" → "shop.token-2" → "shop.token-3". */
function nextName(name: string): string {
  const m = /^(.*)-(\d+)$/.exec(name);
  return m ? `${m[1]}-${Number(m[2]) + 1}` : `${name.slice(0, 61)}-2`;
}

/** The request with another body: the kind of the body is read again. */
export function withBody(request: CurlRequest, body: string): CurlRequest {
  const next = body === '' ? null : body;
  const type = headerOf(request.headers, 'content-type');
  return {
    ...request,
    body: next,
    bodyKind: kindOf(next, false, type, request.bodyKind === 'form'),
  };
}

// ---- Places -------------------------------------------------------------------------------------

/** The scheme and the host of an address, as written: "https://api.shop.dev". */
const ORIGIN = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*/;

/** True when rest starts with path as whole segments: "/v1/x" starts with "/v1", "/v10" does not. */
function startsWithPath(rest: string, path: string): boolean {
  return rest === path || (rest.startsWith(path) && /^[/?#]/.test(rest.slice(path.length)));
}

/**
 * An address with the values of a place: "{{baseUrl}}{{basePath}}/payment-links?x=1"
 * when it starts with the base address and the base path of the place,
 * "{{baseUrl}}/…" when only the base address matches, and null for another host.
 */
export function withPlace(
  url: string,
  place: { baseUrl: string; basePath?: string },
): string | null {
  const base = place.baseUrl.trim().replace(/\/+$/, '');
  const head = ORIGIN.exec(url)?.[0];
  const baseHead = ORIGIN.exec(base)?.[0];
  if (!head || !baseHead) return null;
  let a: URL;
  let b: URL;
  try {
    a = new URL(head);
    b = new URL(baseHead);
  } catch {
    return null;
  }
  if (a.origin === 'null' || a.origin !== b.origin) return null;
  let rest = url.slice(head.length);
  const basePart = base.slice(baseHead.length);
  if (basePart) {
    if (!startsWithPath(rest, basePart)) return null;
    rest = rest.slice(basePart.length);
  }
  const raw = (place.basePath ?? '').trim().replace(/\/+$/, '');
  const path = raw === '' ? '' : raw.startsWith('/') ? raw : `/${raw}`;
  if (path && startsWithPath(rest, path))
    return `{{baseUrl}}{{basePath}}${rest.slice(path.length)}`;
  return `{{baseUrl}}${rest}`;
}

// ---- Writers ------------------------------------------------------------------------------------

/** A word in single quotes for bash: ' becomes '\''. */
function sq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The headers to write: with parts, the multipart Content-Type goes (each tool writes its own boundary). */
function headersToWrite(req: PlainRequest): Array<readonly [string, string]> {
  const parts = req.parts && req.parts.length > 0;
  return req.headers.filter(
    ([n, v]) => !(parts && n.toLowerCase() === 'content-type' && /^\s*multipart\//i.test(v)),
  );
}

/** The name of a file in a path: "./images/logo.png" → "logo.png". */
function fileName(path: string): string {
  return path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1) || path;
}

/** A request of the file `path` with its files named from the root of the repo, where you run the command. */
export function fromRoot(path: string, req: PlainRequest): PlainRequest {
  const root = (file: string) => sentFile(path, file) ?? file;
  const named = bodyFileOf(req.body);
  return {
    ...req,
    ...(named !== null ? { body: `< ${root(named)}` } : {}),
    ...(req.parts
      ? { parts: req.parts.map((p) => (p.file ? { ...p, file: root(p.file) } : p)) }
      : {}),
  };
}

/** A file after "@" as a word for bash. "~" works in no quoted word: $HOME takes its place. */
function fileWord(before: string, path: string, after = ''): string {
  if (!path.startsWith('~/')) return sq(`${before}@${path}${after}`);
  const esc = (s: string) => s.replace(/[\\"$`]/g, (c) => `\\${c}`);
  return `"${esc(before)}@$HOME/${esc(path.slice(2))}${esc(after)}"`;
}

/** Write a request as a curl command for bash, one flag per line. */
export function toCurl(req: PlainRequest): string {
  const method = req.method.toUpperCase();
  const parts = req.parts && req.parts.length > 0 ? req.parts : null;
  const hasBody = parts !== null || req.body !== null;
  const lines = [`curl ${sq(req.url)}`];
  const m = /^[A-Z0-9_-]+$/.test(method) ? method : sq(method);
  if (method === 'HEAD' && !hasBody) lines.push('-I');
  else if (method !== (hasBody ? 'POST' : 'GET')) lines.push(`-X ${m}`);
  // "Name;" sends an empty header: "Name:" would remove it.
  for (const [n, v] of headersToWrite(req))
    lines.push(`-H ${sq(v === '' ? `${n};` : `${n}: ${v}`)}`);
  if (parts)
    for (const p of parts) {
      if (p.file !== undefined)
        lines.push(`-F ${fileWord(`${p.name}=`, p.file, p.type ? `;type=${p.type}` : '')}`);
      else {
        const v = p.value ?? '';
        // A value that starts with @ or < is text here: --form-string keeps it.
        if (/^[@<]|;\s*type=/i.test(v)) lines.push(`--form-string ${sq(`${p.name}=${v}`)}`);
        else lines.push(`-F ${sq(`${p.name}=${v}`)}`);
      }
    }
  else if (req.body !== null) {
    const file = bodyFileOf(req.body);
    lines.push(
      file !== null ? `--data-binary ${fileWord('', file)}` : `--data-raw ${sq(req.body)}`,
    );
  }
  return lines.join(' \\\n  ');
}

/** A string for JavaScript and Python: JSON writes one that both read. */
const lit = (s: string) => JSON.stringify(s);

/** A path for JavaScript and for Python: both read no "~". */
const jsFile = (p: string) =>
  p.startsWith('~/') ? `process.env.HOME + ${lit(p.slice(1))}` : lit(p);
const pyFile = (p: string) => (p.startsWith('~/') ? `os.path.expanduser(${lit(p)})` : lit(p));

/** Write a request as a call of fetch (JavaScript). */
export function toFetch(req: PlainRequest): string {
  const method = req.method.toUpperCase();
  const parts = req.parts && req.parts.length > 0 ? req.parts : null;
  const headers = headersToWrite(req);
  const opts: string[] = [];
  if (method !== 'GET') opts.push(`  method: ${lit(method)},`);
  if (headers.length > 0) {
    const names = headers.map(([n]) => n.toLowerCase());
    const twice = names.some((n, i) => names.indexOf(n) !== i);
    // A name that comes twice needs the list form: an object keeps one of them.
    if (twice) {
      opts.push('  headers: [');
      for (const [n, v] of headers) opts.push(`    [${lit(n)}, ${lit(v)}],`);
      opts.push('  ],');
    } else {
      opts.push('  headers: {');
      for (const [n, v] of headers) opts.push(`    ${lit(n)}: ${lit(v)},`);
      opts.push('  },');
    }
  }
  let before = '';
  if (parts) {
    const files = parts.some((p) => p.file !== undefined);
    before =
      `${files ? "import { openAsBlob } from 'node:fs';\n\n" : ''}const form = new FormData();\n` +
      parts
        .map((p) =>
          p.file !== undefined
            ? `form.append(${lit(p.name)}, await openAsBlob(${jsFile(p.file)}${p.type ? `, { type: ${lit(p.type)} }` : ''}), ${lit(fileName(p.file))});`
            : `form.append(${lit(p.name)}, ${lit(p.value ?? '')});`,
        )
        .join('\n') +
      '\n\n';
    opts.push('  body: form,');
  } else if (req.body !== null) {
    const file = bodyFileOf(req.body);
    if (file !== null) {
      before = "import { openAsBlob } from 'node:fs';\n\n";
      opts.push(`  body: await openAsBlob(${jsFile(file)}),`);
    } else opts.push(`  body: ${lit(req.body)},`);
  }
  const call =
    opts.length > 0 ? `fetch(${lit(req.url)}, {\n${opts.join('\n')}\n})` : `fetch(${lit(req.url)})`;
  return `${before}const response = await ${call};`;
}

/** True for a text with a character above U+00FF. */
const beyondLatin1 = (s: string) => Array.from(s).some((c) => (c.codePointAt(0) ?? 0) > 0xff);

const PY_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

/** Write a request as a call of requests (Python). */
export function toPython(req: PlainRequest): string {
  const method = req.method.toUpperCase();
  const parts = req.parts && req.parts.length > 0 ? req.parts : null;
  const headers = headersToWrite(req);
  const args: string[] = [];
  if (!PY_METHODS.has(method)) args.push(lit(method));
  args.push(lit(req.url));
  const dict = (rows: string[]) => `{\n${rows.map((r) => `        ${r},`).join('\n')}\n    }`;
  if (headers.length > 0)
    args.push(`headers=${dict(headers.map(([n, v]) => `${lit(n)}: ${lit(v)}`))}`);
  if (parts) {
    const values = parts.filter((p) => p.file === undefined);
    const files = parts.filter((p) => p.file !== undefined);
    if (values.length > 0)
      args.push(`data=${dict(values.map((p) => `${lit(p.name)}: ${lit(p.value ?? '')}`))}`);
    if (files.length > 0)
      args.push(
        `files=${dict(
          files.map((p) => {
            const file = p.file as string;
            const type = p.type ? `, ${lit(p.type)}` : '';
            return `${lit(p.name)}: (${lit(fileName(file))}, open(${pyFile(file)}, "rb")${type})`;
          }),
        )}`,
      );
  } else if (bodyFileOf(req.body) !== null)
    args.push(`data=open(${pyFile(bodyFileOf(req.body) as string)}, "rb")`);
  else if (req.body !== null)
    // requests sends a str as Latin-1: a body with other characters goes as UTF-8 bytes.
    args.push(`data=${lit(req.body)}${beyondLatin1(req.body) ? '.encode()' : ''}`);
  const fn = PY_METHODS.has(method) ? `requests.${method.toLowerCase()}` : 'requests.request';
  const call =
    args.length === 1
      ? `${fn}(${args[0]})`
      : `${fn}(\n${args.map((a) => `    ${a},`).join('\n')}\n)`;
  return `${call.includes('os.path.') ? 'import os\n' : ''}import requests\n\nresponse = ${call}`;
}

/** The options of a new request file from a paste. */
export interface HttpFileOptions {
  title: string;
  /** The path of the new file: a file of the repo that the request sends is written from its folder. */
  path?: string;
  /** The address to write, for example from withPlace; the address of the paste by default. */
  url?: string;
  /** The code of the script before the request; none when blank. */
  pre?: string | null;
  /** The code of the script after the answer; none when blank. */
  post?: string | null;
  /** Settings to write; they win over the settings of the paste. */
  settings?: RequestSettings;
}

/** The longest timeout that a file can say (as format.ts reads it). */
const MAX_TIMEOUT_MS = 120_000;

/** The line of a part of a multipart body: "name = value" or "name < ./file; type=…". */
function partLine(p: CurlPart, from: (file: string) => string): string {
  if (p.file !== undefined) return `${p.name} < ${from(p.file)}${p.type ? `; type=${p.type}` : ''}`;
  return `${p.name} = ${(p.value ?? '').replace(/\r?\n/g, ' ')}`;
}

/**
 * The text of a new `.http` file from a paste: the title, the settings, the
 * script before (only with code), the request line, the headers, an empty
 * line and the body, and the script after (only with code).
 *
 * The file says the Content-Type that curl sends with no header: a form for
 * -d data, JSON for a JSON body. curl does not follow redirects by default,
 * so -L writes no line: Pulse follows them by default.
 */
export function curlToHttp(parsed: CurlRequest, opts: HttpFileOptions): string {
  const out = [`# ${opts.title.replace(/\s+/g, ' ').trim()}`];
  const settings: RequestSettings = {};
  if (parsed.settings.timeoutMs !== undefined)
    settings.timeoutMs = Math.min(Math.max(parsed.settings.timeoutMs, 1), MAX_TIMEOUT_MS);
  Object.assign(settings, opts.settings);
  out.push(...settingsLines(settings));
  if (opts.pre && opts.pre.trim() !== '') out.push(...scriptLines('pre', opts.pre));
  out.push(`${parsed.method} ${opts.url ?? parsed.url}`);
  const headers = [...parsed.headers];
  if (headerOf(headers, 'content-type') === undefined) {
    if (parsed.bodyKind === 'json') headers.push(['Content-Type', 'application/json']);
    else if (parsed.bodyKind === 'form')
      headers.push(['Content-Type', 'application/x-www-form-urlencoded']);
    else if (parsed.bodyKind === 'multipart') headers.push(['Content-Type', 'multipart/form-data']);
  }
  for (const [n, v] of headers) out.push(`${n}: ${v}`);
  const from = (file: string) => (file === '' ? '' : fileFrom(opts.path ?? '', file));
  const named = bodyFileOf(parsed.body);
  const body =
    parsed.bodyKind === 'multipart'
      ? (parsed.parts ?? []).map((p) => partLine(p, from))
      : named !== null
        ? [`< ${from(named)}`]
        : parsed.body !== null && parsed.body.trim() !== ''
          ? parsed.body.split(/\r?\n/)
          : [];
  if (body.length > 0) out.push('', ...body);
  if (opts.post && opts.post.trim() !== '') out.push('', ...scriptLines('post', opts.post));
  return `${out.join('\n')}\n`;
}
