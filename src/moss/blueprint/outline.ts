/**
 * The outline of a file for Blueprint, as pure functions: no React, no
 * kernel, no DOM. Given a path and what was read of the file (the text, or
 * the first bytes of an image or a PDF), `outlineOf` answers with rows to
 * draw: the key tree of a JSON, YAML or TOML file, the headings and links of
 * Markdown, the tables of SQL, the stages of a Dockerfile, the requests of
 * an `.http` file, the columns of a CSV, the cells of a notebook, the size of
 * an image, the pages of a PDF, and a guess of the functions and classes of
 * code that has no language server.
 *
 * Each reader is small and tolerant. The input can be 1 MB and can be
 * broken, so every reader goes line by line (or character by character),
 * uses no pattern that can run away, and stops at a cap. A reader that fails
 * gives a degraded outline with a warning chip, and never throws.
 */

// ---------------------------------------------------------------------------
// The public shapes

export type OutlineKind =
  | 'json'
  | 'yaml'
  | 'toml'
  | 'markdown'
  | 'sql'
  | 'css'
  | 'dockerfile'
  | 'http'
  | 'csv'
  | 'notebook'
  | 'image'
  | 'pdf'
  | 'symbols';

export interface OutlineRow {
  /** Unique inside the outline and stable between runs, for example a key path "server.tls". */
  id: string;
  /** The id of the parent row, so the view can fold branches. */
  parent: string | null;
  depth: number;
  /** A short key for the badge: 'obj', 'arr', 'str', 'h1', 'table', 'fk', 'stage', 'fn', 'class'... */
  glyph: string;
  label: string;
  /** A short value or type ("8080", "bigint", "12 lines"), at most 40 characters. */
  detail?: string;
  /** Children or uses, shown as a number. */
  count?: number;
  /** The line in the text, 1-based, for "go to". Omitted for binary files. */
  line?: number;
  /** A broken link or a missing required key is 'warn'. */
  tone?: 'warn' | 'ok';
  /** For a link row: the repo path that a relative link resolves to. */
  target?: string;
  /** The default state of a branch row: open for depth < 2. */
  open?: boolean;
}

export interface OutlineSection {
  id: string;
  title: string;
  rows: OutlineRow[];
}

export interface OutlineChip {
  text: string;
  tone?: 'warn' | 'ok';
}

export interface FileOutline {
  kind: OutlineKind;
  /** "JSON · object", "Markdown", "PNG image". No product names. */
  label: string;
  chips: OutlineChip[];
  sections: OutlineSection[];
  /** Key and value facts for an image and a PDF ("Size": "512 × 512 px"). */
  facts: Array<[string, string]>;
  /** 'file': read from the format. 'pattern': guessed with patterns, or a repaired parse. */
  source: 'file' | 'pattern';
}

export interface OutlineInput {
  path: string;
  /** The text, for the text kinds. May be cut short: set `truncated` then. */
  text?: string | null;
  /** The first bytes, for an image and a PDF. */
  bytes?: Uint8Array | null;
  /** The size of the whole file in bytes. */
  size?: number;
  truncated?: boolean;
  /** Paths of the files of the repo, so a Markdown link can say "not found". */
  known?: ReadonlySet<string>;
}

// ---------------------------------------------------------------------------
// Limits

/** The text that a reader looks at: more is cut and the outline says so. */
const MAX_TEXT = 1_000_000;
/** The bytes of an image or a PDF that a reader looks at. */
const MAX_BYTES = 4_000_000;
const MAX_ROWS = 2000;
/** A key tree shows this many levels. */
const MAX_DEPTH = 8;
/** An array shows this many index children. */
const ARRAY_SHOWN = 20;
/** Nodes that a tree reader keeps in memory. */
const NODE_BUDGET = 20_000;
/** A JSON nested deeper than this is not read further. */
const MAX_PARSE_DEPTH = 64;
const MAX_DETAIL = 40;
const MAX_LABEL = 120;
const MAX_SYMBOLS = 500;
const MAX_LINE = 400;
const CSV_ROWS = 200;
/** The variables of a style sheet; its selectors get the rest of the rows. */
const VAR_ROWS = 500;
/** The tables and columns of a SQL file; views and indexes get 250 rows each. */
const TABLE_ROWS = 1500;

// ---------------------------------------------------------------------------
// Which file gets which outline

const SYMBOL_LANGS: Record<string, string> = {
  '.ts': 'js',
  '.tsx': 'js',
  '.mts': 'js',
  '.cts': 'js',
  '.js': 'js',
  '.jsx': 'js',
  '.mjs': 'js',
  '.cjs': 'js',
  '.py': 'py',
  '.pyi': 'py',
  '.go': 'go',
  '.rs': 'rs',
  '.java': 'java',
  '.kt': 'kt',
  '.kts': 'kt',
  '.swift': 'swift',
  '.rb': 'rb',
  '.rake': 'rb',
  '.php': 'php',
  '.c': 'c',
  '.h': 'c',
  '.cc': 'cpp',
  '.cpp': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
  '.hh': 'cpp',
  '.hxx': 'cpp',
  '.cs': 'cs',
  '.sh': 'sh',
  '.bash': 'sh',
  '.zsh': 'sh',
  '.scala': 'scala',
  '.dart': 'dart',
  '.lua': 'lua',
  '.ex': 'ex',
  '.exs': 'ex',
  '.hs': 'hs',
  '.zig': 'zig',
  '.r': 'r',
  '.jl': 'jl',
  '.pl': 'pl',
  '.pm': 'pl',
};

const TEXT_KINDS: Record<string, OutlineKind> = {
  '.json': 'json',
  '.jsonc': 'json',
  '.json5': 'json',
  '.geojson': 'json',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.toml': 'toml',
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.mdx': 'markdown',
  '.sql': 'sql',
  '.css': 'css',
  '.scss': 'css',
  '.less': 'css',
  '.dockerfile': 'dockerfile',
  '.http': 'http',
  '.rest': 'http',
  '.csv': 'csv',
  '.tsv': 'csv',
  '.ipynb': 'notebook',
  '.png': 'image',
  '.jpg': 'image',
  '.jpeg': 'image',
  '.gif': 'image',
  '.webp': 'image',
  '.bmp': 'image',
  '.ico': 'image',
  '.svg': 'image',
  '.pdf': 'pdf',
};

const basename = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

function extOf(path: string): string {
  const name = basename(path).toLowerCase();
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot) : '';
}

/** The kind a path gets an outline of, from its name, or null (the file is not outlined). Binary kinds: image, pdf. */
export function outlineKindOf(path: string): OutlineKind | null {
  const name = basename(path).toLowerCase();
  if (
    name === 'dockerfile' ||
    name === 'containerfile' ||
    name.startsWith('dockerfile.') ||
    name.startsWith('containerfile.')
  )
    return 'dockerfile';
  const ext = extOf(path);
  const text = TEXT_KINDS[ext];
  if (text) return text;
  return SYMBOL_LANGS[ext] ? 'symbols' : null;
}

// ---------------------------------------------------------------------------
// Small helpers shared by the readers

/** A text on one line, cut to `max` characters with an ellipsis. */
function clip(s: string, max = MAX_DETAIL): string {
  const head = s.length > max * 4 ? s.slice(0, max * 4) : s;
  const c = head.replace(/\s+/g, ' ').trim();
  return c.length > max ? `${c.slice(0, max - 1)}…` : c;
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** The 1-based line of a character position, by binary search over the line breaks. */
function lineLocator(text: string): (pos: number) => number {
  const breaks: number[] = [];
  for (let k = text.indexOf('\n'); k >= 0; k = text.indexOf('\n', k + 1)) breaks.push(k);
  return (pos) => {
    let lo = 0;
    let hi = breaks.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((breaks[mid] as number) < pos) lo = mid + 1;
      else hi = mid;
    }
    return lo + 1;
  };
}

/** The same text with the characters that `pattern` matches turned into spaces, so lines and positions stay. */
const blank = (s: string): string => s.replace(/[^\n]/g, ' ');

/** An id maker that keeps ids unique and stable: the second "a" becomes "a~1". */
function uniqer(): (id: string) => string {
  const seen = new Map<string, number>();
  return (id) => {
    const n = seen.get(id) ?? 0;
    seen.set(id, n + 1);
    return n ? `${id}~${n}` : id;
  };
}

const indentOf = (line: string): number => {
  let n = 0;
  for (; n < line.length; n++) {
    const c = line.charCodeAt(n);
    if (c !== 32 && c !== 9) break;
  }
  return n;
};

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  const s = v >= 100 ? v.toFixed(0) : v.toFixed(1).replace(/\.0$/, '');
  return `${s} ${units[u]}`;
}

/** Keys whose value is not shown: a secret on screen is a leak. */
const SECRET_KEY = /pass(?:word|wd)?|secret|token|api[_-]?key|private[_-]?key|credential|auth/i;

/** Resolve a link of a file ("../img/a.png", "/docs/b.md") to a repo path, or null for a URL or an anchor. */
function resolvePath(from: string, href: string): string | null {
  if (!href || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(href)) return null;
  const clean = (href.split(/[?#]/)[0] ?? '').trim();
  if (!clean) return null;
  const base = clean.startsWith('/') ? [] : from.split('/').slice(0, -1);
  for (const part of clean.replace(/^\/+/, '').split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') base.pop();
    else base.push(decodePart(part));
  }
  return base.join('/');
}

function decodePart(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/** Does a repo path exist, as a file or as a folder? Null when the repo paths are not known. */
function existenceOf(known?: ReadonlySet<string>): ((path: string) => boolean) | null {
  if (!known) return null;
  let dirs: Set<string> | null = null;
  return (path) => {
    if (path === '' || known.has(path)) return true;
    if (!dirs) {
      const found = new Set<string>();
      for (const k of known) {
        let i = k.lastIndexOf('/');
        while (i > 0) {
          const d = k.slice(0, i);
          if (found.has(d)) break;
          found.add(d);
          i = d.lastIndexOf('/');
        }
      }
      dirs = found;
    }
    return dirs.has(path.replace(/\/+$/, ''));
  };
}

interface LinkSpec {
  id: string;
  parent: string | null;
  depth: number;
  label: string;
  href: string;
  line: number;
}

/** A row for a link: a web address, a file that exists, or a file that is not found. Null for an anchor. */
function linkRow(
  spec: LinkSpec,
  from: string,
  exists: ((path: string) => boolean) | null,
): OutlineRow | null {
  const { id, parent, depth, label, href, line } = spec;
  if (href.startsWith('#')) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//')) {
    const shown = href.replace(/[?#].*$/, '').replace(/^[a-z]+:\/\//i, '');
    return {
      id,
      parent,
      depth,
      glyph: 'link-web',
      label: clip(label || href, 60),
      detail: clip(shown),
      line,
    };
  }
  const target = resolvePath(from, href);
  if (target === null) return null;
  const missing = exists ? !exists(target) : false;
  const row: OutlineRow = {
    id,
    parent,
    depth,
    glyph: missing ? 'link-missing' : 'link-file',
    label: clip(label || href, 60),
    detail: clip(href.replace(/[?#].*$/, '')),
    line,
    target,
  };
  if (missing) row.tone = 'warn';
  return row;
}

// ---------------------------------------------------------------------------
// The key tree, shared by JSON, YAML and TOML

interface TNode {
  key: string;
  /** 'obj', 'arr', 'str', 'num', 'bool' or 'null'. */
  glyph: string;
  detail?: string;
  line: number;
  /** The children that were kept (an array keeps only the first few). */
  children: TNode[];
  /** All the children that were seen. */
  total: number;
}

const treeNode = (key: string, glyph: string, line: number, detail?: string): TNode => {
  const n: TNode = { key, glyph, line, children: [], total: 0 };
  if (detail !== undefined) n.detail = detail;
  return n;
};

/** Add a child to a parent if there is room. Counts it either way. */
function attach(parent: TNode, child: TNode, budget: { n: number }): boolean {
  parent.total++;
  const limit = parent.glyph === 'arr' ? ARRAY_SHOWN : MAX_ROWS;
  if (budget.n <= 0 || parent.children.length >= limit) return false;
  parent.children.push(child);
  budget.n--;
  return true;
}

const isBranch = (n: TNode): boolean => n.glyph === 'obj' || n.glyph === 'arr';

/** How many levels of objects and arrays a tree has: an object with an object inside has 2. */
function levelsOf(n: TNode, depth = 0): number {
  if (!isBranch(n)) return depth;
  let most = depth + 1;
  for (const c of n.children) most = Math.max(most, levelsOf(c, depth + 1));
  return most;
}

/** The rows of the children of `root`, with a "+N more" row where the caps cut. */
function renderTree(root: TNode, prefix: string): OutlineRow[] {
  const shownOf = (n: TNode): number =>
    n.glyph === 'arr' ? Math.min(n.children.length, ARRAY_SHOWN) : n.children.length;
  const visible = (n: TNode, depth: number): number => {
    if (depth >= MAX_DEPTH) return 0;
    const shown = shownOf(n);
    let count = 0;
    for (let i = 0; i < shown; i++) count += 1 + visible(n.children[i] as TNode, depth + 1);
    return n.total > shown ? count + 1 : count;
  };
  const need = visible(root, 0);
  const limit = need > MAX_ROWS ? MAX_ROWS - 1 : MAX_ROWS;
  const rows: OutlineRow[] = [];
  const uniq = uniqer();
  const walk = (n: TNode, parent: string | null, depth: number, path: string): void => {
    if (depth >= MAX_DEPTH) return;
    const shown = shownOf(n);
    for (let i = 0; i < shown; i++) {
      if (rows.length >= limit) return;
      const c = n.children[i] as TNode;
      const own = c.key.startsWith('[') && n.glyph === 'arr' ? c.key : path ? `.${c.key}` : c.key;
      const id = uniq(`${prefix}${path}${own}`);
      const row: OutlineRow = { id, parent, depth, glyph: c.glyph, label: c.key, line: c.line };
      if (isBranch(c)) {
        row.count = c.total;
        if (c.children.length > 0 && depth + 1 < MAX_DEPTH) row.open = depth < 2;
      }
      if (c.detail !== undefined) {
        row.detail = c.glyph === 'str' && SECRET_KEY.test(c.key) ? '••••' : c.detail;
      }
      rows.push(row);
      walk(c, id, depth + 1, `${path}${own}`);
    }
    if (n.total > shown && rows.length < limit) {
      rows.push({
        id: uniq(`${prefix}${path}~more`),
        parent,
        depth,
        glyph: 'more',
        label: `+${n.total - shown} more`,
      });
    }
  };
  walk(root, null, 0, '');
  if (need > MAX_ROWS) {
    rows.push({
      id: `${prefix}~more`,
      parent: null,
      depth: 0,
      glyph: 'more',
      label: `+${need - limit} more`,
    });
  }
  return rows;
}

/** The count of the items of a flow collection on one line: "[a, b, c]" gives 3. */
function flowCount(v: string): number {
  let depth = 0;
  let items = 0;
  let seen = false;
  let quote = '';
  for (let i = 1; i < v.length; i++) {
    const ch = v[i] as string;
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      seen = true;
    } else if (ch === '[' || ch === '{') {
      depth++;
      seen = true;
    } else if (ch === ']' || ch === '}') {
      if (depth === 0) break;
      depth--;
    } else if (ch === ',' && depth === 0) {
      items++;
      seen = false;
    } else if (ch !== ' ' && ch !== '\t') seen = true;
  }
  return items + (seen ? 1 : 0);
}

/** Open brackets minus closed ones outside quotes: above 0 means the collection goes on in the next lines. */
function bracketBalance(v: string): number {
  let bal = 0;
  let quote = '';
  for (let i = 0; i < v.length; i++) {
    const ch = v[i] as string;
    if (quote) {
      if (ch === '\\' && quote === '"') i++;
      else if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '[' || ch === '{') bal++;
    else if (ch === ']' || ch === '}') bal--;
  }
  return bal;
}

const strDetail = (s: string): string => `"${clip(s, MAX_DETAIL - 4)}"`;

// ---------------------------------------------------------------------------
// JSON and JSONC

class Stop extends Error {}

interface JsonParse {
  root: TNode | null;
  failed: boolean;
  errorLine: number;
  levels: number;
  comments: boolean;
}

/**
 * A reader of JSON that allows comments, trailing commas, single quotes and
 * bare keys. It builds the tree as it reads, so when the text breaks the
 * tree has the keys found so far.
 */
function parseJsonLoose(text: string): JsonParse {
  const n = text.length;
  const lineAt = lineLocator(text);
  const budget = { n: NODE_BUDGET };
  let i = 0;
  let levels = 0;
  let comments = false;
  let root: TNode | null = null;

  const skip = (): void => {
    for (;;) {
      const c = text.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 0xfeff) {
        i++;
        continue;
      }
      if (c === 47) {
        const d = text.charCodeAt(i + 1);
        if (d === 47) {
          comments = true;
          const e = text.indexOf('\n', i);
          i = e < 0 ? n : e + 1;
          continue;
        }
        if (d === 42) {
          comments = true;
          const e = text.indexOf('*/', i + 2);
          i = e < 0 ? n : e + 2;
          continue;
        }
      }
      return;
    }
  };

  const readString = (): string => {
    const quote = text[i];
    const start = i + 1;
    let j = start;
    for (;;) {
      if (j >= n) throw new Stop();
      const ch = text[j];
      if (ch === '\\') {
        j += 2;
        continue;
      }
      if (ch === quote) break;
      if (ch === '\n') {
        i = j;
        throw new Stop();
      }
      j++;
    }
    i = j + 1;
    const raw = text.slice(start, Math.min(j, start + 300));
    if (!raw.includes('\\')) return raw;
    try {
      return JSON.parse(`"${raw}"`) as string;
    } catch {
      return raw;
    }
  };

  const isDelim = (c: number): boolean =>
    c === 32 ||
    c === 9 ||
    c === 10 ||
    c === 13 ||
    c === 44 ||
    c === 93 ||
    c === 125 ||
    c === 58 ||
    c === 47;

  const readBare = (): string => {
    let j = i;
    while (j < n && !isDelim(text.charCodeAt(j))) j++;
    if (j === i) throw new Stop();
    const word = text.slice(i, Math.min(j, i + 200));
    i = j;
    return word;
  };

  const parseValue = (parent: TNode | null, key: string, depth: number, live: boolean): void => {
    skip();
    if (i >= n) throw new Stop();
    const c = text[i] as string;
    const nd = treeNode(key, 'null', lineAt(i));
    const kept = parent === null ? true : live ? attach(parent, nd, budget) : false;
    if (c === '{' || c === '[') {
      const obj = c === '{';
      nd.glyph = obj ? 'obj' : 'arr';
      if (parent === null) root = nd;
      if (depth + 1 > MAX_PARSE_DEPTH) throw new Stop();
      levels = Math.max(levels, depth + 1);
      i++;
      const close = obj ? '}' : ']';
      let index = 0;
      for (;;) {
        skip();
        if (i >= n) throw new Stop();
        if (text[i] === close) {
          i++;
          return;
        }
        if (obj) {
          const k = text[i] === '"' || text[i] === "'" ? readString() : readBare();
          skip();
          if (text[i] !== ':') throw new Stop();
          i++;
          parseValue(nd, k, depth + 1, kept);
        } else {
          parseValue(nd, `[${index++}]`, depth + 1, kept);
        }
        skip();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === close) {
          i++;
          return;
        }
        throw new Stop();
      }
    }
    if (c === '"' || c === "'") {
      nd.glyph = 'str';
      nd.detail = strDetail(readString());
    } else {
      const word = readBare();
      if (word === 'true' || word === 'false') nd.glyph = 'bool';
      else if (word === 'null') nd.glyph = 'null';
      else if (/^[-+]?(?:0x[\da-f]+|\d[\d.eE+-]*|\.\d+|Infinity)$|^NaN$/i.test(word))
        nd.glyph = 'num';
      else {
        i -= word.length;
        throw new Stop();
      }
      nd.detail = word;
    }
    if (parent === null) root = nd;
  };

  let failed = false;
  try {
    skip();
    if (i < n) {
      parseValue(null, '', 0, true);
      skip();
      if (i < n) throw new Stop();
    }
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    failed = true;
  }
  return {
    root: root as TNode | null,
    failed,
    errorLine: lineAt(Math.min(i, Math.max(0, n - 1))),
    levels,
    comments,
  };
}

interface Ctx {
  path: string;
  text: string;
  truncated: boolean;
  known?: ReadonlySet<string>;
  size?: number;
  bytes: Uint8Array | null;
}

const ROOT_WORDS: Record<string, string> = {
  obj: 'object',
  arr: 'array',
  str: 'string',
  num: 'number',
  bool: 'boolean',
  null: 'null',
};

function jsonOutline(c: Ctx): FileOutline {
  const r = parseJsonLoose(c.text);
  const chips: OutlineChip[] = [];
  const root = r.root;
  const word = root ? (ROOT_WORDS[root.glyph] ?? 'value') : '';
  if (root && isBranch(root)) {
    chips.push({ text: plural(root.total, root.glyph === 'obj' ? 'key' : 'item') });
    chips.push({ text: plural(r.levels, 'level') });
  } else if (!root && c.text.trim() === '') chips.push({ text: 'Empty' });
  if (r.failed && !c.truncated) {
    chips.push({ text: `Does not parse (line ${r.errorLine})`, tone: 'warn' });
  }
  const jsonc = extOf(c.path) === '.jsonc' || r.comments;
  const rows = root ? renderTree(root, '') : [];
  return {
    kind: 'json',
    label: `${jsonc ? 'JSONC' : 'JSON'}${word ? ` · ${word}` : ''}`,
    chips,
    sections: rows.length
      ? [{ id: 'keys', title: root?.glyph === 'arr' ? 'Items' : 'Keys', rows }]
      : [],
    facts: [],
    source: r.failed ? 'pattern' : 'file',
  };
}

// ---------------------------------------------------------------------------
// YAML

/** Cut a trailing comment: a "#" after a space, outside quotes. */
function stripComment(s: string): string {
  let quote = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i] as string;
    const prev = i === 0 ? ' ' : (s[i - 1] as string);
    if (quote) {
      if (ch === '\\' && quote === '"') i++;
      else if (ch === quote) quote = '';
    } else if ((ch === '"' || ch === "'") && /[\s[{,:]/.test(prev)) quote = ch;
    else if (ch === '#' && (prev === ' ' || prev === '\t')) return s.slice(0, i);
  }
  return s;
}

/** Split "key: rest" at the colon that ends the key. Null when the line is not a mapping entry. */
function findKey(body: string): { key: string; rest: string } | null {
  const first = body[0];
  if (first === '[' || first === '{' || first === '#') return null;
  if (first === '"' || first === "'") {
    let j = 1;
    while (j < body.length) {
      if (first === '"' && body[j] === '\\') j += 2;
      else if (body[j] === first) break;
      else j++;
    }
    if (j >= body.length) return null;
    let k = j + 1;
    while (body[k] === ' ') k++;
    if (body[k] !== ':') return null;
    const after = body[k + 1];
    if (after !== undefined && after !== ' ' && after !== '\t') return null;
    return { key: body.slice(1, j), rest: body.slice(k + 1).trim() };
  }
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== ':') continue;
    const after = body[i + 1];
    if (after === undefined || after === ' ' || after === '\t') {
      const key = body.slice(0, i).trim();
      return key ? { key, rest: body.slice(i + 1).trim() } : null;
    }
  }
  return null;
}

function scalarOf(v: string): { glyph: string; detail: string } {
  if (v.startsWith('"') || v.startsWith("'")) {
    const inner = v.length > 1 && v.endsWith(v[0] as string) ? v.slice(1, -1) : v.slice(1);
    return { glyph: 'str', detail: strDetail(inner) };
  }
  if (/^(?:~|null|Null|NULL)$/.test(v)) return { glyph: 'null', detail: 'null' };
  if (/^(?:true|false|True|False|TRUE|FALSE)$/.test(v)) return { glyph: 'bool', detail: v };
  if (
    /^[-+]?(?:\d[\d_]*(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$|^0x[\da-fA-F]+$|^[-+]?\.(?:inf|Inf|INF)$|^\.(?:nan|NaN|NAN)$/.test(
      v,
    )
  )
    return { glyph: 'num', detail: clip(v) };
  if (v.startsWith('*')) return { glyph: 'str', detail: clip(v) };
  return { glyph: 'str', detail: strDetail(v) };
}

interface YEntry {
  indent: number;
  node: TNode;
  kind: 'key' | 'item';
  /** No value on the same line: children may follow. */
  pending: boolean;
  live: boolean;
}

/** Read YAML by indentation, one tree for each document. Not a full parser: it skips what it does not know. */
function parseYaml(text: string): TNode[] {
  const docs: TNode[] = [];
  const budget = { n: NODE_BUDGET };
  let root = treeNode('', 'null', 1);
  let stack: YEntry[] = [];
  let used = false;
  const endDoc = (): void => {
    if (used) docs.push(root);
    root = treeNode('', 'null', 1);
    stack = [];
    used = false;
  };
  const lines = text.split('\n');
  let block = -1;
  let flow = 0;
  for (let li = 0; li < lines.length; li++) {
    const raw = (lines[li] as string).replace(/\r$/, '').slice(0, 4000);
    const t = raw.trim();
    if (block >= 0) {
      if (t === '' || indentOf(raw) > block) continue;
      block = -1;
    }
    if (flow > 0) {
      flow += bracketBalance(stripComment(raw));
      continue;
    }
    if (t === '' || t.startsWith('#')) continue;
    if (/^---(?:\s|$)/.test(t)) {
      endDoc();
      continue;
    }
    if (t === '...' || (raw.startsWith('%') && !raw.startsWith('%%'))) continue;

    let col = indentOf(raw);
    let body = stripComment(raw.slice(col)).trimEnd();
    while (body !== '') {
      const isItem = body === '-' || body.startsWith('- ') || body.startsWith('-\t');
      const kv = isItem ? null : findKey(body);
      if (!isItem && !kv) break;
      while (stack.length) {
        const top = stack[stack.length - 1] as YEntry;
        if (top.indent > col) stack.pop();
        else if (top.indent === col) {
          if (isItem && top.kind === 'key' && (top.pending || top.node.glyph === 'arr')) break;
          stack.pop();
        } else break;
      }
      const top = stack[stack.length - 1];
      const parent = top ? top.node : root;
      used = true;
      parent.glyph = isItem ? 'arr' : 'obj';
      const key = isItem ? `[${parent.total}]` : (kv as { key: string }).key;
      const nd = treeNode(key, 'null', li + 1);
      const kept = (top ? top.live : true) && attach(parent, nd, budget);
      const entry: YEntry = {
        indent: col,
        node: nd,
        kind: isItem ? 'item' : 'key',
        pending: true,
        live: kept,
      };
      stack.push(entry);
      let value: string;
      if (isItem) {
        const rest = body.slice(1);
        const lead = rest.length - rest.trimStart().length;
        col += 1 + lead;
        body = rest.trimStart();
        if (body === '') break;
        if (body === '-' || body.startsWith('- ') || findKey(body)) continue;
        value = body;
      } else value = (kv as { rest: string }).rest;

      for (let guard = 0; guard < 3 && /^[&!]\S*(?:\s+|$)/.test(value); guard++) {
        value = value.replace(/^[&!]\S*\s*/, '');
      }
      if (value !== '') {
        entry.pending = false;
        if (/^[|>][+-]?\d*[+-]?$/.test(value)) {
          nd.glyph = 'str';
          nd.detail = 'text block';
          block = entry.indent;
        } else if (value.startsWith('[') || value.startsWith('{')) {
          nd.glyph = value[0] === '[' ? 'arr' : 'obj';
          nd.total = flowCount(value);
          nd.detail = clip(value);
          const bal = bracketBalance(value);
          if (bal > 0) flow = bal;
        } else {
          const s = scalarOf(value);
          nd.glyph = s.glyph;
          nd.detail = s.detail;
        }
      }
      break;
    }
  }
  endDoc();
  return docs;
}

function yamlOutline(c: Ctx): FileOutline {
  const docs = parseYaml(c.text);
  const chips: OutlineChip[] = [];
  const first = docs[0];
  if (first) {
    chips.push({ text: plural(first.total, first.glyph === 'arr' ? 'item' : 'key') });
    chips.push({ text: plural(levelsOf(first), 'level') });
  } else if (c.text.trim() === '') chips.push({ text: 'Empty' });
  if (docs.length > 1) chips.push({ text: `${docs.length} documents` });
  const sections = docs.map((d, i): OutlineSection => {
    const prefix = docs.length > 1 ? `d${i + 1}:` : '';
    return {
      id: `doc${i + 1}`,
      title: docs.length > 1 ? `Document ${i + 1}` : d.glyph === 'arr' ? 'Items' : 'Keys',
      rows: renderTree(d, prefix),
    };
  });
  const word = first ? (first.glyph === 'arr' ? 'sequence' : 'mapping') : '';
  return {
    kind: 'yaml',
    label: `YAML${word ? ` · ${word}` : ''}`,
    chips,
    sections: sections.filter((s) => s.rows.length > 0),
    facts: [],
    source: 'file',
  };
}

// ---------------------------------------------------------------------------
// TOML

/** Cut a trailing comment of a TOML line: a "#" outside quotes. */
function stripTomlComment(s: string): string {
  let quote = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i] as string;
    if (quote) {
      if (ch === '\\' && quote === '"') i++;
      else if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#') return s.slice(0, i);
  }
  return s;
}

/** Split a dotted key ("a.\"b.c\".d") into its parts. */
function splitKeys(s: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i] as string;
    if (quote) {
      if (ch === quote) quote = '';
      else cur += ch;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '.') {
      parts.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  parts.push(cur.trim());
  return parts.filter((p) => p !== '');
}

/** The index of the "=" that ends a TOML key, outside quotes, or -1. */
function findEquals(s: string): number {
  let quote = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i] as string;
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '=') return i;
  }
  return -1;
}

function parseToml(text: string): TNode {
  const root = treeNode('', 'obj', 1);
  const budget = { n: NODE_BUDGET };
  const maps = new Map<TNode, Map<string, TNode>>();
  const child = (parent: TNode, key: string, glyph: string, line: number): TNode => {
    let m = maps.get(parent);
    if (!m) {
      m = new Map();
      maps.set(parent, m);
    }
    const hit = m.get(key);
    if (hit) return hit;
    const nd = treeNode(key, glyph, line);
    if (attach(parent, nd, budget)) m.set(key, nd);
    return nd;
  };
  const navigate = (from: TNode, parts: string[], line: number): TNode => {
    let cur = from;
    for (const p of parts) {
      let next = child(cur, p, 'obj', line);
      if (next.glyph === 'arr') next = next.children[next.children.length - 1] ?? next;
      else if (next.glyph === 'null') next.glyph = 'obj';
      cur = next;
    }
    return cur;
  };
  let cur = root;
  let multi = '';
  let pending: { node: TNode; buf: string; bal: number } | null = null;
  const lines = text.split('\n');
  for (let li = 0; li < lines.length; li++) {
    const raw = (lines[li] as string).replace(/\r$/, '').slice(0, 4000);
    if (multi) {
      if (raw.includes(multi)) multi = '';
      continue;
    }
    const t = stripTomlComment(raw).trim();
    if (pending) {
      pending.buf += ` ${t}`;
      pending.bal += bracketBalance(t);
      if (pending.bal <= 0) {
        pending.node.total = flowCount(pending.buf.trim());
        pending.node.detail = clip(pending.buf);
        pending = null;
      }
      continue;
    }
    if (t === '') continue;
    const line = li + 1;
    if (t.startsWith('[[')) {
      const end = t.indexOf(']]');
      const parts = splitKeys(t.slice(2, end < 0 ? undefined : end));
      if (parts.length === 0) continue;
      const parent = navigate(root, parts.slice(0, -1), line);
      const arr = child(parent, parts[parts.length - 1] as string, 'arr', line);
      arr.glyph = 'arr';
      const item = treeNode(`[${arr.total}]`, 'obj', line);
      attach(arr, item, budget);
      cur = item;
      continue;
    }
    if (t.startsWith('[')) {
      const end = t.indexOf(']');
      const parts = splitKeys(t.slice(1, end < 0 ? undefined : end));
      if (parts.length === 0) continue;
      cur = navigate(root, parts, line);
      continue;
    }
    const eq = findEquals(t);
    if (eq <= 0) continue;
    const parts = splitKeys(t.slice(0, eq));
    if (parts.length === 0) continue;
    const target = navigate(cur, parts.slice(0, -1), line);
    const leaf = parts[parts.length - 1] as string;
    const v = t.slice(eq + 1).trim();
    const nd = child(target, leaf, 'str', line);
    if (v.startsWith('"""') || v.startsWith("'''")) {
      nd.glyph = 'str';
      nd.detail = 'text block';
      const token = v.slice(0, 3);
      if (!v.slice(3).includes(token)) multi = token;
    } else if (v.startsWith('[')) {
      nd.glyph = 'arr';
      nd.total = flowCount(v);
      nd.detail = clip(v);
      const bal = bracketBalance(v);
      if (bal > 0) pending = { node: nd, buf: v, bal };
    } else if (v.startsWith('{')) {
      nd.glyph = 'obj';
      nd.total = flowCount(v);
      nd.detail = clip(v);
    } else if (v.startsWith('"') || v.startsWith("'")) {
      nd.glyph = 'str';
      nd.detail = strDetail(v.slice(1, v.length > 1 ? -1 : undefined));
    } else if (v === 'true' || v === 'false') {
      nd.glyph = 'bool';
      nd.detail = v;
    } else if (
      /^[-+]?(?:\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][-+]?\d+)?|0x[\da-fA-F_]+|inf|nan)$/.test(v)
    ) {
      nd.glyph = 'num';
      nd.detail = clip(v);
    } else {
      nd.glyph = 'str';
      nd.detail = clip(v);
    }
  }
  return root;
}

function tomlOutline(c: Ctx): FileOutline {
  const root = parseToml(c.text);
  const chips: OutlineChip[] = [];
  if (root.total > 0) {
    chips.push({ text: plural(root.total, 'key') });
    chips.push({ text: plural(levelsOf(root), 'level') });
  } else if (c.text.trim() === '') chips.push({ text: 'Empty' });
  const rows = renderTree(root, '');
  return {
    kind: 'toml',
    label: 'TOML',
    chips,
    sections: rows.length ? [{ id: 'keys', title: 'Keys', rows }] : [],
    facts: [],
    source: 'file',
  };
}

// ---------------------------------------------------------------------------
// Markdown

interface MdLink {
  text: string;
  href: string;
  line: number;
  image: boolean;
}

/** The inline links and images of one line: "[text](href)" and "![alt](src)", also nested in a badge. */
function inlineLinks(line: string, no: number): MdLink[] {
  const found: MdLink[] = [];
  const code = line.replace(/`[^`]*`/g, (m) => ' '.repeat(m.length));
  let from = 0;
  for (;;) {
    const k = code.indexOf('](', from);
    if (k < 0) break;
    from = k + 2;
    let depth = 1;
    let j = k + 2;
    while (j < code.length && depth > 0) {
      const ch = code[j];
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      j++;
    }
    if (depth !== 0) continue;
    const inner = code.slice(k + 2, j - 1).trim();
    const href = inner.startsWith('<')
      ? inner.slice(1, Math.max(1, inner.indexOf('>')))
      : (inner.split(/\s/)[0] ?? '');
    let open = -1;
    let d = 1;
    for (let p = k - 1; p >= 0 && k - p < 300; p--) {
      const ch = code[p];
      if (ch === ']') d++;
      else if (ch === '[') {
        d--;
        if (d === 0) {
          open = p;
          break;
        }
      }
    }
    if (open < 0 || !href) continue;
    found.push({
      text: code
        .slice(open + 1, k)
        .replace(/!?\[|\]/g, '')
        .trim(),
      href,
      line: no,
      image: code[open - 1] === '!',
    });
  }
  return found;
}

const headingText = (s: string): string =>
  s
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`]/g, '')
    .trim();

function markdownOutline(c: Ctx): FileOutline {
  const lines = c.text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const exists = existenceOf(c.known);
  const headings: OutlineRow[] = [];
  const links: OutlineRow[] = [];
  const blocks: OutlineRow[] = [];
  const stack: Array<{ level: number; id: string; row: OutlineRow }> = [];
  let words = 0;
  let linkTotal = 0;
  let missing = 0;
  let blockTotal = 0;
  let start = 0;
  if ((lines[0] ?? '').trim() === '---') {
    for (let k = 1; k < Math.min(lines.length, 200); k++) {
      const l = (lines[k] as string).trim();
      if (l === '---' || l === '...') {
        start = k + 1;
        break;
      }
    }
  }
  let fence: { ch: string; len: number; line: number; lang: string } | null = null;
  let prev = '';
  const closeFence = (endLine: number): void => {
    if (!fence) return;
    blockTotal++;
    if (blocks.length < 200) {
      blocks.push({
        id: `c:${fence.line}`,
        parent: null,
        depth: 0,
        glyph: 'code',
        label: fence.lang || 'code',
        detail: plural(Math.max(0, endLine - fence.line - 1), 'line'),
        line: fence.line,
      });
    }
    fence = null;
  };
  const addHeading = (level: number, raw: string, no: number): void => {
    while (stack.length && (stack[stack.length - 1] as { level: number }).level >= level)
      stack.pop();
    const parent = stack[stack.length - 1];
    const row: OutlineRow = {
      id: `h:${no}`,
      parent: parent ? parent.id : null,
      depth: stack.length,
      glyph: `h${Math.min(level, 3)}`,
      label: clip(headingText(raw) || '(empty)', 80),
      line: no,
    };
    if (parent) parent.row.count = (parent.row.count ?? 0) + 1;
    if (headings.length < 1500) headings.push(row);
    stack.push({ level, id: row.id, row });
  };
  for (let k = start; k < lines.length; k++) {
    const line = (lines[k] as string).replace(/\r$/, '').slice(0, 2000);
    const no = k + 1;
    const fm = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)/.exec(line);
    if (fence) {
      const f = fence as { ch: string; len: number };
      if (
        fm &&
        (fm[1] as string)[0] === f.ch &&
        (fm[1] as string).length >= f.len &&
        line.trim() === fm[1]
      ) {
        closeFence(no);
      }
      continue;
    }
    if (fm) {
      fence = {
        ch: (fm[1] as string)[0] as string,
        len: (fm[1] as string).length,
        line: no,
        lang: fm[2] ?? '',
      };
      prev = '';
      continue;
    }
    words += line.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu)?.length ?? 0;
    const atx = /^ {0,3}(#{1,6})(?=\s|$)/.exec(line);
    if (atx) {
      addHeading(
        (atx[1] as string).length,
        line
          .slice(atx[0].length)
          .trim()
          .replace(/\s+#+\s*$/, ''),
        no,
      );
      prev = '';
      continue;
    }
    if (prev && /^ {0,3}(?:=+|-{2,})\s*$/.test(line)) {
      addHeading(line.trim()[0] === '=' ? 1 : 2, prev, no - 1);
      prev = '';
      continue;
    }
    const plain = line.trim();
    prev = plain && !/^(?:[>*+|]|-\s|\d+[.)]\s|<|\[.*\]:)/.test(plain) ? plain : '';
    const def = /^ {0,3}\[(?!\^)[^\]\n]{1,100}\]:[ \t]*<?(\S+?)>?(?:[ \t].*)?$/.exec(line);
    const found: MdLink[] = def
      ? [{ text: '', href: def[1] as string, line: no, image: false }]
      : inlineLinks(line, no);
    for (const l of found) {
      const row = linkRow(
        {
          id: `l:${no}:${links.length}`,
          parent: null,
          depth: 0,
          label: l.text,
          href: l.href,
          line: no,
        },
        c.path,
        exists,
      );
      if (!row) continue;
      linkTotal++;
      if (row.tone === 'warn') missing++;
      if (links.length < 300) links.push(row);
    }
  }
  closeFence(lines.length + 1);
  for (const h of headings) if (h.count && h.depth < 2) h.open = true;
  const sections: OutlineSection[] = [];
  if (headings.length) sections.push({ id: 'headings', title: 'Headings', rows: headings });
  if (links.length) sections.push({ id: 'links', title: 'Links', rows: links });
  if (blocks.length) sections.push({ id: 'code', title: 'Code blocks', rows: blocks });
  const chips: OutlineChip[] = [{ text: plural(words, 'word') }];
  if (linkTotal) chips.push({ text: plural(linkTotal, 'link') });
  if (missing) chips.push({ text: `${missing} not found`, tone: 'warn' });
  if (blockTotal) chips.push({ text: plural(blockTotal, 'code block') });
  return { kind: 'markdown', label: 'Markdown', chips, sections, facts: [], source: 'file' };
}

// ---------------------------------------------------------------------------
// SQL

const IDENT = '(?:"[^"]+"|`[^`]+`|\\[[^\\]]+\\]|[\\w$]+)';
const QNAME = `${IDENT}(?:\\s*\\.\\s*${IDENT}){0,2}`;
const RE_TABLE = new RegExp(
  `^\\s*create\\s+(?:or\\s+replace\\s+)?(?:(?:global\\s+|local\\s+)?(?:temp|temporary|unlogged|external|virtual)\\s+)*table\\s+(?:if\\s+not\\s+exists\\s+)?(${QNAME})`,
  'i',
);
const RE_VIEW = new RegExp(
  `^\\s*create\\s+(?:or\\s+replace\\s+)?(?:(temp|temporary|materialized|recursive)\\s+)*view\\s+(?:if\\s+not\\s+exists\\s+)?(${QNAME})`,
  'i',
);
const RE_INDEX = new RegExp(
  `^\\s*create\\s+(unique\\s+)?(?:(?:clustered|nonclustered|fulltext|spatial|bitmap)\\s+)?index\\s+(?:concurrently\\s+)?(?:if\\s+not\\s+exists\\s+)?(?:(${QNAME})\\s+)?on\\s+(?:only\\s+)?(${QNAME})`,
  'i',
);
const RE_ALTER = new RegExp(
  `^\\s*alter\\s+table\\s+(?:only\\s+)?(?:if\\s+exists\\s+)?(${QNAME})\\s+`,
  'i',
);
const RE_FK = new RegExp(
  `^foreign\\s+key\\s*(?:${IDENT}\\s*)?\\(([^)]*)\\)\\s*references\\s+(${QNAME})\\s*(?:\\(([^)]*)\\))?`,
  'i',
);
const RE_REFS = new RegExp(`\\breferences\\s+(${QNAME})\\s*(?:\\(\\s*([^)]*)\\))?`, 'i');
const COLUMN_WORDS =
  /\b(?:not\s+null|null|primary\s+key|references|default|unique|check|constraint|generated|auto_increment|autoincrement|collate|comment|identity|as|on\s+update)\b/i;

const unquote = (s: string): string =>
  s
    .replace(/\s*\.\s*/g, '.')
    .replace(/["`[\]]/g, '')
    .trim();

/** The SQL with comments and string literals turned into spaces (line breaks stay), so patterns cannot trip on them. */
function sqlStrip(text: string): string {
  const out: string[] = [];
  const n = text.length;
  let last = 0;
  let i = 0;
  const cut = (from: number, to: number): void => {
    out.push(text.slice(last, from), blank(text.slice(from, to)));
    last = to;
    i = to;
  };
  while (i < n) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '-' && next === '-') {
      const e = text.indexOf('\n', i);
      cut(i, e < 0 ? n : e);
    } else if (ch === '/' && next === '*') {
      const e = text.indexOf('*/', i + 2);
      cut(i, e < 0 ? n : e + 2);
    } else if (ch === '#' && /^[ \t]*$/.test(text.slice(text.lastIndexOf('\n', i - 1) + 1, i))) {
      const e = text.indexOf('\n', i);
      cut(i, e < 0 ? n : e);
    } else if (ch === "'") {
      let j = i + 1;
      for (;;) {
        const e = text.indexOf("'", j);
        if (e < 0) {
          j = n;
          break;
        }
        if (text[e + 1] === "'") {
          j = e + 2;
          continue;
        }
        j = e + 1;
        break;
      }
      cut(i, j);
    } else if (ch === '"' || ch === '`') {
      const e = text.indexOf(ch, i + 1);
      i = e < 0 ? n : e + 1;
    } else if (ch === '$' && !/[\w$]/.test(text[i - 1] ?? ' ')) {
      const tag = /^\$[A-Za-z_]*\$/.exec(text.slice(i, i + 40));
      if (tag) {
        const e = text.indexOf(tag[0], i + tag[0].length);
        cut(i, e < 0 ? n : e + tag[0].length);
      } else i++;
    } else i++;
  }
  out.push(text.slice(last));
  return out.join('');
}

/** The index of the ")" that closes the "(" at `open`, or the end of the text. */
function matchParen(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return s.length;
}

/** Split a text at its commas that are outside parentheses. */
function splitTop(s: string): Array<{ text: string; start: number }> {
  const parts: Array<{ text: string; start: number }> = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      parts.push({ text: s.slice(from, i), start: from });
      from = i + 1;
    }
  }
  parts.push({ text: s.slice(from), start: from });
  return parts;
}

interface SqlCol {
  name: string;
  type: string;
  pk: boolean;
  required: boolean;
  fk?: string;
  line: number;
}

interface SqlTable {
  name: string;
  line: number;
  cols: SqlCol[];
}

const colNames = (s: string): string[] =>
  s
    .split(',')
    .map((p) => unquote(p).toLowerCase())
    .filter((p) => p !== '');

/** Apply the table-level constraints and a column definition of a table to the table. */
function applyElement(t: SqlTable, el: string, line: number): void {
  let e = el.replace(/\s+/g, ' ').trim();
  if (!e) return;
  const cm = new RegExp(`^constraint\\s+${IDENT}\\s+(.*)$`, 'i').exec(e);
  if (cm) e = cm[1] as string;
  const find = (name: string): SqlCol | undefined =>
    t.cols.find((c) => c.name.toLowerCase() === name);
  const pk = /^primary\s+key\s*\(([^)]*)\)/i.exec(e);
  if (pk) {
    for (const n of colNames(pk[1] as string)) {
      const col = find(n);
      if (col) {
        col.pk = true;
        col.required = true;
      }
    }
    return;
  }
  const fk = RE_FK.exec(e);
  if (fk) {
    const target = unquote(fk[2] as string);
    const tcols = colNames(fk[3] ?? '');
    colNames(fk[1] as string).forEach((n, i) => {
      const col = find(n);
      if (col) col.fk = tcols[i] ? `${target}.${tcols[i]}` : target;
    });
    return;
  }
  if (
    /^(?:unique|check|exclude|fulltext|spatial|like|period)\b/i.test(e) ||
    new RegExp(`^(?:key|index)\\s+(?:${IDENT}\\s*)?\\(`, 'i').test(e)
  )
    return;
  const m = new RegExp(`^(${IDENT})\\s*(.*)$`).exec(e);
  if (!m) return;
  const rest = m[2] as string;
  const cut = rest.search(COLUMN_WORDS);
  let type = (cut < 0 ? rest : rest.slice(0, cut)).trim().toLowerCase();
  type = /^(?:enum|set)\s*\(/.test(type)
    ? (type.split('(')[0] as string).trim()
    : type
        .replace(/\s*\(\s*/g, '(')
        .replace(/\s*,\s*/g, ',')
        .replace(/\s*\)/g, ')');
  const isPk = /\bprimary\s+key\b/i.test(rest);
  const col: SqlCol = {
    name: unquote(m[1] as string),
    type,
    pk: isPk,
    required: isPk || /\bnot\s+null\b/i.test(rest),
    line,
  };
  const ref = RE_REFS.exec(rest);
  if (ref) {
    const first = colNames(ref[2] ?? '')[0];
    col.fk = first ? `${unquote(ref[1] as string)}.${first}` : unquote(ref[1] as string);
  }
  t.cols.push(col);
}

function sqlOutline(c: Ctx): FileOutline {
  const clean = sqlStrip(c.text);
  const lineAt = lineLocator(clean);
  const tables = new Map<string, SqlTable>();
  const views: OutlineRow[] = [];
  const indexes: OutlineRow[] = [];
  let start = 0;
  let depth = 0;
  const statements: Array<[number, number]> = [];
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ';' && depth === 0) {
      statements.push([start, i]);
      start = i + 1;
    }
  }
  statements.push([start, clean.length]);
  for (const [from, to] of statements) {
    const s = clean.slice(from, to);
    const lead = s.length - s.trimStart().length;
    if (lead === s.length) continue;
    const head = s.slice(0, 400);
    const line = lineAt(from + lead);
    const tm = RE_TABLE.exec(head);
    if (tm) {
      const name = unquote(tm[1] as string);
      const table: SqlTable = { name, line, cols: [] };
      const after = s.slice(tm[0].length);
      const open = after.search(/\S/);
      if (open >= 0 && after[open] === '(') {
        const base = tm[0].length + open;
        const close = matchParen(s, base);
        for (const part of splitTop(s.slice(base + 1, close))) {
          const at =
            from + base + 1 + part.start + (part.text.length - part.text.trimStart().length);
          applyElement(table, part.text, lineAt(at));
        }
      }
      if (!tables.has(name.toLowerCase())) tables.set(name.toLowerCase(), table);
      continue;
    }
    const vm = RE_VIEW.exec(head);
    if (vm) {
      const mat = /materialized/i.test(vm[0]);
      views.push({
        id: `v:${unquote(vm[2] as string)}`,
        parent: null,
        depth: 0,
        glyph: 'view',
        label: unquote(vm[2] as string),
        ...(mat ? { detail: 'materialized' } : {}),
        line,
      });
      continue;
    }
    const im = RE_INDEX.exec(head);
    if (im) {
      const table = unquote(im[3] as string);
      const open = s.indexOf('(', im[0].length);
      const cols =
        open < 0
          ? ''
          : s
              .slice(open + 1, matchParen(s, open))
              .replace(/\s+/g, ' ')
              .trim();
      const name = im[2] ? unquote(im[2]) : '';
      indexes.push({
        id: `i:${name || table}:${line}`,
        parent: null,
        depth: 0,
        glyph: 'index',
        label: name || `on ${table}`,
        detail: clip(`${im[1] ? 'unique · ' : ''}${table}${cols ? ` (${cols})` : ''}`),
        line,
      });
      continue;
    }
    const am = RE_ALTER.exec(head);
    if (am) {
      const table = tables.get(unquote(am[1] as string).toLowerCase());
      if (!table) continue;
      for (const part of splitTop(s.slice(am[0].length))) {
        const add = /^\s*add\s+(?:column\s+)?(?:if\s+not\s+exists\s+)?([\s\S]*)$/i.exec(part.text);
        if (add) applyElement(table, add[1] as string, line);
      }
    }
  }
  const tableRows: OutlineRow[] = [];
  const uniq = uniqer();
  let fkTotal = 0;
  for (const t of tables.values()) {
    if (tableRows.length >= TABLE_ROWS) break;
    const id = uniq(`t:${t.name}`);
    const refs = new Set<string>();
    for (const col of t.cols)
      if (col.fk) refs.add(col.fk.split('.').slice(0, -1).join('.') || col.fk);
    tableRows.push({
      id,
      parent: null,
      depth: 0,
      glyph: 'table',
      label: t.name,
      ...(refs.size ? { detail: clip(`→ ${[...refs].join(', ')}`) } : {}),
      count: t.cols.length,
      line: t.line,
      ...(t.cols.length ? { open: true } : {}),
    });
    for (const col of t.cols) {
      if (tableRows.length >= TABLE_ROWS) break;
      if (col.fk) fkTotal++;
      const parts = [col.type];
      if (col.fk) parts.push(`→ ${col.fk}`);
      if (col.required && !col.pk) parts.push('required');
      tableRows.push({
        id: uniq(`${id}.${col.name}`),
        parent: id,
        depth: 1,
        glyph: col.pk ? 'pk' : col.fk ? 'fk' : 'column',
        label: col.name,
        detail: clip(parts.filter((p) => p !== '').join(' · ')),
        line: col.line,
      });
    }
  }
  const sections: OutlineSection[] = [];
  if (tableRows.length) sections.push({ id: 'tables', title: 'Tables', rows: tableRows });
  if (views.length) sections.push({ id: 'views', title: 'Views', rows: views.slice(0, 250) });
  if (indexes.length)
    sections.push({ id: 'indexes', title: 'Indexes', rows: indexes.slice(0, 250) });
  const chips: OutlineChip[] = [];
  if (tables.size) chips.push({ text: plural(tables.size, 'table') });
  if (views.length) chips.push({ text: plural(views.length, 'view') });
  if (indexes.length) chips.push({ text: plural(indexes.length, 'index', 'indexes') });
  if (fkTotal) chips.push({ text: plural(fkTotal, 'foreign key') });
  if (chips.length === 0) chips.push({ text: 'No tables, views or indexes' });
  return { kind: 'sql', label: 'SQL', chips, sections, facts: [], source: 'file' };
}

// ---------------------------------------------------------------------------
// CSS, SCSS and Less

/** The style sheet with comments and strings turned into spaces, so a brace in them does not count. */
function cssStrip(text: string, line: boolean): string {
  const out: string[] = [];
  const n = text.length;
  let last = 0;
  let i = 0;
  const cut = (from: number, to: number): void => {
    out.push(text.slice(last, from), blank(text.slice(from, to)));
    last = to;
    i = to;
  };
  while (i < n) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '/' && next === '*') {
      const e = text.indexOf('*/', i + 2);
      cut(i, e < 0 ? n : e + 2);
    } else if (line && ch === '/' && next === '/' && text[i - 1] !== ':' && text[i - 1] !== '(') {
      const e = text.indexOf('\n', i);
      cut(i, e < 0 ? n : e);
    } else if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < n && text[j] !== ch && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1;
      cut(i, Math.min(n, j + 1));
    } else i++;
  }
  out.push(text.slice(last));
  return out.join('');
}

interface CssFrame {
  kind: 'at' | 'rule' | 'opaque';
  row: OutlineRow | null;
  decls: number;
  kids: number;
  fontFace: boolean;
}

const CSS_GROUPS = new Set([
  'media',
  'supports',
  'container',
  'layer',
  'scope',
  'document',
  'starting-style',
]);
const CSS_BLOCKS = new Set([
  'font-face',
  'page',
  'property',
  'counter-style',
  'font-feature-values',
  'view-transition',
]);

function cssOutline(c: Ctx): FileOutline {
  const ext = extOf(c.path);
  const clean = cssStrip(c.text, ext === '.scss' || ext === '.less');
  const lineAt = lineLocator(clean);
  const uniq = uniqer();
  const vars: OutlineRow[] = [];
  const rules: OutlineRow[] = [];
  const stack: CssFrame[] = [];
  let selectors = 0;
  let atRules = 0;
  let varTotal = 0;
  let overflow = 0;
  let start = 0;
  let paren = 0;

  /** The value of a declaration, read from the original text: the strings are still in it. */
  const declValue = (from: number, to: number): string =>
    c.text
      .slice(from, to)
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^[^:]*:/, '')
      .trim();

  const declaration = (from: number, to: number): void => {
    const raw = clean.slice(from, to);
    const stmt = raw.trim();
    if (!stmt) return;
    const top = stack[stack.length - 1];
    const vm = /^(--[\w-]+|\$[\w-]+|@[\w-]+)\s*:/.exec(stmt);
    if (vm && ((vm[1] as string)[0] !== '@' || ext === '.less')) {
      varTotal++;
      if (vars.length < VAR_ROWS) {
        const line = lineAt(from + (raw.length - raw.trimStart().length));
        const value = declValue(from, to).replace(/\s*!(?:default|global|important)\b/g, '');
        vars.push({
          id: uniq(`v:${vm[1]}:${line}`),
          parent: null,
          depth: 0,
          glyph: 'variable',
          label: vm[1] as string,
          detail: clip(value),
          line,
        });
      }
      return;
    }
    if (top?.kind === 'rule') {
      top.decls++;
      if (top.fontFace && top.row && !top.row.detail && /^font-family\s*:/i.test(stmt)) {
        top.row.detail = clip(declValue(from, to));
      }
    }
  };

  const open = (end: number): void => {
    const raw = clean.slice(start, end);
    const prelude = raw.trim().replace(/\s+/g, ' ');
    const top = stack[stack.length - 1];
    const listed = top === undefined || (top.kind === 'at' && top.row !== null);
    const frame: CssFrame = { kind: 'opaque', row: null, decls: 0, kids: 0, fontFace: false };
    const parentRow = top?.row ?? null;
    const addRow = (glyph: string, label: string): OutlineRow | null => {
      if (rules.length >= MAX_ROWS - VAR_ROWS - 1) {
        overflow++;
        return null;
      }
      const line = lineAt(start + (raw.length - raw.trimStart().length));
      const row: OutlineRow = {
        id: uniq(`r:${line}:${rules.length}`),
        parent: parentRow ? parentRow.id : null,
        depth: parentRow ? parentRow.depth + 1 : 0,
        glyph,
        label: clip(label, 80),
        line,
      };
      rules.push(row);
      if (top) top.kids++;
      return row;
    };
    if (prelude.startsWith('@')) {
      const name = (/^@([\w-]+)/.exec(prelude)?.[1] ?? '').toLowerCase();
      const base = name.replace(/^-[a-z]+-/, '');
      if (listed) {
        if (CSS_GROUPS.has(base)) {
          frame.kind = 'at';
          frame.row = addRow('media', prelude);
          atRules++;
        } else if (base === 'keyframes') {
          frame.row = addRow('media', prelude);
          atRules++;
        } else if (CSS_BLOCKS.has(base)) {
          frame.kind = 'rule';
          frame.fontFace = base === 'font-face';
          frame.row = addRow('media', prelude);
          atRules++;
        } else if (base === 'mixin' || base === 'function') {
          frame.row = addRow('fn', prelude.replace(/\(.*$/, ''));
        }
      }
    } else if (listed && prelude) {
      frame.kind = 'rule';
      frame.row = addRow('selector', prelude);
      selectors++;
    }
    stack.push(frame);
  };

  const close = (): void => {
    const frame = stack.pop();
    if (!frame?.row) return;
    frame.row.count = frame.kind === 'rule' ? frame.decls : frame.kids;
    if (frame.kids > 0 && frame.row.depth < 2) frame.row.open = true;
  };

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === '(') paren++;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '#' && clean[i + 1] === '{') {
      let d = 0;
      for (; i < clean.length; i++) {
        if (clean[i] === '{') d++;
        else if (clean[i] === '}' && --d === 0) break;
      }
    } else if (paren === 0 && ch === '{') {
      open(i);
      start = i + 1;
    } else if (paren === 0 && ch === ';') {
      declaration(start, i);
      start = i + 1;
    } else if (ch === '}') {
      declaration(start, i);
      close();
      start = i + 1;
      paren = 0;
    }
  }
  while (stack.length) close();
  if (overflow) {
    rules.push({
      id: '~more',
      parent: null,
      depth: 0,
      glyph: 'more',
      label: `+${overflow} more`,
    });
  }
  const sections: OutlineSection[] = [];
  if (vars.length) sections.push({ id: 'variables', title: 'Variables', rows: vars });
  if (rules.length) sections.push({ id: 'selectors', title: 'Selectors', rows: rules });
  const chips: OutlineChip[] = [];
  if (selectors) chips.push({ text: plural(selectors, 'selector') });
  if (varTotal) chips.push({ text: plural(varTotal, 'variable') });
  if (atRules) chips.push({ text: plural(atRules, 'at-rule') });
  if (chips.length === 0 && c.text.trim() === '') chips.push({ text: 'Empty' });
  return {
    kind: 'css',
    label: ext === '.scss' ? 'SCSS' : ext === '.less' ? 'Less' : 'CSS',
    chips,
    sections,
    facts: [],
    source: 'file',
  };
}

// ---------------------------------------------------------------------------
// Dockerfile

/** Split a text on spaces, keeping quoted parts together. Quotes are removed. */
function shellWords(s: string): string[] {
  const words: string[] = [];
  let cur = '';
  let quote = '';
  let has = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i] as string;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < s.length) {
        cur += s[++i];
      } else if (ch === quote) quote = '';
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (ch === '\\' && i + 1 < s.length) {
      cur += s[++i];
      has = true;
    } else if (ch === ' ' || ch === '\t') {
      if (has || cur) words.push(cur);
      cur = '';
      has = false;
    } else {
      cur += ch;
      has = true;
    }
  }
  if (has || cur) words.push(cur);
  return words;
}

const dirOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf('/')));

function dockerfileOutline(c: Ctx): FileOutline {
  const lines = c.text.split('\n');
  const exists = existenceOf(c.known);
  const rows: OutlineRow[] = [];
  const uniq = uniqer();
  let stage: OutlineRow | null = null;
  let stages = 0;
  let envs = 0;
  let instructions = 0;
  const ports = new Set<string>();
  const stagePorts = new Set<string>();
  const add = (row: OutlineRow): void => {
    if (rows.length >= MAX_ROWS) return;
    rows.push(row);
    if (row.parent !== null && stage) stage.count = (stage.count ?? 0) + 1;
  };
  for (let li = 0; li < lines.length; li++) {
    let raw = (lines[li] as string).replace(/\r$/, '').slice(0, 4000);
    const first = li + 1;
    if (raw.trim() === '' || raw.trim().startsWith('#')) continue;
    while (/\\\s*$/.test(raw) && li + 1 < lines.length && raw.length < 8000) {
      li++;
      const nextLine = (lines[li] as string).replace(/\r$/, '');
      if (nextLine.trim().startsWith('#')) continue;
      raw = `${raw.replace(/\\\s*$/, '')} ${nextLine.trim()}`;
    }
    const head = /^\s*([A-Za-z]+)\s*([\s\S]*)$/.exec(raw);
    if (!head) continue;
    const op = (head[1] as string).toUpperCase();
    const args = (head[2] as string).trim();
    const heredoc = /<<-?\s*["']?(\w+)["']?/.exec(args);
    if (heredoc) {
      const marker = heredoc[1] as string;
      while (li + 1 < lines.length && (lines[li + 1] as string).trim() !== marker) li++;
      li++;
    }
    const parent = stage ? stage.id : null;
    const depth = stage ? 1 : 0;
    if (op === 'FROM') {
      instructions++;
      const words = shellWords(args).filter((w) => !w.startsWith('--'));
      const image = words[0] ?? '';
      const asAt = words.findIndex((w) => w.toUpperCase() === 'AS');
      const name = asAt > 0 ? (words[asAt + 1] ?? '') : '';
      stages++;
      stagePorts.clear();
      stage = {
        id: uniq(`st:${stages}`),
        parent: null,
        depth: 0,
        glyph: 'stage',
        label: name || `Stage ${stages}`,
        detail: clip(image),
        count: 0,
        line: first,
        open: true,
      };
      if (rows.length < MAX_ROWS) rows.push(stage);
    } else if (op === 'EXPOSE') {
      instructions++;
      for (const p of shellWords(args)) {
        if (stagePorts.has(p)) continue;
        stagePorts.add(p);
        ports.add(p.replace(/\/(?:tcp|udp)$/i, ''));
        const proto = /\/(tcp|udp)$/i.exec(p)?.[1]?.toLowerCase() ?? 'tcp';
        add({
          id: uniq(`${parent ?? 'g'}/port:${p}`),
          parent,
          depth,
          glyph: 'port',
          label: p.replace(/\/(?:tcp|udp)$/i, ''),
          detail: proto,
          line: first,
        });
      }
    } else if (op === 'ENV' || op === 'ARG') {
      instructions++;
      const words = shellWords(args);
      const named = words.length > 0 && (words[0] as string).includes('=');
      const list = op === 'ENV' && !named ? words.slice(0, 1) : words;
      for (const w of list) {
        const name = w.split('=')[0] as string;
        if (!/^[A-Za-z_][\w.-]*$/.test(name)) continue;
        envs++;
        add({
          id: uniq(`${parent ?? 'g'}/env:${name}`),
          parent,
          depth,
          glyph: 'env',
          label: name,
          ...(op === 'ARG' ? { detail: 'build argument' } : {}),
          line: first,
        });
      }
    } else if (op === 'COPY' || op === 'ADD') {
      instructions++;
      let words: string[];
      if (args.startsWith('[')) {
        try {
          const parsed: unknown = JSON.parse(args);
          words = Array.isArray(parsed)
            ? parsed.filter((p): p is string => typeof p === 'string')
            : [];
        } catch {
          words = shellWords(args);
        }
      } else words = shellWords(args);
      if (words.some((w) => w.startsWith('--from'))) continue;
      const plain = words.filter((w) => !w.startsWith('--'));
      const dest = plain.length > 1 ? (plain[plain.length - 1] as string) : '';
      for (const src of plain.slice(0, -1).slice(0, 50)) {
        const label = `${src}`;
        if (/^[a-z][a-z0-9+.-]*:\/\//i.test(src)) {
          add({
            id: uniq(`${parent ?? 'g'}/src:${src}`),
            parent,
            depth,
            glyph: 'link-web',
            label: clip(label, 60),
            detail: clip(`→ ${dest}`),
            line: first,
          });
          continue;
        }
        const target = /[*?[]/.test(src)
          ? null
          : resolvePath(`${dirOf(c.path)}/x`.replace(/^\//, ''), src);
        const missing = target !== null && exists ? !exists(target) : false;
        const row: OutlineRow = {
          id: uniq(`${parent ?? 'g'}/src:${src}`),
          parent,
          depth,
          glyph: missing ? 'link-missing' : 'link-file',
          label: clip(label, 60),
          detail: clip(`→ ${dest}`),
          line: first,
        };
        if (target !== null) row.target = target;
        if (missing) row.tone = 'warn';
        add(row);
      }
    } else if (op === 'CMD' || op === 'ENTRYPOINT') {
      instructions++;
      let shown = args;
      if (args.startsWith('[')) {
        try {
          const parsed: unknown = JSON.parse(args);
          if (Array.isArray(parsed)) shown = parsed.map(String).join(' ');
        } catch {
          shown = args;
        }
      }
      add({
        id: uniq(`${parent ?? 'g'}/${op.toLowerCase()}`),
        parent,
        depth,
        glyph: 'script',
        label: op,
        detail: clip(shown),
        line: first,
      });
    } else instructions++;
  }
  const chips: OutlineChip[] = [];
  if (stages) chips.push({ text: plural(stages, 'stage') });
  if (ports.size) chips.push({ text: plural(ports.size, 'port') });
  if (envs) chips.push({ text: plural(envs, 'variable') });
  if (stages === 0 && instructions > 0) chips.push({ text: 'No FROM line', tone: 'warn' });
  if (instructions === 0 && c.text.trim() === '') chips.push({ text: 'Empty' });
  return {
    kind: 'dockerfile',
    label: 'Dockerfile',
    chips,
    sections: rows.length ? [{ id: 'stages', title: 'Stages', rows }] : [],
    facts: [],
    source: 'file',
  };
}

// ---------------------------------------------------------------------------
// .http and .rest

const HTTP_METHODS = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
  'TRACE',
  'CONNECT',
  'WEBSOCKET',
  'GRAPHQL',
  'GRPC',
  'QUERY',
]);

/** A request line: "POST https://x/y HTTP/1.1", or a bare address (a GET). */
function requestLine(t: string): { method: string; url: string } | null {
  const m = /^([A-Za-z]{3,10})\s+(\S+)(?:\s+HTTP\/[\d.]+)?\s*$/.exec(t);
  if (m && HTTP_METHODS.has((m[1] as string).toUpperCase()))
    return { method: (m[1] as string).toUpperCase(), url: m[2] as string };
  if (/^(?:https?:\/\/|\{\{|\/)\S*$/.test(t)) return { method: 'GET', url: t };
  return null;
}

function httpOutline(c: Ctx): FileOutline {
  const lines = c.text.split('\n');
  const rows: OutlineRow[] = [];
  const uniq = uniqer();
  let req: OutlineRow | null = null;
  let name: string | null = null;
  let state: 'idle' | 'headers' | 'body' = 'idle';
  let script: { label: string; line: number; lines: number } | null = null;
  let pendingScripts: Array<{ label: string; line: number; lines: number }> = [];
  let requests = 0;
  let checks = 0;
  let scripts = 0;
  const child = (glyph: string, label: string, line: number, detail?: string): void => {
    if (rows.length >= MAX_ROWS) return;
    rows.push({
      id: uniq(`${req ? req.id : 'g'}/${glyph}:${label}`),
      parent: req ? req.id : null,
      depth: req ? 1 : 0,
      glyph,
      label: clip(label, 80),
      ...(detail ? { detail: clip(detail) } : {}),
      line,
    });
    if (req) req.count = (req.count ?? 0) + 1;
  };
  const addScript = (s: { label: string; line: number; lines: number }): void => {
    scripts++;
    child('script', s.label, s.line, plural(s.lines, 'line'));
  };
  for (let li = 0; li < lines.length; li++) {
    const line = (lines[li] as string).replace(/\r$/, '').slice(0, 2000);
    const t = line.trim();
    const no = li + 1;
    if (script) {
      script.lines++;
      if (t.includes('%}')) {
        if (req) addScript(script);
        else pendingScripts.push(script);
        script = null;
      }
      continue;
    }
    if (/^#{3,}(?:\s|$)/.test(t)) {
      req = null;
      state = 'idle';
      name = t.replace(/^#+\s*/, '') || null;
      pendingScripts = [];
      continue;
    }
    const nm = /^(?:#|\/\/)\s*@name\s+(\S.*)$/.exec(t);
    if (nm) {
      name = (nm[1] as string).trim();
      continue;
    }
    const marker = /^([<>])\s*\{%/.exec(t);
    if (marker) {
      const label = marker[1] === '<' ? 'Before the request' : 'After the response';
      const s = { label, line: no, lines: 1 };
      if (t.indexOf('%}', t.indexOf('{%') + 2) >= 0) {
        if (req) addScript(s);
        else pendingScripts.push(s);
      } else script = s;
      continue;
    }
    if (state === 'idle') {
      if (t === '' || t.startsWith('#') || t.startsWith('//') || /^@[\w.-]+\s*=/.test(t)) continue;
      const r = requestLine(t);
      if (!r) continue;
      requests++;
      const [pathOnly, query] = r.url.split('?') as [string, string | undefined];
      const shown = `${pathOnly}${query !== undefined ? '?…' : ''}`;
      if (rows.length >= MAX_ROWS) {
        state = 'headers';
        continue;
      }
      req = {
        id: uniq(`req:${no}`),
        parent: null,
        depth: 0,
        glyph: 'request',
        label: clip(name ?? `${r.method} ${shown}`, 80),
        ...(name ? { detail: clip(`${r.method} ${shown}`) } : {}),
        count: 0,
        line: no,
        open: true,
      };
      rows.push(req);
      name = null;
      state = 'headers';
      for (const s of pendingScripts) addScript(s);
      pendingScripts = [];
      continue;
    }
    if (t.startsWith('>') && !t.startsWith('>>')) {
      const file = /^>\s*(\S+\.(?:js|mjs))\s*$/.exec(t);
      if (file) {
        scripts++;
        child('script', file[1] as string, no, 'file');
        continue;
      }
      if (/(==|!=|>=|<=|=~|\bcontains\b|\bmatches\b|\bexists\b)/.test(t)) {
        checks++;
        child('check', t.slice(1).trim(), no);
        continue;
      }
    }
    if (state === 'headers') {
      if (t === '') {
        state = 'body';
        continue;
      }
      if (t.startsWith('#') || t.startsWith('//') || /^[?&]/.test(t)) continue;
      const h = /^([\w!#$%&'*+.^`|~-]+)\s*:/.exec(t);
      if (h) child('header', h[1] as string, no);
      else state = 'body';
    }
  }
  const chips: OutlineChip[] = [];
  if (requests) chips.push({ text: plural(requests, 'request') });
  if (checks) chips.push({ text: plural(checks, 'check') });
  if (scripts) chips.push({ text: plural(scripts, 'script') });
  if (chips.length === 0)
    chips.push({ text: c.text.trim() === '' ? 'Empty' : 'No requests found' });
  return {
    kind: 'http',
    label: 'HTTP requests',
    chips,
    sections: rows.length ? [{ id: 'requests', title: 'Requests', rows }] : [],
    facts: [],
    source: 'file',
  };
}

// ---------------------------------------------------------------------------
// CSV and TSV

interface Delimited {
  rows: string[][];
  total: number;
  ragged: boolean;
}

/** Read records with quotes ("a,b" and ""), keeping the first `keep` and counting all of them. */
function parseDelimited(text: string, delim: string, keep: number): Delimited {
  const rows: string[][] = [];
  let rec: string[] = [];
  let field = '';
  let inQuote = false;
  let total = 0;
  let width = -1;
  let ragged = false;
  const endRecord = (): void => {
    if (rec.length === 0 && field === '') return;
    rec.push(field);
    total++;
    if (total <= keep) rows.push(rec);
    if (width < 0) width = rec.length;
    else if (rec.length !== width) ragged = true;
    rec = [];
    field = '';
  };
  const n = text.length;
  for (let i = 0; i < n; i++) {
    const ch = text[i] as string;
    const building = total <= keep && field.length < 200;
    if (inQuote) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          if (building) field += '"';
          i++;
        } else inQuote = false;
      } else if (building) field += ch;
    } else if (ch === '"' && field === '') inQuote = true;
    else if (ch === delim) {
      rec.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      endRecord();
    } else if (building) field += ch;
  }
  endRecord();
  return { rows, total, ragged };
}

const INT_RE = /^[+-]?(?:0|[1-9]\d{0,17})$/;
const NUM_RE = /^[+-]?(?:(?:0|[1-9]\d*)(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const BOOL_RE = /^(?:true|false|yes|no)$/i;
const DATE_RE =
  /^(?:\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?|\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4})$/;

function inferType(values: string[]): string {
  let isInt = true;
  let isNum = true;
  let isBool = true;
  let isDate = true;
  let seen = 0;
  for (const raw of values) {
    const v = raw.trim();
    if (v === '') continue;
    seen++;
    if (isInt && !INT_RE.test(v)) isInt = false;
    if (isNum && !NUM_RE.test(v)) isNum = false;
    if (isBool && !BOOL_RE.test(v)) isBool = false;
    if (isDate && !DATE_RE.test(v)) isDate = false;
  }
  if (seen === 0) return 'empty';
  if (isBool) return 'boolean';
  if (isInt) return 'integer';
  if (isNum) return 'number';
  if (isDate) return 'date';
  return 'text';
}

function csvOutline(c: Ctx): FileOutline {
  const tsv = extOf(c.path) === '.tsv';
  const text = c.text.replace(/^﻿/, '');
  let delim = '\t';
  if (!tsv) {
    const headLine = (text.split('\n', 1)[0] ?? '').slice(0, 4096);
    let best = -1;
    delim = ',';
    for (const d of [',', ';', '\t', '|']) {
      let count = 0;
      let quote = false;
      for (const ch of headLine) {
        if (ch === '"') quote = !quote;
        else if (!quote && ch === d) count++;
      }
      if (count > best && count > 0) {
        best = count;
        delim = d;
      }
    }
  }
  const parsed = parseDelimited(text, delim, CSV_ROWS + 1);
  const header = parsed.rows[0];
  const word =
    tsv || delim === '\t'
      ? 'TSV'
      : delim === ','
        ? 'CSV'
        : delim === ';'
          ? 'CSV · semicolon'
          : 'CSV · pipe';
  if (!header) {
    return {
      kind: 'csv',
      label: word,
      chips: [{ text: text.trim() === '' ? 'Empty' : 'No rows' }],
      sections: [],
      facts: [],
      source: 'file',
    };
  }
  const data = parsed.rows.slice(1);
  const rows: OutlineRow[] = [];
  const uniq = uniqer();
  header.slice(0, MAX_ROWS).forEach((h, i) => {
    const values = data.map((r) => r[i] ?? '');
    const blanks = values.filter((v) => v.trim() === '').length;
    const type = inferType(values);
    rows.push({
      id: uniq(`c:${i}`),
      parent: null,
      depth: 0,
      glyph: 'column',
      label: clip(h.trim() || `column ${i + 1}`, 60),
      detail: blanks && type !== 'empty' ? `${type} · ${blanks} blank` : type,
      line: 1,
    });
  });
  const chips: OutlineChip[] = [{ text: plural(header.length, 'column') }];
  const read = Math.max(0, parsed.total - 1);
  chips.push({ text: c.truncated ? `at least ${read} rows read` : `${read} rows read` });
  if (parsed.ragged) chips.push({ text: 'Rows differ in width', tone: 'warn' });
  return {
    kind: 'csv',
    label: word,
    chips,
    sections: [{ id: 'columns', title: 'Columns', rows }],
    facts: [],
    source: 'file',
  };
}

// ---------------------------------------------------------------------------
// Notebook

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const NOTEBOOK_LANGS: Record<string, string> = {
  python: 'Python',
  r: 'R',
  julia: 'Julia',
  javascript: 'JavaScript',
  typescript: 'TypeScript',
  scala: 'Scala',
  ruby: 'Ruby',
  bash: 'Shell',
  sql: 'SQL',
  java: 'Java',
  go: 'Go',
  rust: 'Rust',
};

function notebookOutline(c: Ctx): FileOutline {
  let nb: unknown = null;
  try {
    nb = JSON.parse(c.text);
  } catch {
    nb = null;
  }
  if (!isRecord(nb)) {
    return {
      kind: 'notebook',
      label: 'Notebook',
      chips: c.truncated
        ? []
        : [{ text: c.text.trim() === '' ? 'Empty' : 'Does not parse', tone: 'warn' }],
      sections: [],
      facts: [],
      source: 'pattern',
    };
  }
  let cells: unknown[] = [];
  if (Array.isArray(nb.cells)) cells = nb.cells;
  else if (
    Array.isArray(nb.worksheets) &&
    isRecord(nb.worksheets[0]) &&
    Array.isArray(nb.worksheets[0].cells)
  )
    cells = nb.worksheets[0].cells;
  const meta = isRecord(nb.metadata) ? nb.metadata : {};
  const info = isRecord(meta.language_info) ? meta.language_info : {};
  const spec = isRecord(meta.kernelspec) ? meta.kernelspec : {};
  const langRaw = String(info.name ?? spec.language ?? '').toLowerCase();
  const lang = langRaw
    ? (NOTEBOOK_LANGS[langRaw] ?? langRaw[0]?.toUpperCase() + langRaw.slice(1))
    : '';
  const lineAt = lineLocator(c.text);
  const marks: number[] = [];
  const re = /(?<!\\)"cell_type"/g;
  for (let m = re.exec(c.text); m && marks.length <= cells.length + 1; m = re.exec(c.text))
    marks.push(m.index);
  const useLines = marks.length === cells.length;
  const rows: OutlineRow[] = [];
  let code = 0;
  let text = 0;
  let outputs = 0;
  let errors = 0;
  cells.slice(0, MAX_ROWS).forEach((cell, i) => {
    const o = isRecord(cell) ? cell : {};
    const type = String(o.cell_type ?? 'code');
    const src = Array.isArray(o.source)
      ? o.source.map(String).join('')
      : typeof o.source === 'string'
        ? o.source
        : '';
    const firstLine = src.split('\n').find((l) => l.trim() !== '') ?? '';
    const outs = Array.isArray(o.outputs) ? o.outputs : [];
    const hasError = outs.some((x) => isRecord(x) && x.output_type === 'error');
    const isCode = type === 'code';
    if (isCode) code++;
    else text++;
    outputs += outs.length;
    if (hasError) errors++;
    const ec = o.execution_count;
    const row: OutlineRow = {
      id: `cell:${i + 1}`,
      parent: null,
      depth: 0,
      glyph: isCode ? 'cell-code' : 'cell-text',
      label: clip(
        isCode
          ? firstLine || '(empty)'
          : headingText(firstLine.replace(/^[#>\s-]+/, '')) || (type === 'raw' ? 'raw' : '(empty)'),
        60,
      ),
      detail: isCode
        ? typeof ec === 'number'
          ? `run ${ec}`
          : 'not run'
        : type === 'raw'
          ? 'raw'
          : /^\s*#/.test(firstLine)
            ? 'heading'
            : 'text',
    };
    if (outs.length) row.count = outs.length;
    if (hasError) row.tone = 'warn';
    if (useLines) row.line = lineAt(marks[i] as number);
    rows.push(row);
  });
  const chips: OutlineChip[] = [{ text: plural(cells.length, 'cell') }];
  if (code) chips.push({ text: `${code} code` });
  if (text) chips.push({ text: `${text} text` });
  if (outputs) chips.push({ text: plural(outputs, 'output') });
  if (errors)
    chips.push({ text: plural(errors, 'cell with an error', 'cells with an error'), tone: 'warn' });
  return {
    kind: 'notebook',
    label: `Notebook${lang ? ` · ${lang}` : ''}`,
    chips,
    sections: rows.length ? [{ id: 'cells', title: 'Cells', rows }] : [],
    facts: [],
    source: 'file',
  };
}

// ---------------------------------------------------------------------------
// Images

const u16be = (b: Uint8Array, o: number): number => ((b[o] ?? 0) << 8) | (b[o + 1] ?? 0);
const u16le = (b: Uint8Array, o: number): number => (b[o] ?? 0) | ((b[o + 1] ?? 0) << 8);
const u32be = (b: Uint8Array, o: number): number => u16be(b, o) * 65536 + u16be(b, o + 2);
const u32le = (b: Uint8Array, o: number): number => u16le(b, o) + u16le(b, o + 2) * 65536;
const ascii = (b: Uint8Array, o: number, n: number): string => {
  let s = '';
  for (let i = o; i < o + n && i < b.length; i++) s += String.fromCharCode(b[i] as number);
  return s;
};

const SVG_UNITS: Record<string, number> = {
  '': 1,
  px: 1,
  pt: 4 / 3,
  pc: 16,
  in: 96,
  cm: 96 / 2.54,
  mm: 96 / 25.4,
};

function svgInfo(text: string): { type: string; width: number; height: number } | null {
  const at = text.indexOf('<svg');
  if (at < 0) return null;
  const end = text.indexOf('>', at);
  const tag = text.slice(at, end < 0 ? at + 4000 : Math.min(end, at + 4000));
  const size = (name: string): number | null => {
    const m = new RegExp(`\\s${name}\\s*=\\s*["']\\s*([\\d.]+)\\s*([a-z%]*)\\s*["']`, 'i').exec(
      tag,
    );
    if (!m) return null;
    const unit = (m[2] as string).toLowerCase();
    const factor = SVG_UNITS[unit];
    const v = Number.parseFloat(m[1] as string);
    return factor === undefined || !Number.isFinite(v) || v <= 0 ? null : Math.round(v * factor);
  };
  let width = size('width');
  let height = size('height');
  if (width === null || height === null) {
    const vb =
      /\sviewBox\s*=\s*["']\s*[-\d.eE]+[\s,]+[-\d.eE]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*["']/.exec(
        tag,
      );
    if (vb) {
      const vw = Math.round(Number.parseFloat(vb[1] as string));
      const vh = Math.round(Number.parseFloat(vb[2] as string));
      if (vw > 0 && vh > 0) {
        if (width === null && height === null) {
          width = vw;
          height = vh;
        } else if (width === null) width = Math.round(((height as number) * vw) / vh);
        else height = Math.round((width * vh) / vw);
      }
    }
  }
  return width && height ? { type: 'SVG', width, height } : { type: 'SVG', width: 0, height: 0 };
}

/** Image size and type from the first bytes: PNG, JPEG (SOF markers), GIF, WebP (VP8/VP8L/VP8X), BMP, ICO; for SVG pass the text (width/height or viewBox). */
export function imageInfo(
  bytes: Uint8Array,
  text?: string | null,
): { type: string; width: number; height: number; alpha?: boolean } | null {
  try {
    const b = bytes;
    if (b.length >= 24 && ascii(b, 1, 3) === 'PNG' && b[0] === 0x89) {
      const ct = b[25];
      return {
        type: 'PNG',
        width: u32be(b, 16),
        height: u32be(b, 20),
        alpha: ct === 4 || ct === 6,
      };
    }
    if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
      let p = 2;
      while (p + 9 < b.length) {
        if (b[p] !== 0xff) {
          p++;
          continue;
        }
        const m = b[p + 1] as number;
        if (m === 0xff) {
          p++;
          continue;
        }
        if (m === 0x01 || (m >= 0xd0 && m <= 0xd9)) {
          p += 2;
          continue;
        }
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
          return { type: 'JPEG', width: u16be(b, p + 7), height: u16be(b, p + 5), alpha: false };
        }
        p += 2 + u16be(b, p + 2);
      }
      return null;
    }
    if (b.length >= 10 && ascii(b, 0, 3) === 'GIF') {
      return { type: 'GIF', width: u16le(b, 6), height: u16le(b, 8) };
    }
    if (b.length >= 21 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP') {
      const chunk = ascii(b, 12, 4);
      if (chunk === 'VP8 ' && b.length >= 30) {
        return {
          type: 'WebP',
          width: u16le(b, 26) & 0x3fff,
          height: u16le(b, 28) & 0x3fff,
          alpha: false,
        };
      }
      if (chunk === 'VP8L' && b.length >= 25) {
        const v = u32le(b, 21);
        return {
          type: 'WebP',
          width: (v & 0x3fff) + 1,
          height: ((v >>> 14) & 0x3fff) + 1,
          alpha: ((v >>> 28) & 1) === 1,
        };
      }
      if (chunk === 'VP8X' && b.length >= 30) {
        return {
          type: 'WebP',
          width: ((b[24] as number) | ((b[25] as number) << 8) | ((b[26] as number) << 16)) + 1,
          height: ((b[27] as number) | ((b[28] as number) << 8) | ((b[29] as number) << 16)) + 1,
          alpha: ((b[20] as number) & 0x10) !== 0,
        };
      }
      return null;
    }
    if (b.length >= 26 && b[0] === 0x42 && b[1] === 0x4d) {
      if (u32le(b, 14) === 12) return { type: 'BMP', width: u16le(b, 18), height: u16le(b, 20) };
      const h = u32le(b, 22);
      return { type: 'BMP', width: u32le(b, 18), height: h > 0x7fffffff ? 4294967296 - h : h };
    }
    if (b.length >= 22 && b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0) {
      const count = Math.min(u16le(b, 4), 64);
      let w = 0;
      let h = 0;
      for (let i = 0; i < count && 6 + i * 16 + 2 <= b.length; i++) {
        const ew = (b[6 + i * 16] as number) || 256;
        const eh = (b[7 + i * 16] as number) || 256;
        if (ew * eh > w * h) {
          w = ew;
          h = eh;
        }
      }
      return w ? { type: 'ICO', width: w, height: h, alpha: true } : null;
    }
    let svg = text ?? null;
    if (svg === null && b.length > 4 && (b[0] === 0x3c || b[0] === 0xef))
      svg = new TextDecoder().decode(b.subarray(0, 8000));
    if (svg?.includes('<svg')) {
      const s = svgInfo(svg);
      return s && s.width > 0 ? { ...s, alpha: true } : null;
    }
  } catch {
    return null;
  }
  return null;
}

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
const COMMON_RATIOS: Array<[number, number]> = [
  [1, 1],
  [5, 4],
  [4, 3],
  [3, 2],
  [16, 10],
  [16, 9],
  [2, 1],
  [21, 9],
  [3, 1],
  [4, 1],
];

/** "Landscape, 16 : 9", "Portrait, 3 : 4" or "Square, 1 : 1". */
function shapeOf(w: number, h: number): string {
  if (w <= 0 || h <= 0) return '';
  if (Math.abs(w / h - 1) < 0.005) return 'Square, 1 : 1';
  const landscape = w > h;
  const long = Math.max(w, h);
  const short = Math.min(w, h);
  const g = gcd(long, short);
  let a = long / g;
  let b = short / g;
  if (a > 30 || b > 30) {
    const r = long / short;
    const hit = COMMON_RATIOS.find(([x, y]) => Math.abs(r / (x / y) - 1) < 0.015);
    if (hit) [a, b] = hit;
    else
      return `${landscape ? 'Landscape' : 'Portrait'}, ${landscape ? `${r.toFixed(2)} : 1` : `1 : ${r.toFixed(2)}`}`;
  }
  return `${landscape ? 'Landscape' : 'Portrait'}, ${landscape ? `${a} : ${b}` : `${b} : ${a}`}`;
}

function imageOutline(c: Ctx): FileOutline {
  const info = imageInfo(c.bytes ?? new Uint8Array(0), c.text === '' ? null : c.text);
  const facts: Array<[string, string]> = [];
  const chips: OutlineChip[] = [];
  const weight = c.size !== undefined ? formatBytes(c.size) : null;
  if (!info) {
    if (weight) facts.push(['Weight', weight]);
    chips.push({ text: 'Size not found', tone: 'warn' });
    return { kind: 'image', label: 'Image', chips, sections: [], facts, source: 'file' };
  }
  const dims = `${info.width} × ${info.height}`;
  facts.push(['Size', `${dims} px`]);
  facts.push(['Shape', shapeOf(info.width, info.height)]);
  facts.push(['Type', info.alpha ? `${info.type}, with transparency` : info.type]);
  if (weight) facts.push(['Weight', weight]);
  chips.push({ text: info.type }, { text: dims });
  if (weight) chips.push({ text: weight });
  return { kind: 'image', label: `${info.type} image`, chips, sections: [], facts, source: 'file' };
}

// ---------------------------------------------------------------------------
// PDF

function pdfOutline(c: Ctx): FileOutline {
  const bytes = (c.bytes ?? new Uint8Array(0)).subarray(0, MAX_BYTES);
  const s = new TextDecoder('latin1').decode(bytes);
  const facts: Array<[string, string]> = [];
  const chips: OutlineChip[] = [];
  const partial = c.size !== undefined && c.size > bytes.length;
  const header = /^%PDF-(\d\.\d)/.exec(s);
  if (!header && bytes.length > 0) {
    chips.push({ text: 'Not a PDF file', tone: 'warn' });
  }
  let scanned = 0;
  for (const _ of s.matchAll(/\/Type\s*\/Page(?![A-Za-z])/g)) scanned++;
  let rootCount: number | null = null;
  for (const m of s.matchAll(/\/Type\s*\/Pages(?![A-Za-z])/g)) {
    const at = m.index ?? 0;
    const from = Math.max(s.lastIndexOf('<<', at), at - 600);
    const stop = s.indexOf('endobj', at);
    const dict = s.slice(from, stop < 0 ? at + 1500 : Math.min(stop, at + 1500));
    if (/\/Parent\b/.test(dict)) continue;
    const count = /\/Count\s+(\d+)/.exec(dict);
    if (count) rootCount = Math.max(rootCount ?? 0, Number.parseInt(count[1] as string, 10));
  }
  const pages = rootCount ?? (scanned > 0 ? scanned : null);
  if (pages !== null) {
    const exact = rootCount !== null || !partial;
    facts.push(['Pages', exact ? String(pages) : `at least ${pages}`]);
    chips.push({ text: exact ? plural(pages, 'page') : `at least ${plural(pages, 'page')}` });
  }
  const box = /\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]/.exec(s);
  if (box) {
    const w = Math.round(Number.parseFloat(box[1] as string));
    const h = Math.round(Number.parseFloat(box[2] as string));
    const near = (a: number, b: number): boolean => Math.abs(a - b) <= 2;
    const name =
      (near(w, 595) && near(h, 842)) || (near(w, 842) && near(h, 595))
        ? 'A4'
        : (near(w, 612) && near(h, 792)) || (near(w, 792) && near(h, 612))
          ? 'Letter'
          : `${w} × ${h} pt`;
    facts.push(['Page size', name]);
  }
  if (header) facts.push(['Version', header[1] as string]);
  if (c.size !== undefined) {
    facts.push(['Weight', formatBytes(c.size)]);
    chips.push({ text: formatBytes(c.size) });
  }
  if (/\/Encrypt\b/.test(s)) chips.push({ text: 'Encrypted', tone: 'warn' });
  return { kind: 'pdf', label: 'PDF', chips, sections: [], facts, source: 'file' };
}

// ---------------------------------------------------------------------------
// Symbols: a guess for code that has no language server

interface SymRule {
  re?: RegExp;
  /** A reader for a line that a pattern cannot describe: the name, or null. */
  test?: (code: string) => { name: string; rest: string } | null;
  glyph: string;
  /** The label from the match, when it is not the first group. */
  label?: (m: RegExpExecArray) => string;
  /** Only inside a class-like block. */
  member?: boolean;
  /** Only at the top of the file. */
  top?: boolean;
  /** The body holds members. */
  container?: boolean;
}

interface SymLang {
  name: string;
  mode: 'brace' | 'indent' | 'flat';
  lineComment: string[];
  block?: [string, string];
  /** A single quote opens a string. */
  quote: boolean;
  backtick?: boolean;
  triple?: boolean;
  rules: SymRule[];
}

const NOT_METHOD = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'return',
  'else',
  'throw',
  'try',
  'function',
  'synchronized',
  'using',
  'lock',
  'foreach',
  'do',
  'case',
  'sizeof',
  'typeof',
]);

const JS_NAME = '([A-Za-z_$#][\\w$]*)';
const JS_MODS =
  '(?:(?:public|private|protected|static|readonly|abstract|override|async|get|set|declare)\\s+)*';

/** A C-like function definition on one line: "int main(int argc, char **argv)". */
function cFunction(code: string): { name: string; rest: string } | null {
  const t = code.trim();
  if (t.length === 0 || /[;,]\s*$/.test(t) || /^[#}]/.test(t)) return null;
  const paren = t.indexOf('(');
  if (paren <= 0) return null;
  const head = t.slice(0, paren).trim();
  if (!/^[\w\s:<>,*&~[\]]+$/.test(head)) return null;
  const words = head.split(/[\s*&]+/).filter((w) => w !== '');
  const last = words[words.length - 1];
  if (
    !last ||
    /^\d/.test(last) ||
    NOT_METHOD.has(words[0] as string) ||
    words.includes('typedef') ||
    words.includes('using')
  )
    return null;
  if (words.length < 2 && !last.includes('::')) return null;
  if (/\b(?:return|else|goto|delete)\b/.test(head)) return null;
  return { name: last, rest: t.slice(paren) };
}

const javaRule = (mods: string): SymRule => ({
  re: new RegExp(
    `^\\s*(?:(?:${mods})\\s+)*(?:<[^>]+>\\s+)?[\\w.<>[\\],? ]{1,80}?\\s+([A-Za-z_]\\w*)\\s*(?=\\()`,
  ),
  glyph: 'fn',
  member: true,
});

const SYM_LANGS: Record<string, SymLang> = {
  js: {
    name: 'TypeScript and JavaScript',
    mode: 'brace',
    lineComment: ['//'],
    block: ['/*', '*/'],
    quote: true,
    backtick: true,
    rules: [
      {
        re: /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
        glyph: 'class',
        container: true,
      },
      {
        re: /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/,
        glyph: 'fn',
      },
      {
        re: /^\s*(?:export\s+)?(?:declare\s+)?(?:interface|(?:const\s+)?enum|type)\s+([A-Za-z_$][\w$]*)/,
        glyph: 'type',
      },
      {
        re: /^\s*(?:export\s+)?(?:declare\s+)?(?:namespace|module)\s+([A-Za-z_$][\w$.]*)/,
        glyph: 'class',
        container: true,
      },
      {
        re: /^\s*(?:export\s+)?(?:default\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/,
        glyph: 'fn',
        top: true,
      },
      { re: /^\s*export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/, glyph: 'var', top: true },
      { re: /^\s*(?:const|let|var)\s+([A-Z][A-Z0-9_]+)\s*[=:]/, glyph: 'var', top: true },
      {
        re: new RegExp(
          `^\\s*${JS_MODS}${JS_NAME}\\s*(?::[^=]+)?=\\s*(?:async\\s+)?(?:\\([^)]*\\)|\\w+)\\s*(?::[^=]+)?=>`,
        ),
        glyph: 'fn',
        member: true,
      },
      {
        re: new RegExp(`^\\s*${JS_MODS}(?:\\*\\s*)?${JS_NAME}\\s*(?:<[^>(]*>)?\\s*(?=\\()`),
        glyph: 'fn',
        member: true,
      },
    ],
  },
  py: {
    name: 'Python',
    mode: 'indent',
    lineComment: ['#'],
    quote: true,
    triple: true,
    rules: [
      { re: /^\s*class\s+([A-Za-z_]\w*)/, glyph: 'class' },
      { re: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/, glyph: 'fn' },
      { re: /^([A-Z][A-Z0-9_]+)\s*(?::[^=]+)?=[^=]/, glyph: 'var', top: true },
    ],
  },
  go: {
    name: 'Go',
    mode: 'brace',
    lineComment: ['//'],
    block: ['/*', '*/'],
    quote: true,
    backtick: true,
    rules: [
      {
        re: /^func\s+\(\s*\w*\s*\*?\s*([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*\)\s*([A-Za-z_]\w*)/,
        glyph: 'fn',
        label: (m) => `${m[1]}.${m[2]}`,
      },
      { re: /^func\s+([A-Za-z_]\w*)/, glyph: 'fn' },
      { re: /^type\s+([A-Za-z_]\w*)(?:\[[^\]]*\])?\s+struct\b/, glyph: 'class' },
      { re: /^type\s+([A-Za-z_]\w*)/, glyph: 'type' },
      { re: /^(?:const|var)\s+([A-Za-z_]\w*)/, glyph: 'var', top: true },
    ],
  },
  rs: {
    name: 'Rust',
    mode: 'brace',
    lineComment: ['//'],
    block: ['/*', '*/'],
    quote: false,
    rules: [
      {
        re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]*"\s+)?fn\s+([A-Za-z_]\w*)/,
        glyph: 'fn',
      },
      { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|union)\s+([A-Za-z_]\w*)/, glyph: 'class' },
      {
        re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?trait\s+([A-Za-z_]\w*)/,
        glyph: 'type',
        container: true,
      },
      { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:enum|type)\s+([A-Za-z_]\w*)/, glyph: 'type' },
      {
        re: /^\s*(?:unsafe\s+)?impl\b\s*(?:<[^>]*>)?\s*([^{]*)/,
        glyph: 'class',
        container: true,
        label: (m) => `impl ${(m[1] ?? '').replace(/\bwhere\b.*$/, '').trim()}`,
      },
      {
        re: /^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)\s*\{/,
        glyph: 'class',
        container: true,
      },
      {
        re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const|static)\s+(?:mut\s+)?([A-Z_][A-Z0-9_]*)/,
        glyph: 'var',
        top: true,
      },
    ],
  },
  java: {
    name: 'Java',
    mode: 'brace',
    lineComment: ['//'],
    block: ['/*', '*/'],
    quote: true,
    rules: [
      {
        re: /^\s*(?:(?:public|private|protected|abstract|static|final|sealed|strictfp)\s+)*(?:class|record)\s+([A-Za-z_]\w*)/,
        glyph: 'class',
        container: true,
      },
      {
        re: /^\s*(?:(?:public|private|protected|abstract|static|sealed|strictfp)\s+)*@?(?:interface|enum)\s+([A-Za-z_]\w*)/,
        glyph: 'type',
        container: true,
      },
      {
        re: /^\s*(?:(?:public|private|protected)\s+)?([A-Z]\w*)\s*(?=\()/,
        glyph: 'fn',
        member: true,
      },
      javaRule(
        'public|private|protected|static|final|abstract|synchronized|native|default|strictfp',
      ),
    ],
  },
  kt: {
    name: 'Kotlin',
    mode: 'brace',
    lineComment: ['//'],
    block: ['/*', '*/'],
    quote: true,
    rules: [
      {
        re: /^\s*(?:(?:public|private|protected|internal|data|sealed|enum|open|abstract|inner|annotation|value|inline|fun)\s+)*(?:class|object)\s+([A-Za-z_]\w*)/,
        glyph: 'class',
        container: true,
      },
      {
        re: /^\s*(?:(?:public|private|protected|internal|sealed|fun)\s+)*interface\s+([A-Za-z_]\w*)/,
        glyph: 'type',
        container: true,
      },
      { re: /^\s*(?:(?:public|private|internal)\s+)?typealias\s+([A-Za-z_]\w*)/, glyph: 'type' },
      {
        re: /^\s*(?:(?:public|private|protected|internal|override|open|abstract|final|suspend|inline|tailrec|operator|infix|external)\s+)*fun\s+(?:<[^>]*>\s+)?(?:[\w.<>?]+\.)?([A-Za-z_]\w*)/,
        glyph: 'fn',
      },
      {
        re: /^\s*(?:(?:public|private|internal|const)\s+)*(?:val|var)\s+([A-Za-z_]\w*)/,
        glyph: 'var',
        top: true,
      },
    ],
  },
  swift: {
    name: 'Swift',
    mode: 'brace',
    lineComment: ['//'],
    block: ['/*', '*/'],
    quote: true,
    rules: [
      {
        re: /^\s*(?:(?:public|private|fileprivate|internal|open|final)\s+)*(?:class|struct|actor|extension)\s+([A-Za-z_][\w.]*)/,
        glyph: 'class',
        container: true,
      },
      {
        re: /^\s*(?:(?:public|private|fileprivate|internal|open)\s+)*(?:enum|protocol|typealias)\s+([A-Za-z_]\w*)/,
        glyph: 'type',
        container: true,
      },
      {
        re: /^\s*(?:@\w+\s+)*(?:(?:public|private|fileprivate|internal|open|final|static|class|override|mutating|nonisolated)\s+)*func\s+([A-Za-z_]\w*|\S+?)\s*[<(]/,
        glyph: 'fn',
      },
      {
        re: /^\s*(?:(?:public|private|fileprivate|internal|override)\s+)*init\s*[?!]?\s*(?=\()/,
        glyph: 'fn',
        member: true,
        label: () => 'init',
      },
      {
        re: /^\s*(?:(?:public|private|fileprivate|internal)\s+)*(?:let|var)\s+([A-Za-z_]\w*)/,
        glyph: 'var',
        top: true,
      },
    ],
  },
  rb: {
    name: 'Ruby',
    mode: 'indent',
    lineComment: ['#'],
    quote: true,
    rules: [
      { re: /^\s*(?:class|module)\s+([A-Z][\w:]*)/, glyph: 'class' },
      { re: /^\s*def\s+((?:self\.)?[\w]+[?!=]?)/, glyph: 'fn' },
      { re: /^([A-Z][A-Z0-9_]+)\s*=[^=]/, glyph: 'var', top: true },
    ],
  },
  php: {
    name: 'PHP',
    mode: 'brace',
    lineComment: ['//'],
    block: ['/*', '*/'],
    quote: true,
    rules: [
      {
        re: /^\s*(?:(?:abstract|final|readonly)\s+)*(?:class|interface|trait|enum)\s+([A-Za-z_]\w*)/,
        glyph: 'class',
        container: true,
      },
      {
        re: /^\s*(?:(?:public|private|protected|static|final|abstract)\s+)*function\s+&?\s*([A-Za-z_]\w*)/,
        glyph: 'fn',
      },
      { re: /^\s*(?:const)\s+([A-Z_][A-Z0-9_]*)/, glyph: 'var', top: true },
    ],
  },
  c: {
    name: 'C',
    mode: 'brace',
    lineComment: ['//'],
    block: ['/*', '*/'],
    quote: true,
    rules: [
      { re: /^\s*(?:typedef\s+)?(?:struct|union)\s+([A-Za-z_]\w*)\s*(?:\{.*)?$/, glyph: 'class' },
      { re: /^\s*(?:typedef\s+)?enum\s+([A-Za-z_]\w*)/, glyph: 'type' },
      { re: /^\s*#\s*define\s+([A-Za-z_]\w*)/, glyph: 'var', top: true },
      { test: cFunction, glyph: 'fn', top: true },
    ],
  },
  cpp: {
    name: 'C++',
    mode: 'brace',
    lineComment: ['//'],
    block: ['/*', '*/'],
    quote: true,
    rules: [
      { re: /^\s*namespace\s+([\w:]+)\s*\{?/, glyph: 'class', container: true },
      {
        re: /^\s*(?:template\s*<[^>]*>\s*)?(?:typedef\s+)?(?:struct|class|union)\s+(?:\w+\s+)?([A-Za-z_]\w*)\s*(?:final\s*)?(?::[^;{]*)?(?:\{.*)?$/,
        glyph: 'class',
        container: true,
      },
      { re: /^\s*(?:typedef\s+)?enum\s+(?:class\s+|struct\s+)?([A-Za-z_]\w*)/, glyph: 'type' },
      { re: /^\s*using\s+([A-Za-z_]\w*)\s*=/, glyph: 'type' },
      { re: /^\s*#\s*define\s+([A-Za-z_]\w*)/, glyph: 'var', top: true },
      { test: cFunction, glyph: 'fn' },
    ],
  },
  cs: {
    name: 'C#',
    mode: 'brace',
    lineComment: ['//'],
    block: ['/*', '*/'],
    quote: true,
    rules: [
      {
        re: /^\s*(?:(?:public|private|protected|internal|abstract|static|sealed|partial|readonly|unsafe|new)\s+)*(?:class|struct|record|namespace)\s+([A-Za-z_][\w.]*)(?![^{]*;)/,
        glyph: 'class',
        container: true,
      },
      {
        re: /^\s*(?:(?:public|private|protected|internal|partial|unsafe|new)\s+)*(?:interface|enum)\s+([A-Za-z_]\w*)/,
        glyph: 'type',
        container: true,
      },
      {
        re: /^\s*(?:(?:public|private|protected|internal)\s+)?([A-Z]\w*)\s*(?=\()/,
        glyph: 'fn',
        member: true,
      },
      javaRule(
        'public|private|protected|internal|static|virtual|override|abstract|sealed|async|extern|unsafe|partial|new|readonly',
      ),
    ],
  },
  sh: {
    name: 'Shell',
    mode: 'flat',
    lineComment: ['#'],
    quote: true,
    rules: [
      { re: /^function\s+([A-Za-z_][\w:-]*)/, glyph: 'fn' },
      { re: /^([A-Za-z_][\w:-]*)\s*\(\s*\)\s*\{?/, glyph: 'fn' },
      { re: /^(?:export\s+)?(?:readonly\s+)?([A-Z][A-Z0-9_]+)=/, glyph: 'var' },
    ],
  },
  scala: {
    name: 'Scala',
    mode: 'brace',
    lineComment: ['//'],
    block: ['/*', '*/'],
    quote: true,
    rules: [
      {
        re: /^\s*(?:(?:private|protected|sealed|abstract|final|case|implicit)\s+)*(?:class|object)\s+([A-Za-z_]\w*)/,
        glyph: 'class',
        container: true,
      },
      {
        re: /^\s*(?:(?:private|protected|sealed)\s+)*(?:trait|type)\s+([A-Za-z_]\w*)/,
        glyph: 'type',
        container: true,
      },
      {
        re: /^\s*(?:(?:private|protected|override|final|implicit|inline)\s+)*def\s+([A-Za-z_]\w*)/,
        glyph: 'fn',
      },
      {
        re: /^\s*(?:(?:private|protected|final|lazy)\s+)*(?:val|var)\s+([A-Za-z_]\w*)/,
        glyph: 'var',
        top: true,
      },
    ],
  },
  dart: {
    name: 'Dart',
    mode: 'brace',
    lineComment: ['//'],
    block: ['/*', '*/'],
    quote: true,
    rules: [
      {
        re: /^\s*(?:(?:abstract|base|final|sealed|interface)\s+)*(?:class|mixin|extension)\s+([A-Za-z_]\w*)/,
        glyph: 'class',
        container: true,
      },
      { re: /^\s*enum\s+([A-Za-z_]\w*)/, glyph: 'type' },
      { test: cFunction, glyph: 'fn' },
    ],
  },
  lua: {
    name: 'Lua',
    mode: 'flat',
    lineComment: ['--'],
    quote: true,
    rules: [
      { re: /^(?:local\s+)?function\s+([A-Za-z_][\w.:]*)/, glyph: 'fn' },
      { re: /^(?:local\s+)?([A-Za-z_][\w.]*)\s*=\s*function\b/, glyph: 'fn' },
    ],
  },
  ex: {
    name: 'Elixir',
    mode: 'indent',
    lineComment: ['#'],
    quote: true,
    rules: [
      { re: /^\s*defmodule\s+([A-Z][\w.]*)/, glyph: 'class' },
      { re: /^\s*(?:def|defp|defmacro|defmacrop)\s+([a-z_]\w*[?!]?)/, glyph: 'fn' },
    ],
  },
  hs: {
    name: 'Haskell',
    mode: 'flat',
    lineComment: ['--'],
    block: ['{-', '-}'],
    quote: false,
    rules: [
      { re: /^(?:data|newtype|type|class)\s+(?:\([^)]*\)\s*=>\s*)?([A-Z]\w*)/, glyph: 'type' },
      { re: /^([a-z_][\w']*)\s*::/, glyph: 'fn' },
    ],
  },
  zig: {
    name: 'Zig',
    mode: 'brace',
    lineComment: ['//'],
    quote: false,
    rules: [
      { re: /^\s*(?:pub\s+)?(?:inline\s+)?(?:export\s+)?fn\s+([A-Za-z_]\w*)/, glyph: 'fn' },
      {
        re: /^\s*(?:pub\s+)?const\s+([A-Za-z_]\w*)\s*=\s*(?:packed\s+|extern\s+)?struct\b/,
        glyph: 'class',
      },
      { re: /^\s*(?:pub\s+)?const\s+([A-Za-z_]\w*)\s*=\s*(?:enum|union|error)\b/, glyph: 'type' },
    ],
  },
  r: {
    name: 'R',
    mode: 'flat',
    lineComment: ['#'],
    quote: true,
    rules: [{ re: /^([A-Za-z.][\w.]*)\s*(?:<-|=)\s*function\b/, glyph: 'fn' }],
  },
  jl: {
    name: 'Julia',
    mode: 'flat',
    lineComment: ['#'],
    quote: false,
    rules: [
      { re: /^(?:mutable\s+)?struct\s+([A-Za-z_]\w*)/, glyph: 'class' },
      { re: /^(?:abstract\s+type|module)\s+([A-Za-z_]\w*)/, glyph: 'type' },
      { re: /^function\s+([A-Za-z_][\w.!]*)/, glyph: 'fn' },
    ],
  },
  pl: {
    name: 'Perl',
    mode: 'flat',
    lineComment: ['#'],
    quote: true,
    rules: [
      { re: /^package\s+([A-Za-z_][\w:]*)/, glyph: 'class' },
      { re: /^sub\s+([A-Za-z_]\w*)/, glyph: 'fn' },
    ],
  },
};

interface SymState {
  inBlock: boolean;
  doc: string | null;
}

/** One line of code with its comments cut and its strings emptied, for the patterns to read. */
function codeOf(raw: string, lang: SymLang, st: SymState): string {
  let s = raw;
  if (lang.triple) {
    if (st.doc) {
      const e = s.indexOf(st.doc);
      if (e < 0) return '';
      s = s.slice(e + 3);
      st.doc = null;
    }
    for (let guard = 0; guard < 8; guard++) {
      const m = /"""|'''/.exec(s);
      if (!m) break;
      const e = s.indexOf(m[0], m.index + 3);
      if (e < 0) {
        st.doc = m[0];
        s = s.slice(0, m.index);
        break;
      }
      s = `${s.slice(0, m.index)}""${s.slice(e + 3)}`;
    }
  }
  s = s.replace(/"(?:[^"\\]|\\.)*"/g, '""');
  if (lang.quote) s = s.replace(/'(?:[^'\\]|\\.)*'/g, "''");
  if (lang.backtick) s = s.replace(/`(?:[^`\\]|\\.)*`/g, '``');
  let out = '';
  let i = 0;
  const blockStart = lang.block?.[0];
  const blockEnd = lang.block?.[1];
  while (i < s.length) {
    if (st.inBlock && blockEnd) {
      const e = s.indexOf(blockEnd, i);
      if (e < 0) return out;
      i = e + blockEnd.length;
      st.inBlock = false;
      continue;
    }
    let lineAt = -1;
    for (const p of lang.lineComment) {
      const k = s.indexOf(p, i);
      if (k >= 0 && (lineAt < 0 || k < lineAt)) lineAt = k;
    }
    const blockAt = blockStart ? s.indexOf(blockStart, i) : -1;
    if (lineAt >= 0 && (blockAt < 0 || lineAt < blockAt)) return out + s.slice(i, lineAt);
    if (blockAt < 0) return out + s.slice(i);
    out += s.slice(i, blockAt);
    i = blockAt + (blockStart as string).length;
    st.inBlock = true;
  }
  return out;
}

function braceDelta(code: string): number {
  let d = 0;
  for (let i = 0; i < code.length; i++) {
    if (code[i] === '{') d++;
    else if (code[i] === '}') d--;
  }
  return d;
}

interface SymBlock {
  indent: number;
  depth: number;
  line: number;
  entered: boolean;
  /** The header of a block without a brace goes on in the next line. */
  cont: boolean;
  id: string | null;
  rowDepth: number;
  glyph: string;
}

function symbolRows(path: string, text: string): OutlineRow[] {
  const lang = SYM_LANGS[SYMBOL_LANGS[extOf(path)] ?? ''];
  if (!lang) return [];
  const lines = text.slice(0, MAX_TEXT).split('\n');
  const rows: OutlineRow[] = [];
  const uniq = uniqer();
  const stack: SymBlock[] = [];
  const st: SymState = { inBlock: false, doc: null };
  let depth = 0;
  let codeLines = 0;
  for (let li = 0; li < lines.length && rows.length < MAX_SYMBOLS; li++) {
    const raw = (lines[li] as string).replace(/\r$/, '').slice(0, MAX_LINE);
    const code = codeOf(raw, lang, st);
    const trimmed = code.trim();
    if (trimmed === '') continue;
    codeLines++;
    const indent = indentOf(code);
    const no = li + 1;
    let top = stack[stack.length - 1];
    let member = false;
    let atTop = false;
    if (lang.mode === 'brace') {
      for (let k = stack.length - 1; k >= 0; k--) {
        const b = stack[k] as SymBlock;
        if (!b.entered && depth > b.depth) b.entered = true;
      }
      while (stack.length) {
        const b = stack[stack.length - 1] as SymBlock;
        if (b.entered) {
          if (depth <= b.depth) stack.pop();
          else break;
        } else if (
          b.cont ||
          trimmed.startsWith('{') ||
          /^(?:extends|implements|where|permits|:|,)/.test(trimmed)
        ) {
          // The header goes on in this line, or the body starts here.
          b.cont = /[,(:]$/.test(trimmed);
          break;
        } else stack.pop();
      }
      top = stack[stack.length - 1];
      member = top !== undefined && depth === top.depth + 1;
      atTop = top === undefined && depth === 0;
    } else if (lang.mode === 'indent') {
      if (!/^[)\]}]/.test(trimmed)) {
        while (stack.length && indent <= (stack[stack.length - 1] as SymBlock).indent) stack.pop();
      }
      top = stack[stack.length - 1];
      member = top !== undefined && top.glyph === 'class' && top.id !== null;
      atTop = top === undefined && indent === 0;
    } else {
      atTop = indent === 0;
    }
    const allowed =
      lang.mode === 'flat' ? atTop : lang.mode === 'indent' ? member || atTop : member || atTop;
    let rowId: string | null = null;
    let glyph = '';
    let container = false;
    if (allowed) {
      for (const rule of lang.rules) {
        if (rule.member && !member) continue;
        if (rule.top && !atTop) continue;
        let name: string | null = null;
        let rest = '';
        if (rule.re) {
          const m = rule.re.exec(code);
          if (!m) continue;
          name = rule.label ? rule.label(m) : (m[1] ?? null);
          rest = code.slice(m.index + m[0].length);
        } else if (rule.test) {
          const r = rule.test(code);
          if (!r) continue;
          name = r.name;
          rest = r.rest;
        }
        if (!name || NOT_METHOD.has(name)) continue;
        const parentBlock = member ? top : undefined;
        const sig = rest
          .replace(/\{.*$/, '')
          .replace(/\s*=>.*$/, '')
          .replace(/\s*:\s*$/, '')
          .trim();
        const row: OutlineRow = {
          id: uniq(`${no}:${name}`),
          parent: parentBlock?.id ?? null,
          depth: parentBlock ? parentBlock.rowDepth + 1 : 0,
          glyph: rule.glyph,
          label: clip(name, 80),
          line: no,
        };
        if ((rule.glyph === 'fn' || rule.glyph === 'class') && sig) row.detail = clip(sig);
        rows.push(row);
        rowId = row.id;
        glyph = rule.glyph;
        container = rule.container === true || (lang.mode === 'indent' && rule.glyph === 'class');
        break;
      }
    }
    if (lang.mode === 'indent') {
      if (rowId && (glyph === 'fn' || glyph === 'class')) {
        stack.push({
          indent,
          depth,
          line: codeLines,
          entered: true,
          cont: false,
          id: rowId,
          rowDepth: rows[rows.length - 1]?.depth ?? 0,
          glyph,
        });
      }
    } else if (lang.mode === 'brace') {
      const delta = braceDelta(code);
      if (rowId && container && (code.includes('{') ? delta > 0 : !code.includes(';'))) {
        stack.push({
          indent,
          depth,
          line: codeLines,
          entered: false,
          cont: /[,(:]$/.test(trimmed),
          id: rowId,
          rowDepth: rows[rows.length - 1]?.depth ?? 0,
          glyph,
        });
      }
      depth = Math.max(0, depth + delta);
    }
  }
  return rows;
}

/** A regex symbol fallback for code with no language server: functions, classes, types, constants for ts/js/py/go/rs/java/kt/swift/rb/php/c/cpp/cs/sh and so on. */
export function symbolOutline(path: string, text: string): OutlineRow[] {
  try {
    return symbolRows(path, text);
  } catch {
    return [];
  }
}

function symbolsOutline(c: Ctx): FileOutline {
  const lang = SYM_LANGS[SYMBOL_LANGS[extOf(c.path)] ?? ''];
  const rows = symbolOutline(c.path, c.text);
  const count = (g: string): number => rows.filter((r) => r.glyph === g).length;
  const chips: OutlineChip[] = [];
  const fns = count('fn');
  const classes = count('class');
  const types = count('type');
  if (fns) chips.push({ text: plural(fns, 'function') });
  if (classes) chips.push({ text: plural(classes, 'class', 'classes') });
  if (types) chips.push({ text: plural(types, 'type') });
  if (rows.length >= MAX_SYMBOLS) chips.push({ text: `First ${MAX_SYMBOLS} shown`, tone: 'warn' });
  if (chips.length === 0)
    chips.push({ text: rows.length ? plural(rows.length, 'symbol') : 'No symbols found' });
  return {
    kind: 'symbols',
    label: `${lang?.name ?? 'Code'} · symbols`,
    chips,
    sections: rows.length ? [{ id: 'symbols', title: 'Symbols', rows }] : [],
    facts: [],
    source: 'pattern',
  };
}

// ---------------------------------------------------------------------------
// The entry point

const LABELS: Record<OutlineKind, string> = {
  json: 'JSON',
  yaml: 'YAML',
  toml: 'TOML',
  markdown: 'Markdown',
  sql: 'SQL',
  css: 'CSS',
  dockerfile: 'Dockerfile',
  http: 'HTTP requests',
  csv: 'CSV',
  notebook: 'Notebook',
  image: 'Image',
  pdf: 'PDF',
  symbols: 'Code',
};

const READERS: Record<OutlineKind, (c: Ctx) => FileOutline> = {
  json: jsonOutline,
  yaml: yamlOutline,
  toml: tomlOutline,
  markdown: markdownOutline,
  sql: sqlOutline,
  css: cssOutline,
  dockerfile: dockerfileOutline,
  http: httpOutline,
  csv: csvOutline,
  notebook: notebookOutline,
  image: imageOutline,
  pdf: pdfOutline,
  symbols: symbolsOutline,
};

/** The outline of a file, or null when its kind is not outlined. It never throws: a broken reader gives a degraded outline. */
export function outlineOf(input: OutlineInput): FileOutline | null {
  const kind = outlineKindOf(input.path);
  if (!kind) return null;
  const raw = input.text ?? '';
  const cut = raw.length > MAX_TEXT;
  const ctx: Ctx = {
    path: input.path,
    text: cut ? raw.slice(0, MAX_TEXT) : raw,
    truncated: input.truncated === true || cut,
    bytes: input.bytes ?? null,
    ...(input.known ? { known: input.known } : {}),
    ...(input.size !== undefined ? { size: input.size } : {}),
  };
  if (kind !== 'image' && kind !== 'pdf' && input.text == null) {
    return {
      kind,
      label: LABELS[kind],
      chips: [{ text: 'The file could not be read', tone: 'warn' }],
      sections: [],
      facts: [],
      source: 'file',
    };
  }
  let out: FileOutline;
  try {
    out = READERS[kind](ctx);
  } catch {
    return {
      kind,
      label: LABELS[kind],
      chips: [{ text: 'The outline could not be made', tone: 'warn' }],
      sections: [],
      facts: [],
      source: 'pattern',
    };
  }
  if (ctx.truncated && kind !== 'image' && kind !== 'pdf') {
    out.chips.push({ text: 'Only the start was read', tone: 'warn' });
  }
  for (const section of out.sections) {
    for (const row of section.rows) {
      if (row.detail !== undefined && row.detail.length > MAX_DETAIL) row.detail = clip(row.detail);
      if (row.label.length > MAX_LABEL) row.label = clip(row.label, MAX_LABEL);
    }
  }
  return out;
}
