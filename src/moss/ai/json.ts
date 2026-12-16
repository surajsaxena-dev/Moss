/**
 * JSON in a reply: indented and colored, and no value changes.
 *
 * The text is read as tokens, and each token keeps its own text: a number stays "1E+3" or
 * "12345678901234567890", a string keeps its escapes, a repeated key stays. Only the white space
 * between the tokens is made again. So a copy of the result parses to the same value as the
 * original, with no round trip through `JSON.parse` (which would round a large number).
 */

export type JsonKind = 'key' | 'string' | 'number' | 'literal' | 'punct' | 'space';

export interface JsonToken {
  kind: JsonKind;
  text: string;
}

interface Tok {
  kind: 'string' | 'number' | 'literal' | 'punct';
  text: string;
}

const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/** The tokens of the text, or null at the first thing that is not JSON. `partial` allows an open string. */
function lex(text: string, partial: boolean): Tok[] | null {
  const out: Tok[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text.charAt(i);
    if (c === ' ' || c === '\n' || c === '\r' || c === '\t') {
      i++;
    } else if ('{}[]:,'.includes(c)) {
      out.push({ kind: 'punct', text: c });
      i++;
    } else if (c === '"') {
      let j = i + 1;
      while (j < text.length && text.charAt(j) !== '"') {
        const ch = text.charAt(j);
        // A raw line break is not allowed inside a string.
        if (ch === '\n' || ch === '\r') return null;
        j += ch === '\\' ? 2 : 1;
      }
      if (j >= text.length) {
        if (!partial) return null;
        out.push({ kind: 'string', text: text.slice(i) });
        break;
      }
      out.push({ kind: 'string', text: text.slice(i, j + 1) });
      i = j + 1;
    } else {
      let j = i;
      while (j < text.length && !' \n\r\t{}[]:,"'.includes(text.charAt(j))) j++;
      const word = text.slice(i, j);
      if (word === 'true' || word === 'false' || word === 'null')
        out.push({ kind: 'literal', text: word });
      else if (NUMBER.test(word)) out.push({ kind: 'number', text: word });
      // A number that is cut at the end of a partial text ("12." or "1e") waits for its rest.
      else if (partial && j >= text.length && /^-?\d[\d.eE+-]*$/.test(word))
        out.push({ kind: 'number', text: word });
      else return null;
      i = j;
    }
  }
  return out;
}

type Node =
  | { t: 'val'; tok: Tok }
  | { t: 'arr'; items: Node[]; closed: boolean }
  | { t: 'obj'; items: Array<{ key: Tok; value: Node | null }>; closed: boolean };

/** A tree from the tokens, or null when they are not one JSON value. `partial` allows a text that stops. */
function parse(toks: Tok[], partial: boolean): Node | null {
  let at = 0;
  const peek = () => toks[at];
  const punct = (c: string) => {
    const t = peek();
    return t?.kind === 'punct' && t.text === c;
  };
  const fail = Symbol('not json');
  const value = (): Node | null => {
    const t = peek();
    if (!t) {
      if (partial) return null;
      throw fail;
    }
    if (t.kind === 'punct') {
      if (t.text === '[') {
        at++;
        const items: Node[] = [];
        if (punct(']')) {
          at++;
          return { t: 'arr', items, closed: true };
        }
        for (;;) {
          const v = value();
          if (v) items.push(v);
          if (at >= toks.length) {
            if (partial) return { t: 'arr', items, closed: false };
            throw fail;
          }
          if (punct(',')) {
            at++;
            continue;
          }
          if (punct(']')) {
            at++;
            return { t: 'arr', items, closed: true };
          }
          throw fail;
        }
      }
      if (t.text === '{') {
        at++;
        const items: Array<{ key: Tok; value: Node | null }> = [];
        if (punct('}')) {
          at++;
          return { t: 'obj', items, closed: true };
        }
        for (;;) {
          const key = peek();
          if (!key) {
            if (partial) return { t: 'obj', items, closed: false };
            throw fail;
          }
          if (key.kind !== 'string') throw fail;
          at++;
          if (at >= toks.length) {
            if (partial) {
              items.push({ key, value: null });
              return { t: 'obj', items, closed: false };
            }
            throw fail;
          }
          if (!punct(':')) throw fail;
          at++;
          items.push({ key, value: value() });
          if (at >= toks.length) {
            if (partial) return { t: 'obj', items, closed: false };
            throw fail;
          }
          if (punct(',')) {
            at++;
            continue;
          }
          if (punct('}')) {
            at++;
            return { t: 'obj', items, closed: true };
          }
          throw fail;
        }
      }
      throw fail;
    }
    at++;
    return { t: 'val', tok: t };
  };
  try {
    const root = value();
    if (root === null || at < toks.length) return null;
    return root;
  } catch (e) {
    if (e === fail) return null;
    throw e;
  }
}

/** Arrays of plain values that fit on one line stay on one line. */
const INLINE_MAX = 72;

const inlineWidth = (items: Node[]): number =>
  items.reduce((n, v) => n + (v.t === 'val' ? v.tok.text.length : 1e9) + 2, 0);

function emit(node: Node, depth: number, out: JsonToken[]): void {
  const pad = (n: number) => ({ kind: 'space', text: `\n${'  '.repeat(n)}` }) as const;
  const punct = (text: string) => out.push({ kind: 'punct', text });
  if (node.t === 'val') {
    out.push({ kind: node.tok.kind, text: node.tok.text });
    return;
  }
  if (node.t === 'arr') {
    punct('[');
    const flat = node.closed && inlineWidth(node.items) <= INLINE_MAX;
    node.items.forEach((item, i) => {
      if (i > 0) punct(',');
      out.push(flat ? { kind: 'space', text: i > 0 ? ' ' : '' } : pad(depth + 1));
      emit(item, depth + 1, out);
    });
    if (node.closed) {
      if (node.items.length > 0 && !flat) out.push(pad(depth));
      punct(']');
    }
    return;
  }
  punct('{');
  node.items.forEach((item, i) => {
    if (i > 0) punct(',');
    out.push(pad(depth + 1));
    out.push({ kind: 'key', text: item.key.text });
    punct(':');
    if (item.value) {
      out.push({ kind: 'space', text: ' ' });
      emit(item.value, depth + 1, out);
    }
  });
  if (node.closed) {
    if (node.items.length > 0) out.push(pad(depth));
    punct('}');
  }
}

/**
 * The tokens of the text as indented JSON, or null when the text is not JSON. With `partial`, a
 * text that stops in the middle (a reply that is still coming) is indented as far as it goes.
 */
export function formatJson(text: string, partial = false): JsonToken[] | null {
  const toks = lex(text, partial);
  if (!toks || toks.length === 0) return null;
  const tree = parse(toks, partial);
  if (!tree) return null;
  const out: JsonToken[] = [];
  emit(tree, 0, out);
  return out;
}

/** The text of the tokens. */
export const jsonText = (tokens: readonly JsonToken[]): string =>
  tokens.map((t) => t.text).join('');

/** True when the whole text is one JSON object or array (not a lone number or word). */
export function isJsonDocument(text: string): boolean {
  const t = text.trim();
  return (t.startsWith('{') || t.startsWith('[')) && formatJson(t) !== null;
}
