/**
 * One answer from two: what the language server of Moss says about a place, and what your extensions say.
 *
 * Both can know the same thing (the extension of a language brings a server of its own), so the same
 * place, the same fix and the same words count once. An item of an extension keeps the mark `ext`: a
 * later question about it goes to the extensions.
 */

type Obj = Record<string, unknown>;

const listOf = (v: unknown): unknown[] => (Array.isArray(v) ? v : v ? [v] : []);

const itemsOf = (v: unknown): Obj[] =>
  (Array.isArray(v) ? v : ((v as { items?: unknown[] } | null)?.items ?? [])) as Obj[];

/** The items of an extension, with the mark of where they came from. */
const marked = (list: readonly Obj[]): Obj[] => list.map((x) => ({ ...x, ext: true }));

/** True for an item that an extension gave. */
export const isFromExt = (item: unknown): boolean =>
  (item as { ext?: unknown } | null)?.ext === true;

/** An answer about an item of an extension: the items in it are of the extension too. */
export function fromExt(v: unknown): unknown {
  if (!v || typeof v !== 'object') return v;
  if (!Array.isArray(v)) return { ...v, ext: true };
  return v.map((c: Obj) => {
    const out = { ...c };
    for (const k of ['from', 'to']) if (c[k]) out[k] = { ...(c[k] as Obj), ext: true };
    return out;
  });
}

function once(list: readonly unknown[], keyOf: (x: unknown) => string): unknown[] {
  const seen = new Set<string>();
  return list.filter((x) => {
    const k = keyOf(x);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

const placeKey = (x: unknown): string => {
  const o = x as Obj;
  const range = (o.range ?? o.targetSelectionRange ?? o.targetRange) as Obj | undefined;
  return JSON.stringify([
    o.path ?? o.targetPath ?? null,
    o.external ?? o.targetExternal ?? null,
    range?.start ?? null,
  ]);
};

function hover(own: unknown, ext: unknown): unknown {
  const [a, b] = [own as { contents?: unknown } | null, ext as { contents?: unknown } | null];
  if (!a?.contents) return b ?? a;
  if (!b?.contents) return a;
  const words = (c: unknown): string =>
    typeof c === 'string'
      ? c
      : Array.isArray(c)
        ? c.map(words).join('\n\n')
        : String((c as { value?: unknown })?.value ?? '');
  if (words(a.contents).trim() === words(b.contents).trim()) return a;
  return { ...a, contents: [...listOf(a.contents), ...listOf(b.contents)] };
}

function completion(own: unknown, ext: unknown): unknown {
  const theirs = itemsOf(ext);
  const names = new Set(theirs.map((i) => `${i.label}\n${i.kind ?? ''}`));
  // The same name of the same kind: the one of the extension that you installed stays.
  const ours = itemsOf(own).filter((i) => !names.has(`${i.label}\n${i.kind ?? ''}`));
  const open = (v: unknown) => (v as { isIncomplete?: boolean } | null)?.isIncomplete === true;
  return { isIncomplete: open(own) || open(ext), items: [...marked(theirs), ...ours] };
}

const empty = (v: unknown): boolean =>
  v === null || v === undefined || (Array.isArray(v) && !v.length);

/** The answer of both to a question. Either can be null. */
export function joined(method: string, own: unknown, ext: unknown): unknown {
  switch (method) {
    case 'textDocument/completion':
      return own || ext ? completion(own, ext) : null;
    case 'textDocument/hover':
      return hover(own, ext);
    case 'textDocument/definition':
    case 'textDocument/typeDefinition':
    case 'textDocument/implementation':
    case 'textDocument/references':
    case 'workspace/symbol':
      return once([...listOf(own), ...listOf(ext)], (x) => {
        const s = x as Obj;
        return `${s.name ?? ''}${placeKey(s.location ?? s)}`;
      });
    case 'textDocument/codeAction':
      return once([...listOf(own), ...marked(listOf(ext) as Obj[])], (x) =>
        String((x as Obj).title),
      );
    case 'textDocument/prepareCallHierarchy':
      return empty(own) ? marked(listOf(ext) as Obj[]) : own;
    case 'textDocument/formatting':
    case 'textDocument/rangeFormatting':
      // You chose the extension that formats: its answer counts, also when it has no change.
      return ext ?? own;
    default:
      return empty(own) ? (ext ?? own) : own;
  }
}

interface Problem {
  range: { start: { line: number; character: number } };
  message: string;
}

/** The problems of both, each once. */
export function joinProblems<T extends Problem>(own: readonly T[], ext: readonly T[]): T[] {
  if (!ext.length) return [...own];
  if (!own.length) return [...ext];
  return once([...own, ...ext], (x) => {
    const d = x as Problem;
    return `${d.range.start.line}:${d.range.start.character}:${d.message.trim()}`;
  }) as T[];
}
