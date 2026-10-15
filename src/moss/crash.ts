/**
 * Crash links: the places in the code that an output names. A stack trace, a
 * compiler error or a failed test gives a file and a line. Moss underlines
 * that part of the text and opens the file of the repo at that line.
 *
 * - `findLocations` reads the text. ANSI color codes can stay in it: the
 *   offsets are offsets in the text that you give.
 * - `makeResolver` finds the file of the repo for a location. It builds its
 *   index one time, so a repo of many files stays fast.
 *
 * The functions are pure, so the tests can check them with no browser.
 */

export interface CodeLocation {
  /** The offset of the first character to underline. */
  start: number;
  /** The offset after the last character to underline. */
  end: number;
  /** The path as the text gives it. A "file://" URL becomes a path. */
  file: string;
  /** The line, from 1. */
  line: number;
  /** The column, from 1. It is 1 when the text gives no column. */
  column: number;
  /** The class of a Java or Kotlin frame as a path ("com/shop/Ledger"). */
  classHint?: string;
}

const MAX_TEXT = 1_000_000;
const MAX_LOCATIONS = 500;
/** Each pattern stops after this many matches, so a very long text stays fast. */
const MAX_MATCHES = 2_000;

/** The extensions of code files. */
const EXT =
  'tsx?|mts|cts|jsx?|mjs|cjs|py|java|kt|go|rs|rb|php|cs|swift|c|cc|cpp|h|hpp|scala|sql|vue|svelte';

/** The characters of a path without spaces. */
const PATH_CHAR = String.raw`[\w.@~+$\\/-]`;
/** A path does not start in the middle of a word, a path or a URL. */
const PATH_START = String.raw`(?<![\w.@~+$\\/:-])`;
/**
 * A path of a code file: an optional drive letter, then path characters.
 *
 * Each pattern below stays linear on long or strange text (an output of a
 * program, a notebook from a repo): the parts have a size limit, and a path
 * ends at a colon, so one start never scans the rest of the text.
 */
const PATH = String.raw`(?:[A-Za-z]:[\\/])?${PATH_CHAR}{0,1024}\.(?:${EXT})`;

/** path:line or path:line:column (Node, TypeScript, Go, Rust, Python tests and most tools). */
const GENERIC = new RegExp(String.raw`${PATH_START}(${PATH}):(\d+)(?::(\d+))?`, 'g');
/** path(line,column) (TypeScript, C#) and path: (line, column) (Kotlin). */
const PAREN = new RegExp(String.raw`${PATH_START}(${PATH}):?\s?\((\d+),\s?(\d+)\)`, 'g');
/** A Node frame with an absolute path in parentheses: the path can have spaces. */
const NODE_FRAME = new RegExp(
  String.raw`\(((?:[A-Za-z]:)?[\\/~][^()\n:]{0,1024}\.(?:${EXT})):(\d+):(\d+)\)`,
  'dg',
);
/** A file URL: file:///abs/x.mjs:3:1. */
const FILE_URL = new RegExp(
  String.raw`file:\/\/((?:\/?[A-Za-z]:)?[^\s"'()<>:]{0,1024}\.(?:${EXT})):(\d+)(?::(\d+))?`,
  'gi',
);
/** A Python frame: File "/abs/x.py", line 30. */
const PYTHON = /File "([^"\n]{1,1024})", line (\d+)/g;
/** A Java, Kotlin or Scala frame: at com.shop.Ledger.transfer(Ledger.java:30). */
const JVM =
  /\bat\s+(?:[\w.$@-]{1,256}\/+){0,16}([\w$.]{1,512})\.[^.()\s][^.()\n]{0,256}\(([\w$-]{1,256}\.(?:java|kt|scala)):(\d+)\)/dg;
/** A web URL: a port is not a line, so no location starts inside a URL. */
const WEB_URL = /(?<![a-z\d+.-])[a-z][a-z\d+.-]*:\/\/[^\s"'<>()[\]{}]+/gi;

/** The ANSI codes: CSI sequences (colors), OSC sequences (titles, links) and short escapes. */
const ANSI =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI codes start with the escape character
  /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b[@-Z\\-_]/g;

/** The text without ANSI codes, and a function from an offset in it to an offset in the text. */
function plainOf(text: string): { plain: string; raw: (i: number) => number } {
  if (!text.includes('\u001b')) return { plain: text, raw: (i) => i };
  const plainAt: number[] = [];
  const rawAt: number[] = [];
  let plain = '';
  let at = 0;
  const keep = (to: number) => {
    if (to <= at) return;
    plainAt.push(plain.length);
    rawAt.push(at);
    plain += text.slice(at, to);
  };
  for (const m of text.matchAll(ANSI)) {
    keep(m.index);
    at = m.index + m[0].length;
  }
  keep(text.length);
  const raw = (i: number) => {
    let lo = 0;
    let hi = plainAt.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((plainAt[mid] as number) <= i) lo = mid;
      else hi = mid - 1;
    }
    return (rawAt[lo] ?? 0) + i - (plainAt[lo] ?? 0);
  };
  return { plain, raw };
}

interface Hit {
  start: number;
  end: number;
  /** Lower ranks win when two hits start at the same place. A URL has rank 0. */
  rank: number;
  loc: Omit<CodeLocation, 'start' | 'end'> | null;
}

const toLine = (s: string | undefined) => Math.max(1, Number(s) || 1);

function decodePath(s: string): string {
  let path = s;
  try {
    path = decodeURIComponent(s);
  } catch {
    // A bad escape stays as it is.
  }
  // file:///C:/x/a.ts gives /C:/x/a.ts.
  return /^\/[A-Za-z]:\//.test(path) ? path.slice(1) : path;
}

/** The places in the code that a text names, in the order of the text. */
export function findLocations(text: string): CodeLocation[] {
  const { plain, raw } = plainOf(text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text);
  const hits: Hit[] = [];
  const scan = (re: RegExp, hit: (m: RegExpExecArray) => Hit | null) => {
    let n = 0;
    for (const m of plain.matchAll(re)) {
      const h = hit(m);
      if (h) hits.push(h);
      if (++n >= MAX_MATCHES) break;
    }
  };
  const whole = (m: RegExpExecArray, rank: number, loc: Hit['loc']): Hit => ({
    start: m.index,
    end: m.index + m[0].length,
    rank,
    loc,
  });

  scan(WEB_URL, (m) => (/^file:/i.test(m[0]) ? null : whole(m, 0, null)));
  scan(FILE_URL, (m) =>
    whole(m, 1, { file: decodePath(m[1] ?? ''), line: toLine(m[2]), column: toLine(m[3]) }),
  );
  scan(JVM, (m) => {
    const name = m.indices?.[2];
    if (!name) return null;
    return {
      start: name[0],
      end: m.index + m[0].length - 1,
      rank: 1,
      loc: {
        file: m[2] ?? '',
        line: toLine(m[3]),
        column: 1,
        classHint: (m[1] ?? '').replace(/\./g, '/'),
      },
    };
  });
  scan(PYTHON, (m) => {
    const file = m[1] ?? '';
    // <stdin>, <string> and <frozen ...> are not files.
    if (file.startsWith('<')) return null;
    return {
      start: m.index + 'File '.length,
      end: m.index + m[0].length,
      rank: 1,
      loc: { file, line: toLine(m[2]), column: 1 },
    };
  });
  scan(NODE_FRAME, (m) => {
    const path = m.indices?.[1];
    if (!path) return null;
    return {
      start: path[0],
      end: m.index + m[0].length - 1,
      rank: 1,
      loc: { file: m[1] ?? '', line: toLine(m[2]), column: toLine(m[3]) },
    };
  });
  scan(PAREN, (m) => whole(m, 1, { file: m[1] ?? '', line: toLine(m[2]), column: toLine(m[3]) }));
  scan(GENERIC, (m) => whole(m, 2, { file: m[1] ?? '', line: toLine(m[2]), column: toLine(m[3]) }));

  // The first hit at a place wins. A hit that overlaps a hit before it, or a URL, goes away.
  hits.sort((a, b) => a.start - b.start || a.rank - b.rank || b.end - a.end);
  const out: CodeLocation[] = [];
  let end = -1;
  for (const h of hits) {
    if (h.start < end) {
      if (!h.loc) end = Math.max(end, h.end);
      continue;
    }
    end = h.end;
    if (!h.loc) continue;
    out.push({ start: raw(h.start), end: raw(h.end - 1) + 1, ...h.loc });
    if (out.length >= MAX_LOCATIONS) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// The files of the repo.

/** Folders of installed packages: a path in one of them matches only a repo file in that folder. */
const PACKAGE_DIRS = new Set(['node_modules', 'site-packages', 'dist-packages']);

interface SplitPath {
  /** True for a path that does not start at the root of the repo (absolute, ~ or ..). */
  loose: boolean;
  parts: string[];
}

function splitPath(path: string): SplitPath {
  let p = path.trim().replace(/\\/g, '/');
  let loose = false;
  if (/^[A-Za-z]:\//.test(p)) {
    loose = true;
    p = p.slice(3);
  } else if (p.startsWith('~/')) {
    loose = true;
    p = p.slice(2);
  } else if (p.startsWith('/')) {
    loose = true;
  }
  const parts: string[] = [];
  for (const s of p.split('/')) {
    if (s === '' || s === '.') continue;
    if (s === '..') {
      if (parts.length > 0) parts.pop();
      else loose = true;
      continue;
    }
    parts.push(s);
  }
  return { loose, parts };
}

interface RepoFile {
  path: string;
  parts: string[];
}

/** The number of path segments at the end that two paths share. */
function sharedEnd(a: readonly string[], b: readonly string[]): number {
  let k = 0;
  while (k < a.length && k < b.length && a[a.length - 1 - k] === b[b.length - 1 - k]) k++;
  return k;
}

/**
 * A function from a location to the path of a file of the repo, or null.
 * The repo files are paths from the root of the repo ("src/a.ts").
 */
export function makeResolver(repoFiles: readonly string[]): (loc: CodeLocation) => string | null {
  const exact = new Map<string, string>();
  const byName = new Map<string, RepoFile[]>();
  for (const path of repoFiles) {
    const { parts } = splitPath(path);
    const name = parts[parts.length - 1];
    const key = parts.join('/');
    if (!name || exact.has(key)) continue;
    exact.set(key, path);
    const list = byName.get(name);
    const file = { path, parts };
    if (list) list.push(file);
    else byName.set(name, [file]);
  }

  /** The one repo file that is the path or ends with "/path", or null. */
  const unique = (path: string): string | null => {
    const { parts } = splitPath(path);
    const found = (byName.get(parts[parts.length - 1] ?? '') ?? []).filter(
      (f) => sharedEnd(f.parts, parts) === parts.length,
    );
    return found.length === 1 ? (found[0] as RepoFile).path : null;
  };

  const byClass = (loc: CodeLocation, hint: string): string | null => {
    const ext = /\.(\w+)$/.exec(loc.file)?.[1] ?? 'java';
    // Outer$Inner and Outer$lambda$1 are in the file of Outer.
    const outer = hint.replace(/\$.*$/, '');
    const pkg = outer.includes('/') ? outer.slice(0, outer.lastIndexOf('/')) : '';
    return (
      unique(`${outer}.${ext}`) ??
      // A Kotlin file Ledger.kt has the class LedgerKt; a Java file can hold other classes.
      unique(pkg ? `${pkg}/${loc.file}` : loc.file) ??
      unique(loc.file)
    );
  };

  return (loc) => {
    if (loc.classHint) return byClass(loc, loc.classHint);
    const { loose, parts } = splitPath(loc.file);
    const name = parts[parts.length - 1];
    if (!name) return null;
    if (!loose) {
      const hit = exact.get(parts.join('/'));
      if (hit) return hit;
    }
    // A path in a folder of packages must match that folder too.
    let need = 1;
    for (let i = parts.length - 1; i >= 0; i--) {
      if (PACKAGE_DIRS.has(parts[i] as string)) {
        need = parts.length - i;
        break;
      }
    }
    let best = 0;
    let found: string | null = null;
    let tie = false;
    for (const f of byName.get(name) ?? []) {
      const k = sharedEnd(f.parts, parts);
      // The repo file is the end of the path, or the path is the end of the repo file.
      const whole = k === f.parts.length || (!loose && k === parts.length);
      if (!whole || k < need) continue;
      if (k > best) {
        best = k;
        found = f.path;
        tie = false;
      } else if (k === best) {
        tie = true;
      }
    }
    return tie ? null : found;
  };
}

/** The path of the repo file for a location, or null. Use makeResolver for many locations. */
export function resolveLocation(loc: CodeLocation, repoFiles: readonly string[]): string | null {
  return makeResolver(repoFiles)(loc);
}
