/**
 * The answers of Pulse as JSON: a parser that keeps the text of each value
 * as it came (12.40 stays 12.40), the lines of an answer with its folds, and
 * the difference from the last answer (new, changed, gone).
 *
 * All functions here are pure.
 */

export type JsonNode =
  | { t: 'obj'; entries: Array<[string, JsonNode]> }
  | { t: 'arr'; items: JsonNode[] }
  | { t: 'str'; raw: string; value: string }
  | { t: 'num'; raw: string; value: number }
  | { t: 'lit'; raw: 'true' | 'false' | 'null' };

/** The most nesting that the parser follows. */
const MAX_DEPTH = 200;

class Reader {
  i = 0;
  readonly s: string;
  constructor(s: string) {
    this.s = s;
  }
  ws(): void {
    while (this.i < this.s.length) {
      const c = this.s.charCodeAt(this.i);
      if (c === 32 || c === 9 || c === 10 || c === 13) this.i++;
      else break;
    }
  }
  value(depth: number): JsonNode {
    if (depth > MAX_DEPTH) throw new Error('deep');
    this.ws();
    const c = this.s[this.i];
    if (c === '{') return this.obj(depth);
    if (c === '[') return this.arr(depth);
    if (c === '"') {
      const raw = this.str();
      return { t: 'str', raw, value: JSON.parse(raw) as string };
    }
    if (c === 't' || c === 'f' || c === 'n') {
      for (const lit of ['true', 'false', 'null'] as const) {
        if (this.s.startsWith(lit, this.i)) {
          this.i += lit.length;
          return { t: 'lit', raw: lit };
        }
      }
      throw new Error('literal');
    }
    const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(
      this.s.slice(this.i, this.i + 400),
    );
    if (!m) throw new Error('value');
    this.i += m[0].length;
    return { t: 'num', raw: m[0], value: Number(m[0]) };
  }
  str(): string {
    const start = this.i;
    this.i++;
    while (this.i < this.s.length) {
      const c = this.s[this.i];
      if (c === '\\') this.i += 2;
      else if (c === '"') {
        this.i++;
        return this.s.slice(start, this.i);
      } else if (c !== undefined && c.charCodeAt(0) < 32) throw new Error('control');
      else this.i++;
    }
    throw new Error('string');
  }
  obj(depth: number): JsonNode {
    this.i++;
    const entries: Array<[string, JsonNode]> = [];
    this.ws();
    if (this.s[this.i] === '}') {
      this.i++;
      return { t: 'obj', entries };
    }
    for (;;) {
      this.ws();
      if (this.s[this.i] !== '"') throw new Error('key');
      const key = JSON.parse(this.str()) as string;
      this.ws();
      if (this.s[this.i] !== ':') throw new Error('colon');
      this.i++;
      entries.push([key, this.value(depth + 1)]);
      this.ws();
      if (this.s[this.i] === ',') {
        this.i++;
        continue;
      }
      if (this.s[this.i] === '}') {
        this.i++;
        return { t: 'obj', entries };
      }
      throw new Error('object');
    }
  }
  arr(depth: number): JsonNode {
    this.i++;
    const items: JsonNode[] = [];
    this.ws();
    if (this.s[this.i] === ']') {
      this.i++;
      return { t: 'arr', items };
    }
    for (;;) {
      items.push(this.value(depth + 1));
      this.ws();
      if (this.s[this.i] === ',') {
        this.i++;
        continue;
      }
      if (this.s[this.i] === ']') {
        this.i++;
        return { t: 'arr', items };
      }
      throw new Error('array');
    }
  }
}

/** Read a JSON text, or null when it is not JSON. */
export function parseJson(text: string): JsonNode | null {
  try {
    const r = new Reader(text);
    const v = r.value(0);
    r.ws();
    return r.i === text.length ? v : null;
  } catch {
    return null;
  }
}

/** The text of a scalar as it came, or a short form of a container. */
export function shortText(n: JsonNode, max = 60): string {
  if (n.t === 'obj') return n.entries.length === 0 ? '{}' : `{ ${n.entries.length} keys }`;
  if (n.t === 'arr') return n.items.length === 0 ? '[]' : `[ ${n.items.length} items ]`;
  const raw = n.raw;
  return raw.length > max ? `${raw.slice(0, max - 1)}…` : raw;
}

/** A part of a path in a JSON value: a key or an index. */
export type PathPart = string | number;

/** The node at a path. "length" of an array or a string is its length. */
export function nodeAt(root: JsonNode, path: readonly PathPart[]): JsonNode | undefined {
  let n: JsonNode | undefined = root;
  for (const p of path) {
    if (!n) return undefined;
    if (n.t === 'obj') {
      const key = String(p);
      const hit: [string, JsonNode] | undefined = n.entries.find(([k]) => k === key);
      if (hit) n = hit[1];
      else return undefined;
    } else if (n.t === 'arr') {
      if (p === 'length') return { t: 'num', raw: String(n.items.length), value: n.items.length };
      const i = typeof p === 'number' ? p : /^\d+$/.test(p) ? Number(p) : -1;
      n = i >= 0 ? n.items[i] : undefined;
    } else if (n.t === 'str' && p === 'length') {
      return { t: 'num', raw: String(n.value.length), value: n.value.length };
    } else return undefined;
  }
  return n;
}

/** The entries of an object by key (the first entry of a key wins, as nodeAt reads it). */
function indexOf(entries: ReadonlyArray<[string, JsonNode]>): Map<string, JsonNode> {
  const m = new Map<string, JsonNode>();
  for (const [k, v] of entries) if (!m.has(k)) m.set(k, v);
  return m;
}

/** Two values are the same: numbers by their value, strings by their text, containers part by part. */
export function sameNode(a: JsonNode, b: JsonNode): boolean {
  if (a.t !== b.t) return false;
  if (a.t === 'num' && b.t === 'num') return a.value === b.value;
  if (a.t === 'str' && b.t === 'str') return a.value === b.value;
  if (a.t === 'lit' && b.t === 'lit') return a.raw === b.raw;
  if (a.t === 'arr' && b.t === 'arr')
    return (
      a.items.length === b.items.length &&
      a.items.every((x, i) => sameNode(x, b.items[i] as JsonNode))
    );
  if (a.t === 'obj' && b.t === 'obj') {
    if (a.entries.length !== b.entries.length) return false;
    const by = indexOf(b.entries);
    return a.entries.every(([k, v]) => {
      const o = by.get(k);
      return o !== undefined && sameNode(v, o);
    });
  }
  return false;
}

/** The number of values in a JSON value (each container and each scalar), up to a limit (+1). */
export function nodeCount(root: JsonNode, limit = Number.POSITIVE_INFINITY): number {
  let n = 0;
  const stack: JsonNode[] = [root];
  while (stack.length > 0 && n <= limit) {
    const x = stack.pop() as JsonNode;
    n++;
    if (x.t === 'obj') for (const [, v] of x.entries) stack.push(v);
    else if (x.t === 'arr') for (const v of x.items) stack.push(v);
  }
  return n;
}

// ---- The lines of an answer -------------------------------------------------------------------

export type TokenKind = 'key' | 'str' | 'num' | 'lit' | 'p' | 'fold' | 'was' | 'now' | 'tag';
export interface Token {
  k: TokenKind;
  text: string;
}

export interface JsonLine {
  /** The path of the line, as a key for its fold and for React. */
  id: string;
  depth: number;
  /** A container that opens here ("open"), a folded one ("closed"), or none. */
  caret: 'open' | 'closed' | null;
  /** The path of the container that the caret folds. */
  fold: string | null;
  tokens: Token[];
  /** What changed since the last answer. */
  mark: 'add' | 'chg' | 'gone' | null;
}

/** The marks of a difference by path (the id of a line): new, changed (with the value before), gone. */
export interface DiffMarks {
  add: Set<string>;
  chg: Map<string, string>;
  /** The entries that are gone, under the path of their container. */
  gone: Map<string, Array<[string, JsonNode]>>;
  counts: { added: number; changed: number; gone: number };
  /** The path of each mark and of each container above it: these lines stay open. */
  touched: Set<string>;
}

export interface LinesOptions {
  /** The folds that the person opened or closed: path → open. */
  folds?: ReadonlyMap<string, boolean>;
  /** Fold the lists of the first level too (the room keeps its pages short). */
  compact?: boolean;
  /** The marks of a difference: the paths of the changes stay open. */
  diff?: DiffMarks | null;
  /** The longest line of a container on one line. */
  inlineMax?: number;
}

const idOf = (path: readonly PathPart[]) => (path.length === 0 ? '$' : `$.${path.join('.')}`);
/** The id of a part under a container: idOf([...path, part]) from the id of the path. */
const childId = (id: string, part: PathPart) => `${id}.${part}`;

function scalarToken(n: JsonNode): Token {
  if (n.t === 'str') return { k: 'str', text: n.raw };
  if (n.t === 'num') return { k: 'num', text: n.raw };
  if (n.t === 'lit') return { k: 'lit', text: n.raw };
  return { k: 'p', text: '' };
}

/** A container on one line: { "sku": "TEA-114", "qty": 2 }, or null when it does not fit. */
function inlineTokens(n: JsonNode, max: number): Token[] | null {
  const out: Token[] = [];
  let len = 0;
  const push = (t: Token) => {
    out.push(t);
    len += t.text.length;
  };
  const walk = (x: JsonNode): boolean => {
    if (len > max) return false;
    if (x.t === 'obj') {
      if (x.entries.length === 0) {
        push({ k: 'p', text: '{}' });
        return true;
      }
      push({ k: 'p', text: '{ ' });
      for (const [i, [k, v]] of x.entries.entries()) {
        push({ k: 'key', text: JSON.stringify(k) });
        push({ k: 'p', text: ': ' });
        if (!walk(v)) return false;
        if (i < x.entries.length - 1) push({ k: 'p', text: ', ' });
      }
      push({ k: 'p', text: ' }' });
      return true;
    }
    if (x.t === 'arr') {
      if (x.items.length === 0) {
        push({ k: 'p', text: '[]' });
        return true;
      }
      push({ k: 'p', text: '[ ' });
      for (const [i, v] of x.items.entries()) {
        if (!walk(v)) return false;
        if (i < x.items.length - 1) push({ k: 'p', text: ', ' });
      }
      push({ k: 'p', text: ' ]' });
      return true;
    }
    push(scalarToken(x));
    return true;
  };
  return walk(n) && len <= max ? out : null;
}

/** True when a difference touches a path or the paths under it. */
function touches(diff: DiffMarks | null | undefined, id: string): boolean {
  return diff ? diff.touched.has(id) : false;
}

/**
 * The lines of a JSON answer, as the page shows them. The top level is open;
 * an object of the first level with more than two keys is folded, a list of
 * the first level is open with each item on one line when it fits. Deeper
 * containers are folded unless they fit on one line. The folds that the
 * person chose win; the paths of a difference stay open.
 */
export function jsonLines(root: JsonNode, opts: LinesOptions = {}): JsonLine[] {
  const out: JsonLine[] = [];
  const max = opts.inlineMax ?? 84;
  const diff = opts.diff ?? null;

  const isOpen = (n: JsonNode, path: readonly PathPart[], id: string): boolean => {
    const chosen = opts.folds?.get(id);
    if (chosen !== undefined) return chosen;
    if (touches(diff, id)) return true;
    const depth = path.length;
    if (depth === 0) return true;
    if (depth === 1) {
      if (n.t === 'arr') return !opts.compact;
      return n.t === 'obj' && n.entries.length <= 2;
    }
    return false;
  };

  const emit = (
    n: JsonNode,
    path: PathPart[],
    depth: number,
    lead: Token[],
    trail: string,
    mark: JsonLine['mark'],
  ) => {
    const id = idOf(path);
    const m: JsonLine['mark'] =
      mark ?? (diff?.add.has(id) ? 'add' : diff?.chg.has(id) ? 'chg' : null);
    const container = n.t === 'obj' || n.t === 'arr';
    if (!container) {
      const tokens = [...lead];
      if (m === 'chg' && diff?.chg.has(id)) {
        tokens.push({ k: 'was', text: diff.chg.get(id) as string });
        tokens.push({ k: 'now', text: scalarToken(n).text });
      } else tokens.push(scalarToken(n));
      if (trail) tokens.push({ k: 'p', text: trail });
      if (m === 'add') tokens.push({ k: 'tag', text: 'new' });
      out.push({ id, depth, caret: null, fold: null, tokens, mark: m });
      return;
    }
    const empty = n.t === 'obj' ? n.entries.length === 0 : n.items.length === 0;
    if (empty) {
      out.push({
        id,
        depth,
        caret: null,
        fold: null,
        tokens: [
          ...lead,
          { k: 'p', text: n.t === 'obj' ? '{}' : '[]' },
          ...(trail ? [{ k: 'p' as const, text: trail }] : []),
        ],
        mark: m,
      });
      return;
    }
    const chosen = opts.folds?.get(id);
    // A small container of a deeper level stays on one line, and so does an item of a list.
    const item = typeof path[path.length - 1] === 'number';
    if ((path.length >= 2 || item) && chosen === undefined && !touches(diff, id)) {
      const inline = inlineTokens(n, max - depth * 2 - lead.reduce((a, t) => a + t.text.length, 0));
      if (inline) {
        out.push({
          id,
          depth,
          caret: null,
          fold: null,
          tokens: [
            ...lead,
            ...inline,
            ...(trail ? [{ k: 'p' as const, text: trail }] : []),
            ...(m === 'add' ? [{ k: 'tag' as const, text: 'new' }] : []),
          ],
          mark: m,
        });
        return;
      }
    }
    if (!isOpen(n, path, id)) {
      out.push({
        id,
        depth,
        caret: 'closed',
        fold: id,
        tokens: [
          ...lead,
          { k: 'fold', text: shortText(n) },
          ...(trail ? [{ k: 'p' as const, text: trail }] : []),
          ...(m === 'add' ? [{ k: 'tag' as const, text: 'new' }] : []),
        ],
        mark: m,
      });
      return;
    }
    out.push({
      id,
      depth,
      caret: 'open',
      fold: id,
      tokens: [
        ...lead,
        { k: 'p', text: n.t === 'obj' ? '{' : '[' },
        ...(m === 'add' ? [{ k: 'tag' as const, text: 'new' }] : []),
      ],
      mark: m,
    });
    if (n.t === 'obj') {
      const gone = diff?.gone.get(id) ?? [];
      n.entries.forEach(([k, v], i) => {
        const last = i === n.entries.length - 1 && gone.length === 0;
        emit(
          v,
          [...path, k],
          depth + 1,
          [
            { k: 'key', text: JSON.stringify(k) },
            { k: 'p', text: ': ' },
          ],
          last ? '' : ',',
          null,
        );
      });
      gone.forEach(([k, v], i) => {
        out.push({
          id: `${idOf([...path, k])}~gone`,
          depth: depth + 1,
          caret: null,
          fold: null,
          tokens: [
            { k: 'was', text: `${JSON.stringify(k)}: ${shortText(v)}` },
            ...(i < gone.length - 1 ? [{ k: 'p' as const, text: ',' }] : []),
          ],
          mark: 'gone',
        });
      });
    } else {
      const gone = diff?.gone.get(id) ?? [];
      n.items.forEach((v, i) => {
        const last = i === n.items.length - 1 && gone.length === 0;
        emit(v, [...path, i], depth + 1, [], last ? '' : ',', null);
      });
      gone.forEach(([k, v], i) => {
        out.push({
          id: `${idOf([...path, k])}~gone`,
          depth: depth + 1,
          caret: null,
          fold: null,
          tokens: [
            { k: 'was', text: shortText(v) },
            ...(i < gone.length - 1 ? [{ k: 'p' as const, text: ',' }] : []),
          ],
          mark: 'gone',
        });
      });
    }
    out.push({
      id: `${id}~end`,
      depth,
      caret: null,
      fold: null,
      tokens: [
        { k: 'p', text: n.t === 'obj' ? '}' : ']' },
        ...(trail ? [{ k: 'p' as const, text: trail }] : []),
      ],
      mark: null,
    });
  };

  emit(root, [], 0, [], '', null);
  return out;
}

/**
 * The difference of two answers: the paths that are new, changed (with the
 * text before) and gone. The entries of an object are found by their key in
 * a map, so a large answer takes a time in line with its size.
 */
export function jsonDiff(before: JsonNode, now: JsonNode): DiffMarks {
  const marks: DiffMarks = {
    add: new Set(),
    chg: new Map(),
    gone: new Map(),
    counts: { added: 0, changed: 0, gone: 0 },
    touched: new Set(),
  };
  /** The ids of the containers above the part in hand, the root first. */
  const above: string[] = [];
  /** A mark at an id: the id and each container above it stay open. */
  const touch = (id: string) => {
    marks.touched.add(id);
    for (let i = above.length - 1; i >= 0; i--) {
      const up = above[i] as string;
      if (marks.touched.has(up)) break;
      marks.touched.add(up);
    }
  };
  const walk = (a: JsonNode, b: JsonNode, id: string) => {
    if (a.t === 'obj' && b.t === 'obj') {
      above.push(id);
      const was = indexOf(a.entries);
      const keys = new Set<string>();
      for (const [k, v] of b.entries) {
        if (keys.has(k)) continue;
        keys.add(k);
        const o = was.get(k);
        if (o === undefined) {
          const cid = childId(id, k);
          marks.add.add(cid);
          marks.counts.added++;
          touch(cid);
        } else walk(o, v, childId(id, k));
      }
      above.pop();
      const gone: Array<[string, JsonNode]> = [];
      for (const [k, v] of was) if (!keys.has(k)) gone.push([k, v]);
      if (gone.length > 0) {
        marks.gone.set(id, gone);
        marks.counts.gone += gone.length;
        touch(id);
      }
      return;
    }
    if (a.t === 'arr' && b.t === 'arr') {
      above.push(id);
      b.items.forEach((v, i) => {
        const o = a.items[i];
        if (o === undefined) {
          const cid = childId(id, i);
          marks.add.add(cid);
          marks.counts.added++;
          touch(cid);
        } else walk(o, v, childId(id, i));
      });
      above.pop();
      if (a.items.length > b.items.length) {
        const count = a.items.length - b.items.length;
        marks.gone.set(
          id,
          a.items.slice(b.items.length).map((v, j) => [String(b.items.length + j), v]),
        );
        marks.counts.gone += count;
        touch(id);
      }
      return;
    }
    if (!sameNode(a, b)) {
      marks.chg.set(id, shortText(a, 40));
      marks.counts.changed++;
      touch(id);
    }
  };
  walk(before, now, '$');
  return marks;
}

/** True when a difference has no change. */
export function noChange(d: DiffMarks): boolean {
  return d.counts.added === 0 && d.counts.changed === 0 && d.counts.gone === 0;
}
