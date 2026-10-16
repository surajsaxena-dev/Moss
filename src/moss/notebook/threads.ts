/**
 * The threads of a notebook (the Loom look of Zeal): the values that each
 * code cell writes and reads. Moss reads the code of the cells (no kernel
 * call, nothing runs), so the order of the runs never hides a value.
 *
 * - A cell writes a name with an assignment, an import, a "def" or a
 *   "class", or a "for" or "with ... as" target.
 * - A cell reads a name that it uses before it writes it, when an earlier
 *   cell writes that name.
 * - A cell has old values when a cell that writes one of its values ran after
 *   it, or changed after its own run.
 *
 * It is a help to read the notebook, not a proof: a function can change a
 * value in a way that the code of the cell does not show.
 */
import { pythonLanguage } from '@codemirror/lang-python';

type SyntaxNode = ReturnType<typeof pythonLanguage.parser.parse>['topNode'];

export interface CellIo {
  writes: string[];
  reads: string[];
}

const BUILTINS = new Set([
  'print',
  'len',
  'range',
  'list',
  'dict',
  'set',
  'tuple',
  'str',
  'int',
  'float',
  'bool',
  'sum',
  'min',
  'max',
  'abs',
  'round',
  'sorted',
  'enumerate',
  'zip',
  'map',
  'filter',
  'open',
  'type',
  'isinstance',
  'super',
  'self',
  'None',
  'True',
  'False',
  'object',
  'Exception',
  'ValueError',
  'any',
  'all',
  'iter',
  'next',
  'repr',
  'format',
  'getattr',
  'setattr',
  'hasattr',
  'input',
  'help',
  'dir',
  'vars',
  'id',
]);

const text = (code: string, n: SyntaxNode) => code.slice(n.from, n.to);

/** The name at the base of a target: "orders" for orders["total"] or orders.total. */
function baseName(code: string, n: SyntaxNode): string | null {
  let node: SyntaxNode | null = n;
  while (node && (node.name === 'MemberExpression' || node.name === 'SubscriptExpression'))
    node = node.firstChild;
  return node?.name === 'VariableName' ? text(code, node) : null;
}

/**
 * The names of the code that Moss read last. A notebook reads all its cells
 * again at each change, but only the cell that changed has new code.
 */
const known = new Map<string, CellIo>();

/** The names that one code cell writes and reads, in the order of the code. */
export function cellIo(code: string): CellIo {
  const hit = known.get(code);
  if (hit) return hit;
  const io = readCellIo(code);
  known.set(code, io);
  // Keep the newest few hundred.
  if (known.size > 500) known.delete(known.keys().next().value as string);
  return io;
}

function readCellIo(code: string): CellIo {
  const writes: string[] = [];
  const reads: string[] = [];
  if (code.length > 200_000) return { writes, reads };
  const written = new Set<string>();
  const write = (name: string | null) => {
    if (!name || written.has(name)) return;
    written.add(name);
    writes.push(name);
  };
  const tree = pythonLanguage.parser.parse(code);
  tree.iterate({
    enter(ref) {
      const n = ref.node;
      switch (ref.name) {
        case 'AssignStatement':
        case 'UpdateStatement': {
          const kids: SyntaxNode[] = [];
          for (let c = n.firstChild; c; c = c.nextSibling) kids.push(c);
          const firstOp = kids.findIndex((k) => k.name === 'AssignOp' || k.name === 'UpdateOp');
          // The right side first: "x = x + 1" reads x before it writes it.
          for (const k of kids.slice(firstOp + 1)) readsOf(code, k, written, reads);
          if (ref.name === 'UpdateStatement')
            for (const k of kids.slice(0, firstOp)) readsOf(code, k, written, reads);
          for (const k of kids.slice(0, firstOp)) {
            if (k.name === 'TupleExpression' || k.name === 'ArrayExpression') {
              for (let c = k.firstChild; c; c = c.nextSibling) write(baseName(code, c));
            } else write(baseName(code, k));
          }
          return false;
        }
        case 'ImportStatement': {
          // "import a.b as c" writes c; "from x import y" writes y; "import a.b" writes a.
          const parts = text(code, n);
          const as = [...parts.matchAll(/\bas\s+([A-Za-z_]\w*)/g)].map((m) => m[1] as string);
          for (const a of as) write(a);
          const from = /^\s*from\s+\S+\s+import\s+(.+)$/s.exec(parts);
          if (from) {
            for (const item of (from[1] ?? '').replace(/[()]/g, '').split(','))
              if (!/\bas\b/.test(item)) write(item.trim().split(/\s+/)[0] ?? null);
          } else {
            const mods = /^\s*import\s+(.+)$/s.exec(parts)?.[1] ?? '';
            for (const item of mods.split(','))
              if (!/\bas\b/.test(item)) write(item.trim().split('.')[0] ?? null);
          }
          return false;
        }
        case 'FunctionDefinition':
        case 'ClassDefinition': {
          const name = n.getChild('VariableName');
          write(name ? text(code, name) : null);
          // A body reads names when it runs, not when the cell runs.
          return false;
        }
        case 'ForStatement': {
          const target = n.firstChild?.nextSibling ?? null;
          if (target) write(baseName(code, target));
          return true;
        }
        case 'VariableName': {
          const name = text(code, n);
          if (!written.has(name) && !BUILTINS.has(name) && !reads.includes(name)) reads.push(name);
          return false;
        }
        default:
          return true;
      }
    },
  });
  return { writes, reads };
}

function readsOf(code: string, n: SyntaxNode, written: Set<string>, out: string[]): void {
  const cursor = n.cursor();
  do {
    const node = cursor.node;
    if (node.name === 'VariableName') {
      if (node.nextSibling?.name === 'AssignOp') continue; // f(x=1) names a parameter.
      const name = text(code, node);
      if (!written.has(name) && !BUILTINS.has(name) && !out.includes(name)) out.push(name);
    }
  } while (cursor.next() && cursor.from < n.to);
}

export interface CellRunState {
  id: string;
  code: string;
  /** The end of its last run in this session, or null. */
  ranAt: number | null;
  /** The code changed after its last run. */
  edited: boolean;
}

export interface Threads {
  /** For each cell: what it writes, and what it reads from an earlier cell. */
  io: Map<string, CellIo>;
  /** For each value: the cells that write it and the cells that read it. */
  values: Map<string, { writers: string[]; readers: string[] }>;
  /** The cells with old values, and which values are old. */
  stale: Map<string, string[]>;
}

/** The threads of the code cells of a notebook, in the order of the notebook. */
export function threadsOf(cells: readonly CellRunState[]): Threads {
  const io = new Map<string, CellIo>();
  const values = new Map<string, { writers: string[]; readers: string[] }>();
  const writer = new Map<string, CellRunState>();
  const stale = new Map<string, string[]>();
  for (const c of cells) {
    const own = cellIo(c.code);
    // A cell reads only the names that an earlier cell writes.
    const reads = own.reads.filter((r) => writer.has(r));
    io.set(c.id, { writes: own.writes, reads });
    for (const r of reads) {
      const v = values.get(r) ?? { writers: [], readers: [] };
      v.readers.push(c.id);
      values.set(r, v);
      const w = writer.get(r) as CellRunState;
      // Old values: the writer ran after this cell, or changed after its own run.
      const old =
        c.ranAt !== null &&
        ((w.ranAt !== null && w.ranAt > c.ranAt) || (w.edited && w.ranAt !== null));
      if (old) stale.set(c.id, [...(stale.get(c.id) ?? []), r]);
    }
    for (const w of own.writes) {
      const v = values.get(w) ?? { writers: [], readers: [] };
      v.writers.push(c.id);
      values.set(w, v);
      writer.set(w, c);
    }
  }
  return { io, values, stale };
}
