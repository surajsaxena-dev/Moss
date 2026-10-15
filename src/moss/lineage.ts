/**
 * "Made from": where each value of a Python session came from. Moss reads
 * the code of the runs (no kernel call, nothing runs): each assignment
 * "a = f(b, c)" makes links from b and c to a, and a path of a data file in
 * the code ("data/orders.csv") is a source of a.
 *
 * The result is a small sky of names for the Variable Explorer. It is a
 * help to read the code, not a proof: a value can also change in a way that
 * an assignment does not show (for example in a function).
 */
import { pythonLanguage } from '@codemirror/lang-python';

/** A node of the syntax tree (the type comes from the parser, so no other package is needed). */
type SyntaxNode = ReturnType<typeof pythonLanguage.parser.parse>['topNode'];

export interface Lineage {
  /** The links "from" → "to": a value made from another value. */
  edges: Array<[string, string]>;
  /** The data files in the code of each value. */
  files: Map<string, string[]>;
}

const FILE =
  /\.(csv|tsv|json|jsonl|parquet|feather|xlsx|xls|txt|db|sqlite|pkl|pickle|npy|npz|h5|hdf5|xml|yaml|yml)$/i;

function text(code: string, n: SyntaxNode): string {
  return code.slice(n.from, n.to);
}

/** The name at the base of a target: "orders" for orders["total"] or orders.total. */
function baseName(code: string, n: SyntaxNode): string | null {
  let node: SyntaxNode | null = n;
  while (node && node.name === 'MemberExpression') node = node.firstChild;
  return node?.name === 'VariableName' ? text(code, node) : null;
}

/** The names and the file paths that a value reads. */
function reads(code: string, n: SyntaxNode, names: Set<string>, files: Set<string>): void {
  const cursor = n.cursor();
  do {
    const node = cursor.node;
    if (node.name === 'VariableName') {
      // A keyword argument (f(x=1)) names a parameter, not a value.
      if (node.nextSibling?.name !== 'AssignOp') names.add(text(code, node));
    } else if (node.name === 'String') {
      const s = text(code, node).replace(/^[rbuf]*['"]+|['"]+$/gi, '');
      if (FILE.test(s) && s.length < 200) files.add(s);
    }
  } while (cursor.next() && cursor.from < n.to);
}

/** The links of the assignments of some code, in order. */
export function lineageOf(codes: readonly string[]): Lineage {
  const edges = new Map<string, [string, string]>();
  const files = new Map<string, string[]>();
  const assigned = new Set<string>();
  const raw: Array<[string[], Set<string>, Set<string>]> = [];
  for (const code of codes) {
    if (code.length > 200_000) continue;
    const tree = pythonLanguage.parser.parse(code);
    tree.iterate({
      enter(ref) {
        if (ref.name !== 'AssignStatement' && ref.name !== 'UpdateStatement') return;
        const n = ref.node;
        const kids: SyntaxNode[] = [];
        for (let c = n.firstChild; c; c = c.nextSibling) kids.push(c);
        const ops = kids
          .map((k, i) => (k.name === 'AssignOp' || k.name === 'UpdateOp' ? i : -1))
          .filter((i) => i >= 0);
        const last = ops.at(-1);
        if (last === undefined) return false;
        const targets = kids
          .slice(0, ops[0])
          .map((k) => baseName(code, k))
          .filter((t): t is string => t !== null);
        const names = new Set<string>();
        const paths = new Set<string>();
        for (const k of kids.slice(last + 1)) reads(code, k, names, paths);
        // "x += y" and "x[k] = y" read x too.
        if (ref.name === 'UpdateStatement') for (const t of targets) names.add(t);
        for (const t of targets) assigned.add(t);
        raw.push([targets, names, paths]);
        return false;
      },
    });
  }
  for (const [targets, names, paths] of raw) {
    for (const t of targets) {
      for (const from of names) {
        if (from === t || !assigned.has(from)) continue;
        edges.set(`${from}>${t}`, [from, t]);
      }
      if (paths.size) files.set(t, [...new Set([...(files.get(t) ?? []), ...paths])]);
    }
  }
  return { edges: [...edges.values()], files };
}

/** The values and files that a value came from, up to a few steps back. */
export function ancestors(
  lineage: Lineage,
  name: string,
  max = 12,
): { nodes: string[]; edges: Array<[string, string]>; files: string[] } {
  const into = new Map<string, string[]>();
  for (const [from, to] of lineage.edges) into.set(to, [...(into.get(to) ?? []), from]);
  const seen = new Set<string>([name]);
  const edges: Array<[string, string]> = [];
  const queue = [name];
  while (queue.length && seen.size < max) {
    const n = queue.shift() as string;
    for (const from of into.get(n) ?? []) {
      edges.push([from, n]);
      if (!seen.has(from) && seen.size < max) {
        seen.add(from);
        queue.push(from);
      }
    }
  }
  const files = [...new Set([...seen].flatMap((n) => lineage.files.get(n) ?? []))];
  return { nodes: [...seen], edges, files };
}
