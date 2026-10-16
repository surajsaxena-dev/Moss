/**
 * The pure parts of Threadwork for Zeal (thread/Notebook.tsx):
 *
 * - the contents of a notebook: its headings, the section in front, and the
 *   sections with a cell that has old values,
 * - the links of the values: from the cell that sets a value to each later
 *   cell that uses it (notebook/threads.ts reads the code),
 * - the values of the Loom panel,
 * - the plan of the threads in the margin of the page: their ports on the
 *   cells and how far each one bends out, so that threads do not cross.
 *
 * Nothing here touches the page, so the unit tests check it with no browser.
 */
import type { Threads } from '../notebook/threads.ts';

export interface CellLike {
  id: string;
  type: string;
  source: string;
}

export interface ContentsItem {
  id: string;
  text: string;
  level: number;
  /** The section of the cell in front. */
  front: boolean;
  /** A code cell of the section has old values. */
  old: boolean;
}

const HEADING = /^(#{1,3})\s+(.+?)\s*#*\s*$/;

/** The headings of the text cells, with the section in front and the sections with old values. */
export function contentsOf(
  cells: readonly CellLike[],
  focus: string | null,
  stale: { has(id: string): boolean },
): ContentsItem[] {
  const heads: Array<{ id: string; text: string; level: number; at: number }> = [];
  cells.forEach((c, at) => {
    if (c.type !== 'markdown') return;
    for (const line of c.source.split('\n')) {
      const m = HEADING.exec(line);
      if (m) {
        heads.push({
          id: c.id,
          text: (m[2] ?? '').replace(/[*_`]/g, ''),
          level: (m[1] ?? '#').length,
          at,
        });
      }
    }
  });
  const here = focus ? cells.findIndex((c) => c.id === focus) : -1;
  let front = -1;
  heads.forEach((h, k) => {
    if (h.at <= here) front = k;
  });
  return heads.slice(0, 60).map((h, k) => {
    const next = heads.find((x) => x.at > h.at);
    const end = next ? next.at : cells.length;
    const old = cells.slice(h.at + 1, end).some((c) => stale.has(c.id));
    return { id: h.id, text: h.text, level: h.level, front: k === front, old };
  });
}

const IMPORT = /^\s*(?:from\s+\S+\s+)?import\s+(.+)$/;

/** The names that the imports of some code set ("import numpy as np" sets np). */
export function importsOf(code: string): Set<string> {
  const out = new Set<string>();
  for (const line of code.split('\n')) {
    const m = IMPORT.exec(line);
    if (!m) continue;
    const from = /^\s*from\s/.test(line);
    for (const part of (m[1] ?? '').replace(/[()\\]/g, '').split(',')) {
      const words = part.trim().split(/\s+/);
      const as = words.indexOf('as');
      const name = as >= 0 ? words[as + 1] : from ? words[0] : words[0]?.split('.')[0];
      if (name && /^[A-Za-z_]\w*$/.test(name)) out.add(name);
    }
  }
  return out;
}

export interface ValueLink {
  name: string;
  /** The cell that set the value last before the cell that uses it. */
  from: string;
  to: string;
  /** The cell uses an old value of it. */
  soft: boolean;
}

/**
 * The links of the values of the code cells, in the order of the notebook.
 * The names of imports (modules) are not values: they make no link.
 */
export function linksOf(code: readonly CellLike[], threads: Threads): ValueLink[] {
  const last = new Map<string, string>();
  const modules = new Set<string>();
  const out: ValueLink[] = [];
  for (const c of code) {
    const io = threads.io.get(c.id);
    if (!io) continue;
    const old = new Set(threads.stale.get(c.id) ?? []);
    for (const r of io.reads) {
      const w = last.get(r);
      if (w && w !== c.id && !modules.has(r))
        out.push({ name: r, from: w, to: c.id, soft: old.has(r) });
    }
    const imports = importsOf(c.source);
    for (const w of io.writes) {
      last.set(w, c.id);
      if (imports.has(w)) modules.add(w);
      else modules.delete(w);
    }
  }
  return out;
}

export interface LoomValue {
  key: string;
  name: string;
  /** The cell that sets it, and its number among the code cells (from 1). */
  writer: string;
  cell: number;
  /** The numbers of the code cells that use it. */
  readers: number[];
  /** The cell that sets it has old values, so it is old too. */
  old: boolean;
}

/** The values that the code cells set, in the order of the notebook, with the cells that use them. */
export function loomValues(
  code: readonly CellLike[],
  threads: Threads,
  links: readonly ValueLink[],
): LoomValue[] {
  const ord = new Map(code.map((c, i) => [c.id, i + 1]));
  const out: LoomValue[] = [];
  for (const c of code) {
    const io = threads.io.get(c.id);
    if (!io) continue;
    const imports = importsOf(c.source);
    for (const name of io.writes) {
      if (imports.has(name)) continue;
      const readers = links
        .filter((l) => l.name === name && l.from === c.id)
        .map((l) => ord.get(l.to) ?? 0);
      out.push({
        key: `${c.id}:${name}`,
        name,
        writer: c.id,
        cell: ord.get(c.id) ?? 0,
        readers: [...new Set(readers)].sort((a, b) => a - b),
        old: threads.stale.has(c.id),
      });
    }
  }
  return out;
}

export interface Arc {
  id: string;
  names: string[];
  from: string;
  to: string;
  soft: boolean;
  /** The port of each end on its cell, from its top: 0, 1, 2… */
  outPort: number;
  inPort: number;
  /** The lane: 1 bends out least. A thread over a longer span takes a lane further out. */
  lane: number;
}

/**
 * The threads in the margin of the page: one for each pair of cells, with
 * the names of the values that go along it. On a cell, the threads that come
 * in take the first ports, then the threads that go out. A thread around
 * other threads bends further out, so threads never cross.
 */
export function arcPlan(codeIds: readonly string[], links: readonly ValueLink[], max = 24): Arc[] {
  const at = new Map(codeIds.map((id, i) => [id, i]));
  const ix = (id: string) => at.get(id) ?? 0;
  const pairs = new Map<string, Arc>();
  for (const l of links) {
    const id = `${l.from}>${l.to}`;
    const a = pairs.get(id);
    if (a) {
      if (!a.names.includes(l.name)) a.names.push(l.name);
      a.soft = a.soft || l.soft;
    } else {
      pairs.set(id, {
        id,
        names: [l.name],
        from: l.from,
        to: l.to,
        soft: l.soft,
        outPort: 0,
        inPort: 0,
        lane: 1,
      });
    }
  }
  const arcs = [...pairs.values()]
    .sort((a, b) => ix(a.from) - ix(b.from) || ix(a.to) - ix(b.to))
    .slice(0, max);
  // A thread from a nearer cell is inside a thread from a farther one: it takes the port nearer
  // the other end, so the outer thread goes around it.
  for (const id of codeIds) {
    const ins = arcs.filter((a) => a.to === id).sort((a, b) => ix(b.from) - ix(a.from));
    const outs = arcs.filter((a) => a.from === id).sort((a, b) => ix(b.to) - ix(a.to));
    ins.forEach((a, k) => {
      a.inPort = k;
    });
    outs.forEach((a, k) => {
      a.outPort = ins.length + k;
    });
  }
  // Lanes: the shortest threads first. A thread takes a lane above each thread inside its span,
  // and a lane that no thread over a part of its span has.
  const placed: Arc[] = [];
  for (const a of [...arcs].sort((x, y) => ix(x.to) - ix(x.from) - (ix(y.to) - ix(y.from)))) {
    const f = ix(a.from);
    const t = ix(a.to);
    let lane = 1;
    for (const b of placed) {
      const bf = ix(b.from);
      const bt = ix(b.to);
      if (f <= bf && bt <= t) lane = Math.max(lane, b.lane + 1);
    }
    const taken = new Set(placed.filter((b) => ix(b.from) < t && f < ix(b.to)).map((b) => b.lane));
    while (taken.has(lane)) lane++;
    a.lane = lane;
    placed.push(a);
  }
  return arcs;
}

/** "3 code cells · 1 old". */
export function cellSummary(code: number, old: number): string {
  const s = `${code} code ${code === 1 ? 'cell' : 'cells'}`;
  return old > 0 ? `${s} · ${old} old` : s;
}
