/**
 * The pure model of the workbench of Threadwork (thread/Code.tsx): the path
 * in the top bar, the function around a line of a file, the picks and the
 * chips of Reach, the bars of Blueprint, the function that Reach shows, and
 * the keys and the captions of the panels. The functions are pure, so the
 * tests can check them with no browser.
 */
import { familyOf, isTestFile, type Reach, type TestRef, testLaneOf } from '../gustomodel.ts';
import type { PanelTab, SoulSide } from '../store.ts';

// ---------------------------------------------------------------------------
// The path in the top bar

/**
 * The parts of the path in the top bar: the repo, the folders and the file.
 * A deep path keeps its first folder (the module) and its file, with "…"
 * between them. Each part is shown once.
 */
export function crumbOf(repo: string, path: string | null): string[] {
  if (!path) return [repo];
  const parts = path.split('/').filter(Boolean);
  const file = parts.pop() ?? path;
  let out = parts.length <= 2 ? [repo, ...parts, file] : [parts[0] ?? '', '…', file];
  if (new Set(out).size !== out.length) out = [repo, '…', file];
  if (new Set(out).size !== out.length) out = [file];
  return out;
}

// ---------------------------------------------------------------------------
// The function around a line

/** The function (or method) around a line, and the type that holds it. */
export interface Enclosing {
  owner: string | null;
  name: string | null;
}

const KEYWORDS = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'return',
  'new',
  'else',
  'do',
  'try',
  'throw',
  'typeof',
  'await',
  'function',
  'super',
  'this',
  'synchronized',
  'when',
  'with',
  'yield',
  'delete',
  'void',
  'sizeof',
]);

const JS_FN = /\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*[<(]/;
const JS_VAR_FN =
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]*)?=\s*(?:async\s*)?(?:function\b|\(|[A-Za-z_$][\w$]*\s*=>)/;
const JS_METHOD =
  /^\s*(?:(?:public|private|protected|static|async|readonly|override|abstract|get|set)\s+)*\*?([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::\s*[^{=]+)?\{\s*$/;
const TYPE_DECL =
  /\b(?:class|interface|enum|record|object|struct|trait|protocol)\s+([A-Za-z_$][\w$]*)/;
const JAVA_METHOD =
  /^\s*(?:@[\w.]+(?:\([^)]*\))?\s+)*(?:(?:public|private|protected|static|final|abstract|synchronized|native|default|override|suspend|open|internal)\s+)*(?:fun\s+)?(?:<[^>]+>\s+)?(?:[\w$.<>?,[\]]+\s+)?([A-Za-z_$][\w$]*)\s*\(/;
const GO_FN = /^func\s+(?:\(\s*\w*\s*\*?\s*(\w+)[^)]*\)\s*)?([A-Za-z_]\w*)\s*[([]/;
const GO_TYPE = /^type\s+([A-Za-z_]\w*)\s+(?:struct|interface)\b/;
const PY_DEF = /^(\s*)(?:async\s+def|def)\s+([A-Za-z_]\w*)/;
const PY_CLASS = /^(\s*)class\s+([A-Za-z_]\w*)/;

/** The text of a line with no strings and no comments; `inside` tells if a block comment is open. */
function codeOf(line: string, inside: { comment: boolean }): string {
  let out = '';
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] as string;
    const next = line[i + 1];
    if (inside.comment) {
      if (ch === '*' && next === '/') {
        inside.comment = false;
        i++;
      }
      continue;
    }
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) {
        quote = null;
        out += '""';
      }
      continue;
    }
    if (ch === '/' && next === '/') break;
    if (ch === '/' && next === '*') {
      inside.comment = true;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    out += ch;
  }
  return out;
}

/** A declaration on a line of a language with braces, or null. */
function declOf(code: string, family: string): { name: string; kind: 'type' | 'fn' } | null {
  const type = TYPE_DECL.exec(code);
  if (type?.[1]) return { name: type[1], kind: 'type' };
  if (family === 'go') {
    const t = GO_TYPE.exec(code);
    if (t?.[1]) return { name: t[1], kind: 'type' };
    const f = GO_FN.exec(code);
    if (f?.[2]) return { name: f[2], kind: 'fn' };
    return null;
  }
  if (family === 'js') {
    const m = JS_FN.exec(code) ?? JS_VAR_FN.exec(code) ?? JS_METHOD.exec(code);
    if (m?.[1] && !KEYWORDS.has(m[1])) return { name: m[1], kind: 'fn' };
    return null;
  }
  const m = JAVA_METHOD.exec(code);
  if (!m?.[1] || KEYWORDS.has(m[1])) return null;
  // A call ("ledger.record(x);") ends with ";"; a declaration opens its body or goes on.
  if (/;\s*$/.test(code)) return null;
  return { name: m[1], kind: 'fn' };
}

/** The function around a line of Python: the nearest "def" above with a smaller indent, and its class. */
function pythonEnclosing(lines: readonly string[], line0: number): Enclosing {
  const indentOf = (t: string) => t.length - t.trimStart().length;
  let limit = indentOf(lines[line0] ?? '');
  let name: string | null = null;
  let owner: string | null = null;
  for (let n = line0 - 1; n >= 0 && limit > 0; n--) {
    const text = lines[n] ?? '';
    if (!text.trim()) continue;
    const indent = indentOf(text);
    if (indent >= limit) continue;
    const def = PY_DEF.exec(text);
    const cls = PY_CLASS.exec(text);
    if (def?.[2] && !name) name = def[2];
    else if (cls?.[2] && !owner) owner = cls[2];
    limit = indent;
  }
  return { owner, name };
}

/** The function and the type of a stack of open blocks: the innermost of each. */
function enclosingOf(
  stack: ReadonlyArray<{ name: string; kind: 'type' | 'fn' } | null>,
): Enclosing {
  let name: string | null = null;
  let owner: string | null = null;
  for (let i = stack.length - 1; i >= 0; i--) {
    const b = stack[i];
    if (!b) continue;
    if (b.kind === 'fn' && !name) name = b.name;
    else if (b.kind === 'type' && !owner) {
      owner = b.name;
      break;
    }
  }
  return { owner, name };
}

/**
 * The function (or method) around each line (0-based) of a file, and its
 * type, read from the text once: Python by the indent, the languages with
 * braces by their blocks (one pass for all the lines). Reach asks it for
 * each call in a file, so a file with many calls costs one pass. Null for a
 * language that it does not read.
 */
export function enclosingIndex(
  text: string,
  path: string,
): ((line0: number) => Enclosing | null) | null {
  const family = familyOf(path);
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  const braces =
    family === 'js' ||
    family === 'java' ||
    family === 'go' ||
    ['cs', 'swift', 'scala', 'rs', 'c', 'cc', 'cpp', 'h', 'hpp', 'php'].includes(ext);
  if (family !== 'py' && !braces) return null;
  const lines = text.split('\n', 20_000);
  const inRange = (line0: number) => line0 >= 0 && line0 < lines.length;
  if (family === 'py') return (line0) => (inRange(line0) ? pythonEnclosing(lines, line0) : null);
  const brace = family === 'js' ? 'js' : family === 'go' ? 'go' : 'java';
  const out: Enclosing[] = [];
  const stack: Array<{ name: string; kind: 'type' | 'fn' } | null> = [];
  const inside = { comment: false };
  let pending: { name: string; kind: 'type' | 'fn' } | null = null;
  for (let n = 0; n < lines.length; n++) {
    const code = codeOf(lines[n] ?? '', inside);
    const decl = declOf(code, brace);
    if (decl) pending = decl;
    for (const ch of code) {
      if (ch === '{') {
        stack.push(pending);
        pending = null;
      } else if (ch === '}') stack.pop();
      else if (ch === ';' && pending?.kind === 'fn') pending = null;
    }
    out.push(enclosingOf(stack));
  }
  return (line0) => (inRange(line0) ? (out[line0] ?? null) : null);
}

/** The function (or method) around one line (0-based) of a file, and its type (enclosingIndex). */
export function enclosingAt(text: string, path: string, line0: number): Enclosing | null {
  return enclosingIndex(text, path)?.(line0) ?? null;
}

// ---------------------------------------------------------------------------
// The picks of Reach

/** A place that a change of a function reaches: a file, with the calls in it. */
export interface ReachPick {
  path: string;
  /** The main words: the path, or "Class.method" of a Java caller. */
  label: string;
  /** The small words under them: "checkout · 3 calls", "test · 2 cases", "caller". */
  detail: string;
  /** The references to the function in the file (0 for a file of the next level). */
  calls: number;
  /** The calls as a share of the most calls in one file (0 to 1), or null with no call. */
  weight: number | null;
  test: boolean;
  /** The line to open, 1-based. */
  line: number;
}

const baseOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const classOf = (path: string) => baseOf(path).replace(/\.[^.]+$/, '');
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The picks of Reach: the files of the references first (the most calls
 * first), then the files of the next level, then the test files. A Java
 * caller shows as "Class.method". At most `max` picks; `more` counts the
 * others.
 */
export function reachPicks(input: {
  file: string;
  refs: ReadonlyArray<{ path: string | null; line: number }>;
  reach: Reach;
  /** The function around a line of a file, when its text was read. */
  enclosing: (path: string, line0: number) => Enclosing | null;
  max?: number;
}): { picks: ReachPick[]; more: number } {
  const java = familyOf(input.file) === 'java';
  const lines = new Map<string, number[]>();
  for (const r of input.refs) {
    if (!r.path || r.path === input.file) continue;
    const list = lines.get(r.path) ?? [];
    list.push(r.line);
    lines.set(r.path, list);
  }
  const cases = new Map<string, TestRef[]>();
  for (const t of input.reach.tests) cases.set(t.file, [...(cases.get(t.file) ?? []), t]);
  const direct = new Set(input.reach.direct);
  const files = [...new Set([...input.reach.direct, ...input.reach.indirect])].filter(
    (f) => f !== input.file,
  );
  const picks: ReachPick[] = files.map((path) => {
    const at = [...(lines.get(path) ?? [])].sort((a, b) => a - b);
    const calls = at.length;
    const test = isTestFile(path);
    const tests = cases.get(path) ?? [];
    const first = at[0];
    const firstTest = tests.reduce((m, t) => Math.min(m, t.line), Number.POSITIVE_INFINITY);
    const line =
      first !== undefined ? first + 1 : Number.isFinite(firstTest) ? Math.max(1, firstTest) : 1;
    if (test) {
      const detail =
        tests.length === 0
          ? 'test file'
          : java
            ? plural(tests.length, 'test', 'tests')
            : `test · ${plural(tests.length, 'case', 'cases')}`;
      return {
        path,
        label: java ? classOf(path) : path,
        detail,
        calls,
        weight: null,
        test,
        line,
      };
    }
    if (!direct.has(path)) {
      const via = input.reach.via?.[path];
      return {
        path,
        label: java ? classOf(path) : path,
        detail: via ? `uses ${java ? classOf(via) : baseOf(via)}` : 'next level',
        calls,
        weight: null,
        test,
        line: 1,
      };
    }
    const names: string[] = [];
    let caller: Enclosing | null = null;
    for (const l of at) {
      const e = input.enclosing(path, l);
      if (!e) break;
      caller ??= e;
      if (e.name && !names.includes(e.name)) names.push(e.name);
    }
    const callWords = plural(calls, 'call', 'calls');
    if (java) {
      const label = caller?.name
        ? `${caller.owner ?? classOf(path)}.${caller.name}`
        : (caller?.owner ?? classOf(path));
      return {
        path,
        label,
        detail: calls > 1 ? callWords : 'caller',
        calls,
        weight: null,
        test,
        line,
      };
    }
    const shown = names.slice(0, 2).join(', ');
    return {
      path,
      label: path,
      detail: shown ? `${shown}${names.length > 2 ? ', …' : ''} · ${callWords}` : callWords,
      calls,
      weight: null,
      test,
      line,
    };
  });
  const rank = (p: ReachPick) => (p.test ? 2 : direct.has(p.path) ? 0 : 1);
  picks.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      b.calls - a.calls ||
      (cases.get(b.path)?.length ?? 0) - (cases.get(a.path)?.length ?? 0) ||
      a.path.localeCompare(b.path),
  );
  const most = Math.max(0, ...picks.map((p) => p.calls));
  for (const p of picks) p.weight = p.calls > 0 && most > 0 ? p.calls / most : null;
  const max = input.max ?? 8;
  return { picks: picks.slice(0, max), more: Math.max(0, picks.length - max) };
}

/** The lanes as the index of gustomodel.ts gives them. */
type LaneIndex = Parameters<typeof testLaneOf>[0];

/** The counts of the chips of Reach: the code files, the tests, and the tests that failed or are flaky. */
export function reachTally(
  reach: Reach,
  file: string,
  index: LaneIndex,
): { files: number; tests: number; ran: number; failed: number; flaky: number } {
  const all = [...new Set([...reach.direct, ...reach.indirect])].filter((f) => f !== file);
  let ran = 0;
  let failed = 0;
  let flaky = 0;
  for (const t of reach.tests) {
    const lane = testLaneOf(index, t);
    const runs = lane?.runs ?? [];
    if (runs.length === 0) continue;
    ran++;
    const states = new Set(runs.map((r) => (r.state === 'error' ? 'failed' : r.state)));
    const last = runs.at(-1)?.state;
    if (last === 'failed' || last === 'error') failed++;
    else if (states.has('passed') && states.has('failed')) flaky++;
  }
  return {
    files: all.filter((f) => !isTestFile(f)).length,
    tests: reach.tests.length,
    ran,
    failed,
    flaky,
  };
}

/** The bars of a list of counts: each count as a share of the largest one; null stays null. */
export function barWeights(counts: ReadonlyArray<number | null>): Array<number | null> {
  const most = Math.max(0, ...counts.map((c) => c ?? 0));
  return counts.map((c) => (c === null ? null : most > 0 ? c / most : 0));
}

// ---------------------------------------------------------------------------
// The function that Reach shows

/** A function of a file with its lines (0-based), as the lenses of Reach have them. */
export interface FunctionSpan {
  key: string;
  startLine: number;
  endLine: number;
}

/** The smallest function around a line (0-based), or null. */
export function functionAt(list: readonly FunctionSpan[], line0: number): FunctionSpan | null {
  let best: FunctionSpan | null = null;
  for (const f of list) {
    if (f.startLine > line0 || f.endLine < line0) continue;
    if (!best || f.endLine - f.startLine < best.endLine - best.startLine) best = f;
  }
  return best;
}

/**
 * The function that Reach shows: the lens that you clicked last when you
 * clicked it after the caret moved, else the function at the caret, else
 * the lens that you clicked, else the function that it showed before.
 */
export function focusKey(input: {
  keys: ReadonlySet<string>;
  caret: { key: string | null; at: number };
  picked: { key: string; at: number } | null;
  last: string | null;
}): string | null {
  const picked = input.picked && input.keys.has(input.picked.key) ? input.picked : null;
  if (picked && picked.at >= input.caret.at) return picked.key;
  if (input.caret.key && input.keys.has(input.caret.key)) return input.caret.key;
  if (picked) return picked.key;
  return input.last && input.keys.has(input.last) ? input.last : null;
}

// ---------------------------------------------------------------------------
// Keys and captions

/** The keys of the side views of Gusto: the numbers of its tool windows. */
const GUSTO_SIDE_KEYS: Partial<Record<SoulSide, string>> = {
  files: '1',
  scm: '9',
  problems: '6',
  debug: '5',
  blueprint: '7',
};

/** The key of the side panel in front: its number in Gusto; "1" (the first panel) in Soul. */
export function sideKey(java: boolean, side: SoulSide): string | undefined {
  return java ? GUSTO_SIDE_KEYS[side] : '1';
}

/** The title of a side view in its caption. Gusto calls the files "Project". */
export function sideCaption(java: boolean, side: SoulSide, title: string): string {
  if (side === 'files') return java ? 'Project' : 'Files';
  if (side === 'scm') return 'Changes';
  return title;
}

const PANEL_WORDS: Record<PanelTab, string> = {
  terminal: 'Terminal',
  problems: 'Problems',
  output: 'Output',
  tests: 'Tests',
  debug: 'Debug',
  profile: 'Profile',
};

/**
 * The caption of the bottom panel of Gusto: "4 RUN · InvoiceApp" for the run
 * of the program, "4 RUN · TESTS" for the test lanes (⌘4), "6 PROBLEMS", and
 * the name of the other views.
 */
export function gustoPanelCaption(
  tab: PanelTab,
  program: string | null,
): { key?: string; title: string; meta?: string } {
  if (tab === 'debug') return { key: '4', title: 'Run', ...(program ? { meta: program } : {}) };
  if (tab === 'tests') return { key: '4', title: 'Run', meta: 'Tests' };
  if (tab === 'problems') return { key: '6', title: 'Problems' };
  return { title: PANEL_WORDS[tab] };
}

/** The short name of a program: the class of a Java main class, the file of a script. */
export function programName(program: string): string {
  const last = program.split(/[/\\]/).pop() ?? program;
  return /^[\w$]+(\.[\w$]+)+$/.test(last) && !/\.(?:[cm]?[jt]sx?|py|go|rb|java)$/.test(last)
    ? (last.split('.').pop() ?? last)
    : last;
}

/** The mark of a member in Blueprint: "ƒ" for a function or a method, "◦" for a field. */
export function memberMark(kind: string): string {
  if (kind === 'method' || kind === 'function') return 'ƒ';
  if (kind === 'constructor') return 'c';
  if (kind === 'type') return 'T';
  return '◦';
}
