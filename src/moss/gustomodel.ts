/**
 * The pure model of the code tools of Gusto and Soul: the members of a type
 * (or of a module) from the symbols of a language server, the words of a
 * signature, the tests of a method, the reach of a change, the order of
 * Find Anything, the preview of a quick fix and the run configurations
 * of Java. The functions are pure, so the tests can check them with no
 * browser.
 *
 * The kernel changes each file URL of an answer of a language server to a
 * repo path ("path", "targetPath") and the keys of the "changes" of a
 * workspace edit too. A place outside the repo has no path.
 */
import { applyEdits, isRepoPath, type Range, type TextEdit } from './convert.ts';
import { fuzzyScore } from './fuzzy.ts';
import { lineDiff } from './linediff.ts';

// ---------------------------------------------------------------------------
// Symbols and members

/** The LSP symbol kinds that Gusto reads. */
export const SYMBOL_KIND = {
  package: 4,
  class: 5,
  method: 6,
  property: 7,
  field: 8,
  constructor: 9,
  enum: 10,
  interface: 11,
  constant: 14,
  enumMember: 22,
  struct: 23,
} as const;

/** The kinds of a type: class, enum, interface and record (struct). */
export const TYPE_KINDS: ReadonlySet<number> = new Set([5, 10, 11, 23]);
const FIELD_KINDS: ReadonlySet<number> = new Set([7, 8, 14, 22]);

/** A symbol of a file, as a tree. Lines and characters are LSP places (0-based). */
export interface SymbolNode {
  name: string;
  detail: string;
  kind: number;
  /** The whole declaration. */
  range: Range;
  /** The name. */
  selection: Range;
  children: SymbolNode[];
}

const ZERO: Range = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };

function isRange(v: unknown): v is Range {
  const r = v as Range | null;
  return (
    !!r &&
    typeof r.start?.line === 'number' &&
    typeof r.start.character === 'number' &&
    typeof r.end?.line === 'number' &&
    typeof r.end.character === 'number'
  );
}

/** True when range a holds range b. */
function holds(a: Range, b: Range): boolean {
  const before = (x: Range['start'], y: Range['start']) =>
    x.line < y.line || (x.line === y.line && x.character <= y.character);
  return before(a.start, b.start) && before(b.end, a.end);
}

/**
 * The symbols of a "textDocument/documentSymbol" answer as a tree. The
 * answer is a tree of DocumentSymbol, or a flat list of SymbolInformation
 * (with a location): the ranges then give the tree.
 */
export function symbolTree(result: unknown): SymbolNode[] {
  if (!Array.isArray(result)) return [];
  const flat: SymbolNode[] = [];
  const tree: SymbolNode[] = [];
  const read = (raw: unknown, depth: number): SymbolNode | null => {
    const s = raw as Record<string, unknown> | null;
    if (!s || typeof s.name !== 'string' || typeof s.kind !== 'number' || depth > 20) return null;
    const location = s.location as { range?: unknown } | undefined;
    const range = isRange(s.range) ? s.range : isRange(location?.range) ? location.range : ZERO;
    const selection = isRange(s.selectionRange)
      ? s.selectionRange
      : { start: range.start, end: range.start };
    const children = Array.isArray(s.children)
      ? s.children.map((c) => read(c, depth + 1)).filter((c): c is SymbolNode => c !== null)
      : [];
    return {
      name: s.name,
      detail: typeof s.detail === 'string' ? s.detail : '',
      kind: s.kind,
      range,
      selection,
      children,
    };
  };
  const hierarchical = result.some(
    (r) => r && typeof r === 'object' && 'selectionRange' in (r as object),
  );
  for (const raw of result.slice(0, 5000)) {
    const node = read(raw, 0);
    if (!node) continue;
    if (hierarchical) tree.push(node);
    else flat.push(node);
  }
  if (hierarchical) return tree;
  // A flat list: put each symbol in the smallest symbol before it that holds its range.
  flat.sort(
    (a, b) =>
      a.range.start.line - b.range.start.line ||
      a.range.start.character - b.range.start.character ||
      b.range.end.line - a.range.end.line,
  );
  const stack: SymbolNode[] = [];
  for (const node of flat) {
    while (stack.length > 0 && !holds((stack.at(-1) as SymbolNode).range, node.range)) stack.pop();
    const parent = stack.at(-1);
    if (parent) parent.children.push(node);
    else tree.push(node);
    stack.push(node);
  }
  return tree;
}

/** The type (class, interface, enum, record or struct) at a line (0-based): the innermost one, or null. */
export function typeAt(tree: readonly SymbolNode[], line: number): SymbolNode | null {
  let found: SymbolNode | null = null;
  const visit = (list: readonly SymbolNode[]) => {
    for (const s of list) {
      if (s.range.start.line > line || s.range.end.line < line) continue;
      if (TYPE_KINDS.has(s.kind)) found = s;
      visit(s.children);
    }
  };
  visit(tree);
  if (found) return found;
  // Go: the caret in a method with a receiver ("(*Service).Start") is in its type.
  for (const s of tree) {
    const r = /^\(\*?([\w.]+)\)\./.exec(s.name);
    if (s.kind !== SYMBOL_KIND.method || !r || s.range.start.line > line || s.range.end.line < line)
      continue;
    const owner = typesOf(tree).find((t) => t.name === r[1]);
    if (owner) return owner;
  }
  return null;
}

/** The first type of a tree, or null. */
export function firstType(tree: readonly SymbolNode[]): SymbolNode | null {
  const first = (list: readonly SymbolNode[]): SymbolNode | null => {
    for (const s of list) {
      if (TYPE_KINDS.has(s.kind)) return s;
      const inner = first(s.children);
      if (inner) return inner;
    }
    return null;
  };
  return first(tree);
}

/** All the types of a tree, the outer ones first. */
export function typesOf(tree: readonly SymbolNode[]): SymbolNode[] {
  const out: SymbolNode[] = [];
  const visit = (list: readonly SymbolNode[]) => {
    for (const s of list) {
      if (TYPE_KINDS.has(s.kind)) out.push(s);
      visit(s.children);
    }
  };
  visit(tree);
  return out;
}

/** The name of the package: the package symbol, else the "package" line of the text. */
export function packageOf(tree: readonly SymbolNode[], text: string): string | null {
  const symbol = tree.find((s) => s.kind === SYMBOL_KIND.package);
  if (symbol) return symbol.name.replace(/^package\s+/, '').replace(/;$/, '');
  const m = /^\s*package\s+([\w.]+)\s*;/m.exec(text.slice(0, 20_000));
  return m?.[1] ?? null;
}

/** The index of the first character of a text that is not in brackets, or -1. */
function topIndex(text: string, ch: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '<' || c === '(' || c === '[' || c === '{') depth++;
    else if (c === '>' || c === ')' || c === ']' || c === '}') depth = Math.max(0, depth - 1);
    else if (c === ch && depth === 0) return i;
  }
  return -1;
}

/** Split a list of parameters at the commas that are not in brackets. */
function splitTop(text: string): string[] {
  const out: string[] = [];
  let rest = text;
  for (let i = 0; i < 100; i++) {
    const at = topIndex(rest, ',');
    if (at < 0) break;
    out.push(rest.slice(0, at));
    rest = rest.slice(at + 1);
  }
  if (rest.trim()) out.push(rest);
  return out.map((p) => p.trim()).filter(Boolean);
}

/**
 * A type without its generics and its annotations: "List<String>" and
 * "list[str]" give "List" and "list". A parameter with its name before
 * the type ("String id") keeps the type.
 */
export function plainType(text: string): string {
  let t = text.replace(/@[\w.]+(\([^)]*\))?\s*/g, '').trim();
  // Remove the generics, from the inside out.
  for (let i = 0; i < 8 && t.includes('<'); i++) t = t.replace(/<[^<>]*>/g, '');
  for (let i = 0; i < 8 && /[\w$]\[[^\]]+\]/.test(t); i++)
    t = t.replace(/([\w$])\[[^[\]]+\]/g, '$1');
  t = t
    .replace(/\b(final|readonly)\s+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const words = t.split(' ');
  if (words.length > 1 && /^[A-Za-z_$][\w$]*$/.test(words.at(-1) as string))
    t = words.slice(0, -1).join(' ');
  return t.replace(/\s+(?=\[|\.\.\.)/g, '');
}

/** The type of a parameter: "id: string" (TypeScript, Python), "String id" (Java), or "items []string" (Go). */
function paramType(raw: string, go: boolean): string | null {
  const p = raw
    .replace(/\s*=[\s\S]*$/, '')
    .replace(/^\*{1,2}/, '')
    .trim();
  if (!p || p === 'self' || p === 'cls' || p === 'this') return null;
  if (go) {
    const sp = p.indexOf(' ');
    return sp > 0 && /^[A-Za-z_]\w*$/.test(p.slice(0, sp)) ? p.slice(sp + 1).trim() : p;
  }
  const colon = topIndex(p, ':');
  if (colon > 0) return plainType(p.slice(colon + 1)) || p.slice(0, colon).replace(/\?$/, '');
  return plainType(p);
}

/** The text in the first pair of brackets, and the text after it: "(a, b) : C" gives ["a, b", " : C"]. */
function bracketParts(text: string): [string, string] | null {
  const open = text.indexOf('(');
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')') {
      depth--;
      if (depth === 0) return [text.slice(open + 1, i), text.slice(i + 1)];
    }
  }
  return [text.slice(open + 1), ''];
}

/** The type after ":" or "->" (a return type or the type of a field), or null. */
function typeAfter(text: string): string | null {
  const arrow = text.lastIndexOf('->');
  const at = arrow >= 0 ? arrow + 2 : text.indexOf(':') >= 0 ? text.indexOf(':') + 1 : -1;
  if (at < 0) return null;
  const t = text.slice(at).trim();
  return t ? plainType(t) : null;
}

export interface SignatureWords {
  /** The plain name: "createOrder". */
  name: string;
  /** The types of the parameters, with no generics, or null when the server does not give them. */
  params: string[] | null;
  /** The words to show: "createOrder(String, List)", or the name alone. */
  label: string;
  /** The type of a field, or the return type of a function, or null. */
  type: string | null;
}

/**
 * The words of a signature from a symbol of a language server:
 * - jdtls: the name "createOrder(String, List<String>)" and the detail " : Order";
 * - gopls: the name "(*Service).Create" and the detail "func(id string) *Order";
 * - others: the name, and maybe a detail "(id: string): Order".
 */
export function signatureWords(name: string, detail: string, callable: boolean): SignatureWords {
  let base = name.trim();
  const receiver = /^\(\*?[\w.]+\)\.([\w$]+)/.exec(base);
  if (receiver) base = receiver[1] as string;
  const d = detail.trim();
  let params: string[] | null = null;
  let type: string | null = null;
  if (!callable) {
    if (base.includes(':')) {
      type = typeAfter(base);
      base = base.slice(0, base.indexOf(':')).trim();
    } else type = typeAfter(d) ?? (d && !/[()]/.test(d) ? plainType(d) : null);
    return { name: base, params: null, label: base, type };
  }
  const open = base.indexOf('(');
  if (open > 0) {
    const parts = bracketParts(base) as [string, string];
    params = splitTop(parts[0])
      .map((p) => paramType(p, false))
      .filter((p): p is string => p !== null);
    type = typeAfter(parts[1]) ?? typeAfter(d);
    base = base.slice(0, open).trim();
  } else if (/^func\s*\(/.test(d)) {
    const parts = bracketParts(d) as [string, string];
    params = splitTop(parts[0])
      .map((p) => paramType(p, true))
      .filter((p): p is string => p !== null);
    type = parts[1].trim() ? parts[1].trim() : null;
  } else if (d.startsWith('(')) {
    const parts = bracketParts(d) as [string, string];
    params = splitTop(parts[0])
      .map((p) => paramType(p, false))
      .filter((p): p is string => p !== null);
    type = typeAfter(parts[1]);
  } else type = typeAfter(d);
  const label = params === null ? base : `${base}(${params.join(', ')})`;
  return { name: base, params, label, type };
}

/** A label that fits a row: a long list of parameters becomes "(…)". */
export function shortLabel(words: SignatureWords, max = 30): string {
  return words.label.length <= max || !words.params?.length ? words.label : `${words.name}(…)`;
}

/** The words of a type: the modifiers that matter and its kind ("final class", "interface", "struct"). */
export function typeWords(declaration: string, kind: number): string {
  const head = declaration.replace(/@[\w.]+(\([^)]*\))?\s*/g, ' ');
  const words = head.split(/[\s(]+/).filter(Boolean);
  const keep = words.filter((w) =>
    ['abstract', 'final', 'sealed', 'non-sealed', 'static', 'data'].includes(w),
  );
  const named = words.find((w) =>
    ['class', 'interface', 'enum', 'record', '@interface', 'struct', 'trait', 'object'].includes(w),
  );
  const kindWord =
    named === '@interface'
      ? 'annotation'
      : (named ??
        (kind === SYMBOL_KIND.interface
          ? 'interface'
          : kind === SYMBOL_KIND.enum
            ? 'enum'
            : kind === SYMBOL_KIND.struct
              ? 'struct'
              : 'class'));
  return [...keep, kindWord].join(' ');
}

export type MemberKind = 'field' | 'constructor' | 'method' | 'function' | 'variable' | 'type';

export interface Member {
  kind: MemberKind;
  name: string;
  /** The words to show in a row. */
  label: string;
  /** The full signature, for a tooltip. */
  full: string;
  type: string | null;
  /** The place of the name (0-based). */
  line: number;
  character: number;
  /** The lines of the declaration (0-based). */
  startLine: number;
  endLine: number;
  /** A key that stays the same in each version of the file: the owner and the signature. */
  key: string;
}

const RECEIVER = (type: string) =>
  new RegExp(`^\\(\\*?${type.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)\\.`);

/** The key of the members of a file with no type: the module. */
export const MODULE_KEY = '~module';

function makeMember(
  s: SymbolNode,
  kind: MemberKind,
  owner: string,
  seen: Map<string, number>,
): Member {
  const callable = kind === 'constructor' || kind === 'method' || kind === 'function';
  const words = signatureWords(s.name, s.detail, callable);
  const base = `${owner}#${kind}:${words.label}`;
  const n = seen.get(base) ?? 0;
  seen.set(base, n + 1);
  return {
    kind,
    name: words.name,
    label: callable ? shortLabel(words) : words.label,
    full: words.type && kind !== 'constructor' ? `${words.label} : ${words.type}` : words.label,
    type: words.type,
    line: s.selection.start.line,
    character: s.selection.start.character,
    startLine: s.range.start.line,
    endLine: s.range.end.line,
    // Overloads with the same words get a number.
    key: n === 0 ? base : `${base}~${n}`,
  };
}

/** The kind of a member of a type, or null for a symbol that is not a member. */
function memberKind(s: SymbolNode): MemberKind | null {
  if (s.kind === SYMBOL_KIND.constructor || s.name === '__init__' || s.name === 'constructor')
    return 'constructor';
  if (s.kind === SYMBOL_KIND.method || s.kind === 12) return 'method';
  if (FIELD_KINDS.has(s.kind) || s.kind === 13) return 'field';
  return null;
}

/**
 * The fields, the constructors and the methods of a type, in the order of
 * the file. The methods of a Go type are at the top level of the file, with
 * a receiver ("(*Service).Start"): give the top level to find them.
 */
export function membersOf(type: SymbolNode, top: readonly SymbolNode[] = []): Member[] {
  const seen = new Map<string, number>();
  const out: Member[] = [];
  for (const s of type.children) {
    const kind = memberKind(s);
    if (kind) out.push(makeMember(s, kind, type.name, seen));
  }
  const receiver = RECEIVER(type.name);
  for (const s of top)
    if (s.kind === SYMBOL_KIND.method && receiver.test(s.name))
      out.push(makeMember(s, 'method', type.name, seen));
  return out;
}

/** An import line: its names are not members of the module. */
const IMPORT_LINE = /^\s*(import\b|from\s+\S+\s+import\b|export\s+(\*|\{[^}]*\})\s+from\b)/;

/**
 * The members of a file with no type at the caret: its types, functions and
 * variables (the top level). With the text of the lines, the names of an
 * import line stay out (some servers give them as variables).
 */
export function moduleMembers(
  tree: readonly SymbolNode[],
  lineText?: (line: number) => string,
): Member[] {
  const seen = new Map<string, number>();
  const out: Member[] = [];
  for (const s of tree) {
    if (lineText && IMPORT_LINE.test(lineText(s.range.start.line))) continue;
    if (TYPE_KINDS.has(s.kind)) out.push(makeMember(s, 'type', MODULE_KEY, seen));
    else if (s.kind === 12 || (s.kind === SYMBOL_KIND.method && !/^\(/.test(s.name)))
      out.push(makeMember(s, 'function', MODULE_KEY, seen));
    else if (s.kind === 13 || s.kind === SYMBOL_KIND.constant || s.kind === SYMBOL_KIND.field)
      out.push(makeMember(s, 'variable', MODULE_KEY, seen));
  }
  return out;
}

/**
 * The functions and the methods of a file, for the lenses: the functions
 * of the top level and the methods of each type, with the name of the type
 * (null for a function of the module).
 */
export function lensTargets(
  tree: readonly SymbolNode[],
): Array<{ type: string | null; member: Member }> {
  const out: Array<{ type: string | null; member: Member }> = [];
  const types = typesOf(tree);
  for (const t of types)
    for (const m of membersOf(t, tree))
      if (m.kind === 'method') out.push({ type: t.name, member: m });
  for (const m of moduleMembers(tree))
    if (m.kind === 'function') out.push({ type: null, member: m });
  return out;
}

/**
 * The line of a lens over a declaration (0-based): the first line of the
 * declaration after its doc comment, so the lens stays over the
 * annotations or the decorators and under the comment.
 */
export function lensLine(lines: readonly string[], start: number, nameLine: number): number {
  let inComment = false;
  for (let n = start; n < nameLine && n < lines.length; n++) {
    const t = (lines[n] as string).trim();
    if (inComment) {
      if (t.includes('*/')) inComment = false;
      continue;
    }
    if (t.startsWith('/*')) {
      inComment = !t.includes('*/', 2);
      continue;
    }
    if (t === '' || t.startsWith('//') || t.startsWith('#')) continue;
    return n;
  }
  return nameLine;
}

// ---------------------------------------------------------------------------
// Files, languages and tests

export type Family = 'java' | 'js' | 'py' | 'go' | 'other';

const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const dirName = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The family of languages of a file: files of one family can refer to each other. */
export function familyOf(path: string): Family {
  if (/\.(java|kt)$/i.test(path)) return 'java';
  if (/\.[cm]?[jt]sx?$/i.test(path)) return 'js';
  if (/\.pyi?$/i.test(path)) return 'py';
  if (/\.go$/i.test(path)) return 'go';
  return 'other';
}

/** True for a file of tests, by its name. */
export function isTestFile(path: string): boolean {
  const name = baseName(path);
  return (
    /\.(test|spec)\.[cm]?[jt]sx?$/.test(name) ||
    (/(^|\/)__tests__\//.test(path) && /\.[cm]?[jt]sx?$/.test(name)) ||
    /^test_.+\.py$/.test(name) ||
    /_test\.py$/.test(name) ||
    /_test\.go$/.test(name) ||
    /(Test|Tests|IT)\.(java|kt)$/.test(name) ||
    /^Test[A-Z]\w*\.(java|kt)$/.test(name)
  );
}

/** The number of the same first characters of two paths. */
function common(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
}

/**
 * The test files of a source file, by their names: "orders.test.ts" or
 * "__tests__/orders.ts" for "orders.ts", "test_orders.py" for "orders.py",
 * "orders_test.go" (or the other tests of the folder) for "orders.go", and
 * "OrderServiceTest.java" for "OrderService.java". The nearest files come
 * first.
 */
export function testFilesFor(path: string, files: readonly string[]): string[] {
  const m = /^(.+?)\.([A-Za-z]+)$/.exec(baseName(path));
  if (!m || isTestFile(path)) return [];
  const base = escapeRe(m[1] as string);
  const dir = dirName(path);
  const fam = familyOf(path);
  const want = (f: string): boolean => {
    const n = baseName(f);
    switch (fam) {
      case 'js':
        return (
          new RegExp(`^${base}\\.(test|spec)\\.[cm]?[jt]sx?$`).test(n) ||
          (f.includes('__tests__/') && new RegExp(`^${base}\\.[cm]?[jt]sx?$`).test(n))
        );
      case 'py':
        return n === `test_${m[1]}.py` || n === `${m[1]}_test.py`;
      case 'go':
        return dirName(f) === dir && n === `${m[1]}_test.go`;
      case 'java':
        return new RegExp(`^(${base}(Test|Tests|IT)|Test${base})\\.(java|kt)$`).test(n);
      default:
        return false;
    }
  };
  let out = files.filter((f) => f !== path && want(f));
  if (fam === 'go' && out.length === 0)
    out = files.filter((f) => dirName(f) === dir && /_test\.go$/.test(f));
  return out.sort((a, b) => common(b, path) - common(a, path) || a.localeCompare(b)).slice(0, 4);
}

/** The name that the lanes give the tests of a test file: its path (JavaScript), its module (Python), its package (Go) or its class (Java). */
export function testSuiteOf(path: string): string {
  const fam = familyOf(path);
  if (fam === 'go') return baseName(dirName(path)) || dirName(path);
  if (fam === 'js') return path;
  return baseName(path).replace(/\.[^.]+$/, '');
}

const TEST_ANNOTATION = /@(Test|ParameterizedTest|RepeatedTest|TestFactory|TestTemplate)\b/;
const JS_BLOCK =
  /(?:^|[^\w.$])(describe|suite|it|test)(?:\.(?:only|skip|concurrent|todo|fails|each\([^)]*\)))*\s*\(\s*(['"`])((?:\\.|(?!\2).)*)\2/;

/**
 * The tests in the text of a test file, with their lines (1-based). Nothing
 * runs: the text is only read. A JavaScript test in describe blocks gets
 * their titles first ("createOrder > returns the order"), as the test
 * reports name it.
 */
export function scanTests(path: string, text: string): Array<{ name: string; line: number }> {
  const fam = familyOf(path);
  const out: Array<{ name: string; line: number }> = [];
  const lines = text.split('\n');
  const blocks: Array<{ indent: number; title: string }> = [];
  let annotated = -10;
  for (let i = 0; i < lines.length && out.length < 500; i++) {
    const l = lines[i] as string;
    let name: string | null = null;
    if (fam === 'js') {
      if (!l.trim()) continue;
      const indent = l.length - l.trimStart().length;
      while (blocks.length > 0 && (blocks.at(-1) as { indent: number }).indent >= indent) {
        // A line at the indent of a block ends it, unless it only closes the block.
        if (/^\s*[)}\]]/.test(l) && (blocks.at(-1) as { indent: number }).indent === indent) {
          blocks.pop();
          break;
        }
        blocks.pop();
      }
      const m = JS_BLOCK.exec(l);
      if (m?.[1] === 'describe' || m?.[1] === 'suite')
        blocks.push({ indent, title: m[3] as string });
      else if (m) name = [...blocks.map((b) => b.title), m[3] as string].join(' > ');
    } else if (fam === 'py') {
      name = /^\s*(?:async\s+)?def\s+(test\w*)\s*\(/.exec(l)?.[1] ?? null;
    } else if (fam === 'go') {
      name = /^func\s+(Test\w*)\s*\(/.exec(l)?.[1] ?? null;
    } else if (fam === 'java') {
      if (TEST_ANNOTATION.test(l)) annotated = i;
      const m =
        /^\s*(?:(?:public|protected|private|static|final|suspend)\s+)*(?:void|fun)\s+`?([\w ]+?)`?\s*\(/.exec(
          l,
        );
      if (m && i - annotated <= 3) name = m[1] as string;
      // An annotation is for the next method only.
      if (m) annotated = -10;
    }
    if (name) out.push({ name, line: i + 1 });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Tests of a method

export interface TestClassLike {
  className: string;
  file: string;
  methods: ReadonlyArray<{ name: string; line: number }>;
}

/** Only the letters and the digits of a name, in lower case. */
const squash = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * True when a test is a test of a method: its name has the name of the
 * method in it ("createOrder" in "testCreateOrder" and "test_create_order"),
 * also with the verb of the first word ("createsOrderWithId").
 */
export function testMatches(method: string, test: string): boolean {
  const m = squash(method);
  if (m.length < 3) return false;
  const t = squash(test);
  if (t.includes(m)) return true;
  const first = /^[a-z]+/.exec(method)?.[0] ?? /^[a-z]+(?=_)/.exec(method)?.[0] ?? '';
  if (first && first.length < method.length) {
    const rest = squash(method.slice(first.length));
    if (t.includes(`${first}s${rest}`)) return true;
    if (first.endsWith('e') && t.includes(`${first.slice(0, -1)}ing${rest}`)) return true;
  }
  return false;
}

export interface TestRef {
  className: string;
  file: string;
  name: string;
  line: number;
}

/** The tests of a method, from the test classes (or the test files) of its type. */
export function testsOfMethod(method: string, classes: readonly TestClassLike[]): TestRef[] {
  const out: TestRef[] = [];
  for (const c of classes)
    for (const m of c.methods)
      if (testMatches(method, m.name))
        out.push({ className: c.className, file: c.file, name: m.name, line: m.line });
  return out;
}

/** The name of a test case without its parameters: "createsOrder()" and "createsOrder(String)[2]" give "createsOrder". */
export function plainTestName(name: string): string {
  return name
    .replace(/\[[^\]]*\]$/, '')
    .replace(/\(.*\)$/, '')
    .trim();
}

export type TestMark = 'passed' | 'failed' | 'skipped' | 'unknown';

interface LaneLike {
  name: string;
  suite: string;
  file?: string | null;
  runs: ReadonlyArray<{ state: string }>;
}

/**
 * An index of the lanes for fast reads: by the file and the name of a test
 * ("f:<file>#<name>"), and by the short name of its suite and its name
 * ("<suite>#<name>"). A name with describe blocks ("Orders > creates") also
 * counts by its last part.
 */
export function laneIndex(lanes: Readonly<Record<string, LaneLike>>): Map<string, LaneLike> {
  const out = new Map<string, LaneLike>();
  for (const lane of Object.values(lanes)) {
    const suite = lane.suite.split(/[.$/]/).pop() ?? lane.suite;
    const name = plainTestName(lane.name);
    const last = name.split(' > ').pop() ?? name;
    for (const n of new Set([name, last])) {
      out.set(`${suite}#${n}`, lane);
      if (lane.file) out.set(`f:${lane.file}#${n}`, lane);
    }
  }
  return out;
}

/** The lane of a test: by its file and its name, else by the short name of its class. */
export function testLaneOf(
  index: ReadonlyMap<string, LaneLike>,
  test: TestRef,
): LaneLike | undefined {
  const simple = test.className.split(/[.$/]/).pop() ?? test.className;
  return index.get(`f:${test.file}#${test.name}`) ?? index.get(`${simple}#${test.name}`);
}

/** The state of a test from its last run, or "unknown". */
export function testMark(index: ReadonlyMap<string, LaneLike>, test: TestRef): TestMark {
  const lane = testLaneOf(index, test);
  const last = lane?.runs.at(-1)?.state;
  if (last === 'passed') return 'passed';
  if (last === 'failed' || last === 'error') return 'failed';
  if (last === 'skipped') return 'skipped';
  return 'unknown';
}

/** The words of a list of test marks: "5 tests ✓", "5 tests · 1 ✕", or "no tests". */
export function testWords(marks: readonly TestMark[]): {
  text: string;
  tone: 'ok' | 'err' | 'none';
} {
  if (marks.length === 0) return { text: 'no tests', tone: 'none' };
  const n = `${marks.length} ${marks.length === 1 ? 'test' : 'tests'}`;
  const failed = marks.filter((m) => m === 'failed').length;
  if (failed > 0) return { text: `${n} · ${failed} ✕`, tone: 'err' };
  if (marks.every((m) => m === 'passed')) return { text: `${n} ✓`, tone: 'ok' };
  return { text: n, tone: 'none' };
}

// ---------------------------------------------------------------------------
// Reach

/**
 * The word that other files use for a file: the class of a Java or Kotlin
 * file, the module of a script ("orders" for "api/orders.ts"; the folder
 * for an index file), or the package (the folder) of a Go file.
 */
export function referrerWord(path: string): string | null {
  const m = /^(.+?)\.([A-Za-z0-9]+)$/.exec(baseName(path));
  if (!m) return null;
  const base = m[1] as string;
  const folder = baseName(dirName(path));
  const fam = familyOf(path);
  const word =
    fam === 'go' || /^(index|__init__|mod)$/.test(base)
      ? folder
      : fam === 'java'
        ? base
        : base.replace(/\.d$/, '');
  return word && /^[\w$][\w$.-]*$/.test(word) ? word : null;
}

/** A search for the lines that name one of these words, or null. The kernel takes 200 characters at most. */
export function referrerQuery(words: readonly string[]): string | null {
  const names: string[] = [];
  let size = 10;
  for (const w of words) {
    const e = escapeRe(w);
    if (!w || names.includes(e)) continue;
    if (size + e.length + 1 > 200) break;
    names.push(e);
    size += e.length + 1;
  }
  return names.length > 0 ? `\\b(?:${names.join('|')})\\b` : null;
}

/**
 * True when a line of a file refers to another file (the target): Java and
 * Kotlin name its class; a script imports its module; Go imports its
 * package. Only files of the same family of languages count.
 */
export function lineRefersTo(target: string, word: string, hitPath: string, line: string): boolean {
  const fam = familyOf(target);
  if (hitPath === target || familyOf(hitPath) !== fam) return false;
  const w = escapeRe(word);
  switch (fam) {
    case 'js':
      return (
        /\b(import|from|require|export)\b/.test(line) &&
        new RegExp(`['"/]${w}(?:/index)?(?:\\.[cm]?[jt]sx?)?['"]`).test(line)
      );
    case 'py':
      return /^\s*(from|import)\s/.test(line) && new RegExp(`\\b${w}\\b`).test(line);
    case 'go':
      return new RegExp(`"[^"]*\\b${w}"`).test(line);
    default:
      return new RegExp(`\\b${w}\\b`).test(line);
  }
}

/** The files that refer to each target file, from the hits of a text search (each hit has its line). */
export function referrersFromHits(
  hits: ReadonlyArray<{ path: string; text: string }>,
  targets: ReadonlyArray<{ file: string; word: string }>,
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const t of targets) {
    const files = new Set<string>();
    for (const h of hits) if (lineRefersTo(t.file, t.word, h.path, h.text)) files.add(h.path);
    out[t.file] = [...files];
  }
  return out;
}

export interface Reach {
  /** The files that refer to the method. */
  direct: string[];
  /** The files that refer to those files (one more level). */
  indirect: string[];
  /** The tests in the files of the reach. */
  tests: TestRef[];
  /** For each file of the next level: the file of the first level that it refers to. */
  via?: Record<string, string>;
}

/**
 * What a change of a method reaches: the files of its references, and the
 * files that refer to those files. Test files are ends: no code refers to a
 * test. The tests are the tests in the files of the reach.
 */
export function reachOf(input: {
  file: string;
  refFiles: readonly string[];
  referrers: Readonly<Record<string, readonly string[]>>;
  testClasses: readonly TestClassLike[];
  /** The test files (ends); by default the files of the test classes. */
  ends?: ReadonlySet<string>;
  max?: number;
}): Reach {
  const max = input.max ?? 200;
  const ends = input.ends ?? new Set(input.testClasses.map((t) => t.file));
  const direct = [...new Set(input.refFiles)].filter((f) => f !== input.file).slice(0, max);
  const seen = new Set([input.file, ...direct]);
  const indirect: string[] = [];
  const via: Record<string, string> = {};
  for (const d of direct) {
    if (ends.has(d)) continue;
    for (const f of input.referrers[d] ?? []) {
      if (seen.has(f) || indirect.length >= max) continue;
      seen.add(f);
      indirect.push(f);
      via[f] = d;
    }
  }
  const files = new Set([...direct, ...indirect]);
  const tests: TestRef[] = [];
  for (const c of input.testClasses) {
    if (!files.has(c.file)) continue;
    for (const m of c.methods)
      tests.push({ className: c.className, file: c.file, name: m.name, line: m.line });
  }
  return { direct, indirect, tests, via };
}

/** The words of a reach: "reaches 4 files · 5 tests". */
export function reachWords(reach: Reach): string {
  const files = reach.direct.length + reach.indirect.length;
  const t = reach.tests.length;
  if (files === 0) return 'reaches no other file';
  return `reaches ${files} ${files === 1 ? 'file' : 'files'} · ${t} ${t === 1 ? 'test' : 'tests'}`;
}

/** The words of a number of uses: "no usages", "1 usage", "4 usages". */
export function usageWords(n: number): string {
  return n === 0 ? 'no usages' : `${n} ${n === 1 ? 'usage' : 'usages'}`;
}

/**
 * The words of the lens of Threadwork, a pill at the end of the first line
 * of a function: "5 places · 2 tests" (the files that a change reaches), or
 * "4 callers · 3 tests" in Java (its references). Before the reach comes,
 * the usages; before them, "…".
 */
export function lensPillWords(refs: number | null, reach: Reach | null, java: boolean): string {
  if (refs === null) return '…';
  if (!reach) return usageWords(refs);
  const files = new Set([...reach.direct, ...reach.indirect]).size;
  const t = reach.tests.length;
  const tests = `${t} ${t === 1 ? 'test' : 'tests'}`;
  if (java)
    return refs === 0 ? 'no callers' : `${refs} ${refs === 1 ? 'caller' : 'callers'} · ${tests}`;
  if (files === 0) return usageWords(refs);
  return `${files} ${files === 1 ? 'place' : 'places'} · ${tests}`;
}

// ---------------------------------------------------------------------------
// Find Anything

export type EverywhereTab = 'all' | 'classes' | 'files' | 'symbols' | 'actions';

export const EVERYWHERE_TABS: ReadonlyArray<{ id: EverywhereTab; title: string; keys: string }> = [
  { id: 'all', title: 'All', keys: '⇧⇧' },
  { id: 'classes', title: 'Classes', keys: '⌘O' },
  { id: 'files', title: 'Files', keys: '⇧⌘O' },
  { id: 'symbols', title: 'Symbols', keys: '⌥⌘O' },
  { id: 'actions', title: 'Actions', keys: '⇧⌘A' },
];

/** The LSP kinds of the Classes tab. */
export const CLASS_KINDS: ReadonlySet<number> = TYPE_KINDS;

/** A symbol of a "workspace/symbol" answer, with a repo path. */
export interface WorkspaceSymbolItem {
  name: string;
  kind: number;
  container: string;
  path: string;
  /** The line of the symbol (1-based). */
  line: number;
  column: number;
}

/** The symbols of a "workspace/symbol" answer that are in the repo. */
export function workspaceSymbols(result: unknown): WorkspaceSymbolItem[] {
  if (!Array.isArray(result)) return [];
  const out: WorkspaceSymbolItem[] = [];
  for (const raw of result.slice(0, 2000)) {
    const s = raw as Record<string, unknown> | null;
    const loc = s?.location as { path?: unknown; range?: unknown } | undefined;
    if (!s || typeof s.name !== 'string' || typeof s.kind !== 'number') continue;
    if (!isRepoPath(loc?.path)) continue;
    const range = isRange(loc.range) ? loc.range : null;
    out.push({
      name: s.name,
      kind: s.kind,
      container: typeof s.containerName === 'string' ? s.containerName : '',
      path: loc.path,
      line: (range?.start.line ?? 0) + 1,
      column: (range?.start.character ?? 0) + 1,
    });
  }
  return out;
}

/** The capitals and the letters after "_" or "." of a name: "OrderService" gives "os". */
function humps(name: string): string {
  let out = '';
  for (let i = 0; i < name.length; i++) {
    const ch = name[i] as string;
    const before = name[i - 1];
    if (i === 0 || (ch >= 'A' && ch <= 'Z') || before === '_' || before === '.') out += ch;
  }
  return out.toLowerCase();
}

/**
 * The score of a name for a query, the best the highest, or null for no
 * match. An exact name and a start of a name count most; then the capitals
 * of the words ("OS" for OrderService); then a fuzzy match.
 */
export function nameScore(query: string, name: string): number | null {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const n = name.toLowerCase();
  const base = fuzzyScore(q, n);
  if (base === null) return null;
  let score = base;
  if (n === q) score += 100;
  else if (n.startsWith(q)) score += 50;
  else if (n.includes(q)) score += 20;
  if (humps(name).startsWith(q.replace(/[^a-z0-9]/g, ''))) score += 30;
  return score;
}

/** The items that match a query, the best first. */
export function rankBy<T>(
  query: string,
  items: readonly T[],
  name: (t: T) => string,
  limit: number,
): T[] {
  const scored: Array<{ item: T; score: number; at: number }> = [];
  items.forEach((item, at) => {
    const score = nameScore(query, name(item));
    if (score !== null) scored.push({ item, score, at });
  });
  return scored
    .sort((a, b) => b.score - a.score || a.at - b.at)
    .slice(0, limit)
    .map((s) => s.item);
}

export type EverywhereItem =
  | { kind: 'class'; key: string; symbol: WorkspaceSymbolItem }
  | { kind: 'file'; key: string; path: string }
  | { kind: 'symbol'; key: string; symbol: WorkspaceSymbolItem }
  | { kind: 'action'; key: string; id: string; title: string; keys?: string };

export interface EverywhereSection {
  id: Exclude<EverywhereTab, 'all'>;
  title: string;
  items: EverywhereItem[];
  /** True when the section has more items than it shows (in the tab All). */
  more: boolean;
}

/**
 * The sections of Find Anything for a tab: one section in a tab, and
 * the best few of each section in the tab All. Classes and symbols come
 * from the index of the engine (`fs.symbols`); with no query, there are
 * none. "Order.save" ranks by "save": the engine kept only the symbols of Order.
 */
export function everywhereSections(
  tab: EverywhereTab,
  query: string,
  input: {
    symbols: readonly WorkspaceSymbolItem[];
    files: readonly string[];
    actions: ReadonlyArray<{ id: string; title: string; keys?: string }>;
  },
  limits: { all: number; one: number } = { all: 5, one: 60 },
): EverywhereSection[] {
  const q = query.trim();
  const parts = q.split(/::|#|\./);
  const last = parts[parts.length - 1];
  const nameQ = parts.length > 1 && parts[0] && last ? last : q;
  const want = (id: Exclude<EverywhereTab, 'all'>) => tab === 'all' || tab === id;
  const limit = tab === 'all' ? limits.all : limits.one;
  const out: EverywhereSection[] = [];
  const cut = <T>(list: T[]) => ({ items: list.slice(0, limit), more: list.length > limit });
  if (want('classes') && q) {
    const list = rankBy(
      nameQ,
      input.symbols.filter((s) => CLASS_KINDS.has(s.kind)),
      (s) => s.name,
      limit + 1,
    );
    const c = cut(list);
    out.push({
      id: 'classes',
      title: 'Classes',
      items: c.items.map((s) => ({
        kind: 'class',
        key: `c:${s.path}:${s.line}:${s.name}`,
        symbol: s,
      })),
      more: c.more,
    });
  }
  if (want('files')) {
    const list = q
      ? rankBy(q, input.files, (p) => p.slice(p.lastIndexOf('/') + 1), limit + 1)
      : input.files.slice(0, limit + 1);
    // A query with a slash looks at the whole path.
    const all = q.includes('/')
      ? input.files
          .map((p) => ({ p, s: fuzzyScore(q, p) }))
          .filter((x): x is { p: string; s: number } => x.s !== null)
          .sort((a, b) => b.s - a.s)
          .slice(0, limit + 1)
          .map((x) => x.p)
      : list;
    const c = cut(all);
    out.push({
      id: 'files',
      title: 'Files',
      items: c.items.map((p) => ({ kind: 'file', key: `f:${p}`, path: p })),
      more: c.more,
    });
  }
  if (want('symbols') && q) {
    const list = rankBy(
      nameQ,
      input.symbols.filter((s) => !CLASS_KINDS.has(s.kind) || tab === 'symbols'),
      (s) => s.name,
      limit + 1,
    );
    const c = cut(list);
    out.push({
      id: 'symbols',
      title: 'Symbols',
      items: c.items.map((s) => ({
        kind: 'symbol',
        key: `s:${s.path}:${s.line}:${s.name}`,
        symbol: s,
      })),
      more: c.more,
    });
  }
  if (want('actions')) {
    const list = q
      ? rankBy(q, input.actions, (a) => a.title, limit + 1)
      : tab === 'actions'
        ? input.actions.slice(0, limit + 1)
        : [];
    const c = cut(list);
    out.push({
      id: 'actions',
      title: 'Actions',
      items: c.items.map((a) => ({
        kind: 'action',
        key: `a:${a.id}`,
        id: a.id,
        title: a.title,
        ...(a.keys ? { keys: a.keys } : {}),
      })),
      more: c.more,
    });
  }
  return tab === 'all' ? out.filter((s) => s.items.length > 0) : out;
}

// ---------------------------------------------------------------------------
// Quick fixes

/** A workspace edit, with repo paths (the kernel changes the file URLs). */
export interface WorkspaceEdit {
  changes?: Record<string, TextEdit[]>;
  documentChanges?: unknown[];
}

export interface FixAction {
  title: string;
  kind: string | null;
  preferred: boolean;
  /** Why the server does not allow the action now, or null. */
  disabled: string | null;
  edit: WorkspaceEdit | null;
  /** True when the server gives the edit later ("codeAction/resolve"). */
  resolvable: boolean;
  /** The command of an action with no edit: Rumi does not run it. */
  command: string | null;
  /** The action as the server gave it, for "codeAction/resolve". */
  raw: Record<string, unknown>;
}

/** The command of jdtls that only applies a workspace edit (in its first argument). */
export const APPLY_EDIT_COMMAND = 'java.apply.workspaceEdit';

function asEdit(v: unknown): WorkspaceEdit | null {
  const e = v as WorkspaceEdit | null;
  if (!e || typeof e !== 'object') return null;
  const changes = e.changes && typeof e.changes === 'object' ? e.changes : null;
  const docs = Array.isArray(e.documentChanges) ? e.documentChanges : null;
  if (!changes && !docs) return null;
  return { ...(changes ? { changes } : {}), ...(docs ? { documentChanges: docs } : {}) };
}

/** The edit of a command of jdtls that only applies an edit, or null. */
function commandEdit(c: unknown): WorkspaceEdit | null {
  const cmd = c as { command?: unknown; arguments?: unknown[] } | null;
  if (!cmd || cmd.command !== APPLY_EDIT_COMMAND || !Array.isArray(cmd.arguments)) return null;
  return asEdit(cmd.arguments[0]);
}

const KIND_ORDER = (kind: string | null) =>
  kind === null || kind.startsWith('quickfix') ? 0 : kind.startsWith('refactor') ? 1 : 2;

/**
 * The actions of a "textDocument/codeAction" answer: code actions and
 * commands. A command of jdtls that only applies an edit is an edit too.
 * The preferred actions and the quick fixes come first.
 */
export function fixActions(result: unknown): FixAction[] {
  if (!Array.isArray(result)) return [];
  const out: FixAction[] = [];
  for (const raw of result.slice(0, 60)) {
    const a = raw as Record<string, unknown> | null;
    if (!a || typeof a.title !== 'string' || !a.title.trim()) continue;
    if (typeof a.command === 'string') {
      // A Command.
      const edit = commandEdit(a);
      out.push({
        title: a.title,
        kind: null,
        preferred: false,
        disabled: null,
        edit,
        resolvable: false,
        command: edit ? null : a.command,
        raw: a,
      });
      continue;
    }
    const edit = asEdit(a.edit) ?? commandEdit(a.command);
    const command = a.command as { command?: unknown } | undefined;
    const disabled = a.disabled as { reason?: unknown } | undefined;
    out.push({
      title: a.title,
      kind: typeof a.kind === 'string' ? a.kind : null,
      preferred: a.isPreferred === true,
      disabled: disabled ? String(disabled.reason ?? 'The server does not allow it now.') : null,
      edit,
      resolvable: !edit && a.data !== undefined,
      command: !edit && typeof command?.command === 'string' ? command.command : null,
      raw: a,
    });
  }
  return out
    .map((a, at) => ({ a, at }))
    .sort(
      (x, y) =>
        Number(y.a.preferred) - Number(x.a.preferred) ||
        KIND_ORDER(x.a.kind) - KIND_ORDER(y.a.kind) ||
        x.at - y.at,
    )
    .map((x) => x.a)
    .slice(0, 30);
}

export interface EditParts {
  /** The edits of the file in front. */
  front: TextEdit[];
  /** The edits of other files of the repo. */
  others: Array<{ path: string; edits: TextEdit[] }>;
  /** Edits of files outside the repo (or of secret files): Rumi does not apply them. */
  outside: number;
  /** Files to make, rename or delete: a fix does not apply them (a rename of a symbol applies the renames). */
  fileOps: number;
  /** The renames of files inside the repo, in the order of the edit. They are a part of `fileOps` too. */
  renames: Array<{ from: string; to: string }>;
}

function isTextEdit(v: unknown): v is TextEdit {
  const e = v as TextEdit | null;
  return !!e && isRange(e.range) && typeof e.newText === 'string';
}

/** The parts of a workspace edit: the file in front, the other files, and what Rumi does not apply. */
export function editParts(edit: WorkspaceEdit, front: string): EditParts {
  const byPath = new Map<string, TextEdit[]>();
  const renames: Array<{ from: string; to: string }> = [];
  // After a rename, the server may name the new path of a file in its edits: they apply to the file as it is now.
  const was = new Map<string, string>();
  let outside = 0;
  let fileOps = 0;
  const add = (given: string, edits: unknown) => {
    if (!Array.isArray(edits)) return;
    const path = was.get(given) ?? given;
    // Only a path of the repo: anything else counts as a file outside the repo.
    if (!isRepoPath(path)) {
      outside++;
      return;
    }
    const list = edits.filter(isTextEdit).map((e) => ({ range: e.range, newText: e.newText }));
    byPath.set(path, [...(byPath.get(path) ?? []), ...list]);
  };
  if (edit.documentChanges) {
    for (const raw of edit.documentChanges) {
      const c = raw as {
        kind?: unknown;
        oldPath?: unknown;
        newPath?: unknown;
        textDocument?: { path?: unknown };
        edits?: unknown;
      };
      if (typeof c?.kind === 'string') {
        fileOps++;
        if (c.kind === 'rename' && isRepoPath(c.oldPath) && isRepoPath(c.newPath)) {
          renames.push({ from: c.oldPath, to: c.newPath });
          was.set(c.newPath, was.get(c.oldPath) ?? c.oldPath);
        }
      } else if (c?.textDocument) {
        if (typeof c.textDocument.path === 'string' && c.textDocument.path)
          add(c.textDocument.path, c.edits);
        else outside++;
      }
    }
  } else if (edit.changes) {
    for (const [path, edits] of Object.entries(edit.changes)) add(path, edits);
  }
  const others = [...byPath.entries()]
    .filter(([p, e]) => p !== front && e.length > 0)
    .map(([path, edits]) => ({ path, edits }));
  return { front: byPath.get(front) ?? [], others, outside, fileOps, renames };
}

/** The number of lines of a file that a list of edits touches (an insertion touches one line). */
export function touchedLines(edits: readonly TextEdit[]): number {
  const lines = new Set<number>();
  for (const e of edits) {
    const { start, end } = e.range;
    const last = end.line > start.line && end.character === 0 ? end.line - 1 : end.line;
    for (let n = start.line; n <= Math.max(start.line, last) && lines.size < 100_000; n++)
      lines.add(n);
  }
  return lines.size;
}

export interface PreviewLine {
  kind: 'same' | 'old' | 'new';
  text: string;
  /** The line (1-based): in the old text for "same" and "old", in the new text for "new". */
  line: number;
}

export interface Preview {
  hunks: PreviewLine[][];
  added: number;
  removed: number;
  /** True when the preview does not show all the changed lines. */
  more: boolean;
}

/**
 * The preview of a change of a text: the changed lines with one line of
 * context, the old lines and the new lines. A large change shows its start.
 */
export function diffPreview(before: string, after: string, context = 1, max = 40): Preview {
  const d = lineDiff(before, after);
  const a = before.split('\n');
  const b = after.split('\n');
  const removed = new Set(d.removed);
  const added = new Set(d.added);
  const seq: PreviewLine[] = [];
  let i = 1;
  let j = 1;
  while (i <= a.length || j <= b.length) {
    if (i <= a.length && removed.has(i)) {
      seq.push({ kind: 'old', text: a[i - 1] as string, line: i });
      i++;
    } else if (j <= b.length && added.has(j)) {
      seq.push({ kind: 'new', text: b[j - 1] as string, line: j });
      j++;
    } else {
      if (i <= a.length) seq.push({ kind: 'same', text: a[i - 1] as string, line: i });
      i++;
      j++;
    }
  }
  const keep = new Uint8Array(seq.length);
  seq.forEach((l, at) => {
    if (l.kind === 'same') return;
    for (let k = Math.max(0, at - context); k <= Math.min(seq.length - 1, at + context); k++)
      keep[k] = 1;
  });
  const hunks: PreviewLine[][] = [];
  let shown = 0;
  let more = false;
  let hunk: PreviewLine[] | null = null;
  seq.forEach((l, at) => {
    if (!keep[at]) {
      hunk = null;
      return;
    }
    if (shown >= max) {
      more = true;
      return;
    }
    if (!hunk) {
      hunk = [];
      hunks.push(hunk);
    }
    hunk.push(l);
    shown++;
  });
  return { hunks, added: d.added.length, removed: d.removed.length, more };
}

/** The preview of edits of a text (the text of the file in front). */
export function editPreview(text: string, edits: readonly TextEdit[]): Preview {
  return diffPreview(text, applyEdits(text, edits));
}

/** The diagnostics of a line (0-based): the ones whose range covers it. */
export function lineDiagnostics<D extends { range: Range }>(list: readonly D[], line: number): D[] {
  return list.filter((d) => d.range.start.line <= line && d.range.end.line >= line).slice(0, 50);
}

// ---------------------------------------------------------------------------
// Run configurations and the run capsule

interface ProjectLike {
  dir: string;
  build: 'gradle' | 'maven' | 'none';
  mains: ReadonlyArray<{ className: string; file: string; line: number }>;
  tasks: ReadonlyArray<{ id: string; label: string; mainClass?: string }>;
}

export interface RunConfig {
  /** "main:<project folder>:<class>". */
  id: string;
  /** The binary name of the class: "com.shop.orders.OrderService". */
  className: string;
  /** "OrderService.main". */
  label: string;
  /** The package, or "" for the default package. */
  pkg: string;
  build: 'Gradle' | 'Maven' | 'javac';
  /** The folder of the project (a repo path, "" for the root). */
  project: string;
  file: string;
  line: number;
}

const BUILD_WORD = { gradle: 'Gradle', maven: 'Maven', none: 'javac' } as const;

/** The run configurations of the Java projects of a repo: one for each main class. */
export function runConfigs(projects: readonly ProjectLike[]): RunConfig[] {
  const out: RunConfig[] = [];
  for (const p of projects)
    for (const m of p.mains) {
      const dot = m.className.lastIndexOf('.');
      const simple = m.className.slice(dot + 1).replace(/\$/g, '.');
      out.push({
        id: `main:${p.dir}:${m.className}`,
        className: m.className,
        label: `${simple}.main`,
        pkg: dot > 0 ? m.className.slice(0, dot) : '',
        build: BUILD_WORD[p.build],
        project: p.dir,
        file: m.file,
        line: m.line,
      });
    }
  return out;
}

/** The tasks of the build tools of the projects (not the main classes): Gusto shows them, and the terminal runs them. */
export function buildTasks(
  projects: readonly ProjectLike[],
): Array<{ id: string; label: string; project: string }> {
  const out: Array<{ id: string; label: string; project: string }> = [];
  for (const p of projects)
    for (const t of p.tasks)
      if (!t.mainClass && !t.id.startsWith('java:'))
        out.push({ id: `${p.dir}:${t.id}`, label: t.label, project: p.dir });
  return out;
}

/** "4.2 s", "58 s", "1 min 12 s". */
export function secondsWords(ms: number): string {
  if (ms < 10_000) return `${(Math.max(0, ms) / 1000).toFixed(1)} s`;
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

/** A Java class name as a test suite: "com.shop.orders.OrderServiceTest". */
const JAVA_SUITE = /^(?:[a-z_][\w]*\.)+[A-Z][\w$]*$/;

/** The Java tests of the lanes of a repo: their number, and the number that failed in their last run. */
export function javaLaneSummary(
  lanes: Readonly<
    Record<string, { file: string | null; suite: string; runs: ReadonlyArray<{ state: string }> }>
  >,
): { total: number; failed: number } {
  let total = 0;
  let failed = 0;
  for (const lane of Object.values(lanes)) {
    const java = lane.file ? /\.(java|kt)$/.test(lane.file) : JAVA_SUITE.test(lane.suite);
    const last = lane.runs.at(-1)?.state;
    if (!java || !last) continue;
    total++;
    if (last === 'failed' || last === 'error') failed++;
  }
  return { total, failed };
}
