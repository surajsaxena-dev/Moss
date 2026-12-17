/**
 * What is like an answer, and what a search of the web may get.
 *
 * - likeness: how near two answers are by their fields (the names and the
 *   types, never the values). It also compares the records of a list, so a
 *   list of orders is near one order.
 * - webText, searchUrl: a text for a search in the browser of the Mac. A
 *   masked secret never goes into a search.
 * - pictureAt, picturesOf, pictureSearchUrl: the pictures of an answer, by
 *   their address. Only a picture that the web can open has similar pictures
 *   there: an address of this Mac, of a private network, or with a key in it
 *   does not go out.
 *
 * All functions here are pure: none of them opens a page or sends a request.
 */
import { SECRET_HEADER } from './curl.ts';
import type { JsonNode } from './json.ts';
import { rowsOf } from './shape.ts';

/** The most values that one answer gives to the comparison. */
const MAX_NODES = 20_000;
/** The most items that count of each list. */
const MAX_ITEMS = 50;

/** The fields of a value: "data[].amount" → "num". The type of a null stays open ("any"). */
export function fieldsOf(root: JsonNode): Map<string, string> {
  const out = new Map<string, string>();
  let left = MAX_NODES;
  const put = (path: string, type: string) => {
    const was = out.get(path);
    if (was === undefined || was === 'any') out.set(path, type);
  };
  const walk = (n: JsonNode, path: string) => {
    if (left-- <= 0) return;
    if (n.t === 'obj') {
      for (const [k, v] of n.entries) {
        const at = path ? `${path}.${k}` : k;
        put(
          at,
          v.t === 'lit' ? (v.raw === 'null' ? 'any' : 'yes or no') : v.t === 'str' ? 'text' : v.t,
        );
        walk(v, at);
      }
    } else if (n.t === 'arr') for (const i of n.items.slice(0, MAX_ITEMS)) walk(i, `${path}[]`);
  };
  walk(root, '');
  return out;
}

/** The fields of the records of an answer: of the items of its first list, or of the answer itself. */
function recordsOf(root: JsonNode, all: Map<string, string>): Map<string, string> {
  const table = rowsOf(root, '');
  if (!table) return all;
  const start = `${table.path.replace(/^\./, '')}[].`;
  const out = new Map<string, string>();
  for (const [k, t] of all) if (k.startsWith(start)) out.set(k.slice(start.length), t);
  return out;
}

export interface Likeness {
  /** From 0 (nothing in common) to 1 (the same fields). */
  score: number;
  /** The fields that only the first one has, and that only the other one has. */
  gone: string[];
  added: string[];
}

function near(a: Map<string, string>, b: Map<string, string>): Likeness {
  let same = 0;
  let shared = 0;
  const gone: string[] = [];
  for (const [k, t] of a) {
    const o = b.get(k);
    if (o === undefined) {
      gone.push(k);
      continue;
    }
    shared++;
    same += o === t || o === 'any' || t === 'any' ? 1 : 0.5;
  }
  const added = [...b.keys()].filter((k) => !a.has(k));
  const all = a.size + added.length;
  // One field in common ("id", "ok") says nothing.
  return { score: shared < 2 || all === 0 ? 0 : same / all, gone, added };
}

/** How near two answers are by their fields: as a whole, or by their records. */
export function likeness(a: JsonNode, b: JsonNode): Likeness {
  const whole = [fieldsOf(a), fieldsOf(b)] as const;
  const best = near(whole[0], whole[1]);
  const records = near(recordsOf(a, whole[0]), recordsOf(b, whole[1]));
  return records.score > best.score ? records : best;
}

/** Answers with this share of the same fields show as similar. */
export const LIKE = 0.5;

// ---- The web -------------------------------------------------------------------------------------------

const MAX_QUERY = 200;

/** A secret of the vault as Enigma shows it in an answer, or as its name. */
const MASKED = /•{3,}|\{\{\s*secret\s*:/i;

/** A long word of letters and digits: a key or a token, or an id that says nothing to the web. */
const KEY_LIKE =
  /(^|[\s"':=])(?=[\w.~+/-]*\d)(?=[\w.~+/-]*[a-z])[\w.~+/-]{24,}={0,2}(?=$|[\s"',;])/i;

/**
 * A text for a search of the web: one line, not too long. Null when it is
 * empty, or when it holds something that stays on this Mac: a masked secret,
 * a word that looks like a key, or an address with a key or of a private network.
 */
export function webText(text: string): string | null {
  if (MASKED.test(text)) return null;
  const line = text.replace(/\s+/g, ' ').trim();
  if (!line) return null;
  const addresses = /\bhttps?:\/\/[^\s"'<>]+/gi;
  if ((line.match(addresses) ?? []).some((a) => !pictureForWeb(a).ok)) return null;
  if (KEY_LIKE.test(line.replace(addresses, ' '))) return null;
  return line.length > MAX_QUERY ? line.slice(0, MAX_QUERY).trim() : line;
}

/** The words for a search of the value of a field: none for a field like "access_token" or "password". */
export const valueForWeb = (field: string, value: string): string | null =>
  SECRET_HEADER.test(field) || value.trim().length < 3 ? null : webText(value);

export const searchUrl = (text: string) =>
  `https://www.google.com/search?q=${encodeURIComponent(text)}`;

/** The page of pictures that look like the picture at an address. */
export const pictureSearchUrl = (address: string) =>
  `https://lens.google.com/uploadbyurl?url=${encodeURIComponent(address)}`;

const PICTURE = /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i;

/** An address that only this Mac or its network can open. */
function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (h.includes(':')) return h === '::1' || h === '::' || /^(f[cde]|::ffff:)/.test(h);
  const ip = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(h);
  if (ip) {
    const [a, b] = [Number(ip[1]), Number(ip[2])];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b < 128) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b < 32) ||
      (a === 192 && b === 168)
    );
  }
  // A name with no dot, and the names that no public DNS has.
  return !h.includes('.') || /\.(local|localhost|internal|test|lan|home|corp|intranet)$/.test(h);
}

/** A key or a signature in an address: it opens the picture for whoever has it. */
const KEYED =
  /[?&](x-amz-|x-goog-|sig=|[^=&]*(signature|token|key|auth|secret|passw|session)[^=&]*=)/i;

export type PictureAddress =
  | { ok: true; url: string }
  /** Why it does not go to a search of the web, in plain words. */
  | { ok: false; why: string };

/** The address of a picture for a search of the web, or why it stays here. */
export function pictureForWeb(address: string): PictureAddress {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return { ok: false, why: 'This picture has no address on the web.' };
  }
  if (!/^https?:$/.test(url.protocol))
    return { ok: false, why: 'This picture has no address on the web.' };
  if (url.username || url.password || MASKED.test(address) || KEYED.test(url.search))
    return { ok: false, why: 'The address of this picture holds a key, so it stays on this Mac.' };
  if (isPrivateHost(url.hostname))
    return { ok: false, why: `Only your network can open ${url.host}, so the web cannot see it.` };
  return { ok: true, url: url.href };
}

/** True for a text that is the address of a picture. */
export function isPictureUrl(text: string): boolean {
  if (!/^https?:\/\/\S+$/i.test(text)) return false;
  try {
    return PICTURE.test(new URL(text).pathname);
  } catch {
    return false;
  }
}

/** The addresses of the pictures in a JSON answer, each one once, in their order. */
export function picturesOf(root: JsonNode, max = 12): string[] {
  const out = new Set<string>();
  let left = MAX_NODES;
  const walk = (n: JsonNode) => {
    if (left-- <= 0 || out.size >= max) return;
    if (n.t === 'str') {
      if (isPictureUrl(n.value)) out.add(n.value);
    } else if (n.t === 'obj') for (const [, v] of n.entries) walk(v);
    else if (n.t === 'arr') for (const i of n.items) walk(i);
  };
  walk(root);
  return [...out];
}

/** The words of an error answer: its message, or its first line of text. Null when it says nothing. */
export function errorWords(root: JsonNode | null, body: string | undefined): string | null {
  const text = (n: JsonNode | undefined) => (n?.t === 'str' && n.value.trim() ? n.value : null);
  const read = (n: JsonNode, deep: number): string | null => {
    if (n.t === 'arr') return n.items[0] && deep < 3 ? read(n.items[0], deep + 1) : null;
    if (n.t !== 'obj') return deep > 0 ? text(n) : null;
    const of = (k: string) => n.entries.find(([name]) => name.toLowerCase() === k)?.[1];
    for (const k of ['message', 'error_description', 'detail', 'title', 'reason', 'msg']) {
      const t = text(of(k));
      if (t) return t;
    }
    for (const k of ['error', 'errors']) {
      const v = of(k);
      if (v && deep < 3) {
        const t = text(v) ?? read(v, deep + 1);
        if (t) return t;
      }
    }
    return null;
  };
  if (root) return read(root, 0);
  const line = body && !/^\s*</.test(body) ? body.trim().split('\n')[0]?.trim() : '';
  return line || null;
}
