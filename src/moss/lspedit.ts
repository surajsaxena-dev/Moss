/**
 * What the language servers answer for rename, signature help and the call
 * hierarchy, as small plain values. The functions are pure, so the tests
 * need no browser.
 */
import type { Text } from '@codemirror/state';
import { hoverText, isRepoPath, offsetOf, type Range } from './convert.ts';

const WORD = /[\p{L}\p{N}_$]/u;

/** The word around an offset, or null when the caret is not in a word. */
export function wordAround(
  doc: Text,
  pos: number,
): { from: number; to: number; text: string } | null {
  const line = doc.lineAt(Math.max(0, Math.min(pos, doc.length)));
  const text = line.text;
  let a = Math.max(0, Math.min(pos - line.from, text.length));
  let b = a;
  while (a > 0 && WORD.test(text.charAt(a - 1))) a--;
  while (b < text.length && WORD.test(text.charAt(b))) b++;
  if (a === b) return null;
  return { from: line.from + a, to: line.from + b, text: text.slice(a, b) };
}

function isPosition(v: unknown): v is { line: number; character: number } {
  const p = v as { line?: unknown; character?: unknown } | null;
  return !!p && typeof p.line === 'number' && typeof p.character === 'number';
}

function isRange(v: unknown): v is Range {
  const r = v as { start?: unknown; end?: unknown } | null;
  return !!r && isPosition(r.start) && isPosition(r.end);
}

export interface RenameTarget {
  from: number;
  to: number;
  /** The name now: the text of the range, or the placeholder that the server gave. */
  text: string;
}

/**
 * The name to rename, from the answer of "textDocument/prepareRename": a range, a range with a
 * placeholder, "use the word" (`defaultBehavior`), or null when nothing can be renamed here.
 */
export function renameTarget(result: unknown, doc: Text, pos: number): RenameTarget | null {
  if (result === null || result === undefined || typeof result !== 'object') return null;
  const r = result as Record<string, unknown>;
  if (r.defaultBehavior === true) return wordAround(doc, pos);
  const range = isRange(r.range) ? r.range : isRange(result) ? result : null;
  if (!range) return null;
  const from = offsetOf(doc, range.start);
  const to = offsetOf(doc, range.end);
  if (to <= from || to - from > 200) return null;
  const text =
    typeof r.placeholder === 'string' && r.placeholder.trim()
      ? r.placeholder
      : doc.sliceString(from, to);
  return { from, to, text };
}

/** The name that a user may type: one line, no spaces at the ends, a sane length. */
export function cleanName(value: string): string {
  return value
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, 200);
}

export interface SignatureView {
  label: string;
  /** The range of each parameter in the label (null when the label does not show it). */
  params: Array<[number, number] | null>;
  /** The parameter of the caret, or null. */
  active: number | null;
  doc: string | null;
  paramDoc: string | null;
  /** The number of the signature (0-based) and how many there are (an overload has more than one). */
  index: number;
  count: number;
}

interface RawSignature {
  label?: unknown;
  documentation?: unknown;
  parameters?: unknown;
  activeParameter?: unknown;
}

/** The signature to show, from the answer of "textDocument/signatureHelp". */
export function signatureView(help: unknown): SignatureView | null {
  const h = help as {
    signatures?: unknown;
    activeSignature?: unknown;
    activeParameter?: unknown;
  } | null;
  if (!h || !Array.isArray(h.signatures) || h.signatures.length === 0) return null;
  const count = h.signatures.length;
  const index =
    typeof h.activeSignature === 'number' && h.activeSignature >= 0 && h.activeSignature < count
      ? Math.floor(h.activeSignature)
      : 0;
  const sig = h.signatures[index] as RawSignature | null;
  if (!sig || typeof sig.label !== 'string' || !sig.label) return null;
  const label = sig.label.slice(0, 400);
  const rawParams = Array.isArray(sig.parameters) ? (sig.parameters as unknown[]) : [];
  const params: Array<[number, number] | null> = [];
  let cursor = 0;
  for (const p of rawParams.slice(0, 40)) {
    const pl = (p as { label?: unknown } | null)?.label;
    let range: [number, number] | null = null;
    if (typeof pl === 'string' && pl) {
      const at = label.indexOf(pl, cursor);
      if (at >= 0) {
        range = [at, at + pl.length];
        cursor = at + pl.length;
      }
    } else if (
      Array.isArray(pl) &&
      typeof pl[0] === 'number' &&
      typeof pl[1] === 'number' &&
      pl[0] >= 0 &&
      pl[1] > pl[0] &&
      pl[1] <= label.length
    ) {
      range = [pl[0], pl[1]];
      cursor = pl[1];
    }
    params.push(range);
  }
  // The signature may name its own active parameter; "null" there means that none is active.
  const wanted =
    'activeParameter' in sig &&
    (sig.activeParameter === null || typeof sig.activeParameter === 'number')
      ? sig.activeParameter
      : h.activeParameter;
  const active =
    typeof wanted === 'number' && wanted >= 0 && wanted < params.length ? Math.floor(wanted) : null;
  const doc = hoverText(sig.documentation);
  const activeRaw = active === null ? null : (rawParams[active] as { documentation?: unknown });
  const paramDoc = activeRaw ? hoverText(activeRaw.documentation) : null;
  return {
    label,
    params,
    active,
    doc: doc ? doc.slice(0, 500) : null,
    paramDoc: paramDoc ? paramDoc.slice(0, 300) : null,
    index,
    count,
  };
}

/** The pieces of a label for display: the text, and whether a piece is the active parameter. */
export function signatureParts(view: SignatureView): Array<{ text: string; active: boolean }> {
  const range = view.active === null ? null : view.params[view.active];
  if (!range) return [{ text: view.label, active: false }];
  const [a, b] = range;
  return [
    { text: view.label.slice(0, a), active: false },
    { text: view.label.slice(a, b), active: true },
    { text: view.label.slice(b), active: false },
  ].filter((p) => p.text.length > 0);
}

const KINDS: Record<number, string> = {
  2: 'Module',
  3: 'Namespace',
  5: 'Class',
  6: 'Method',
  7: 'Property',
  8: 'Field',
  9: 'Constructor',
  10: 'Enum',
  11: 'Interface',
  12: 'Function',
  13: 'Variable',
  14: 'Constant',
  22: 'Enum member',
  23: 'Struct',
};

/** The word for a symbol kind of the protocol. */
export function kindWord(kind: number | null): string {
  return (kind !== null && KINDS[kind]) || 'Symbol';
}

export interface CallEntry {
  name: string;
  detail: string | null;
  kind: number | null;
  /** The file in the repo, or null. */
  path: string | null;
  /** A place outside the repo. */
  external: string | null;
  line: number;
  character: number;
  /** The item as the server gave it: it goes back with the next request. */
  raw: Record<string, unknown>;
}

/** One item of the call hierarchy ("CallHierarchyItem") with its place. */
export function callEntry(item: unknown): CallEntry | null {
  const r = item as Record<string, unknown> | null;
  if (!r || typeof r !== 'object' || typeof r.name !== 'string' || !r.name) return null;
  const range = isRange(r.selectionRange) ? r.selectionRange : isRange(r.range) ? r.range : null;
  return {
    name: r.name.slice(0, 200),
    detail: typeof r.detail === 'string' && r.detail ? r.detail.slice(0, 200) : null,
    kind: typeof r.kind === 'number' ? r.kind : null,
    path: isRepoPath(r.path) ? r.path : null,
    external: typeof r.external === 'string' ? r.external : null,
    line: range?.start.line ?? 0,
    character: range?.start.character ?? 0,
    raw: r,
  };
}

/** The first item of "textDocument/prepareCallHierarchy". */
export function callRoot(result: unknown): CallEntry | null {
  return Array.isArray(result) ? callEntry(result[0]) : null;
}

/** The items of "callHierarchy/incomingCalls" (the callers) or "callHierarchy/outgoingCalls" (the callees). */
export function callEntries(result: unknown, direction: 'in' | 'out'): CallEntry[] {
  if (!Array.isArray(result)) return [];
  const out: CallEntry[] = [];
  for (const raw of result.slice(0, 200)) {
    const c = raw as { from?: unknown; to?: unknown } | null;
    const entry = callEntry(direction === 'in' ? c?.from : c?.to);
    if (entry) out.push(entry);
  }
  return out;
}
