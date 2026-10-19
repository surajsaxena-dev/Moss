/**
 * The layout of the graph of the Git sheet, as pure functions: the units of
 * the list (a commit, or in Pleats a folded run), the lane of each one, the
 * items of the list with their place, and the strands (edges) and beads that
 * the SVG draws over the list.
 *
 * The three looks share one layout. Braid draws soft strands that weave.
 * Tideline groups the commits under tide marks of time. Pleats folds each
 * straight run of plain commits into one strip.
 *
 * A branch keeps its column from one layout to the next (`pref`), so its color
 * does not change when a commit comes or when you go to another branch.
 */
import { type GitCommit, type RefChip, refChips, tideLabel } from './model.ts';

export type GraphLook = 'braid' | 'tideline' | 'pleats';

const PREFS = new Map<string, Record<string, number>>();

/** The column of each branch name of a repo. It stays while the app runs, so a branch keeps its color. */
export function prefOf(repoId: string): Record<string, number> {
  let p = PREFS.get(repoId);
  if (!p) {
    p = {};
    PREFS.set(repoId, p);
  }
  return p;
}

export const ROW = 40;
export const MARK = 36;
export const PLEAT = 46;
export const FOLDBAR = 30;
export const MORE = 52;
export const END = 30;
export const DETAILS = 236;

export interface Geometry {
  /** The space between two lanes. */
  lane: number;
  /** The space left of lane 0. */
  pad: number;
  /** How far a strand takes to bend from a lane to another. */
  bend: number;
}

export const GEOMETRY: Record<GraphLook, Geometry> = {
  braid: { lane: 20, pad: 18, bend: 40 },
  tideline: { lane: 23, pad: 20, bend: 66 },
  pleats: { lane: 18, pad: 16, bend: 26 },
};

/** One thing of the list that a strand can leave or reach: a commit, or a folded run. */
export interface Unit {
  /** The hash of the newest commit of the unit. */
  id: string;
  kind: 'c' | 'p';
  /** The hashes of its commits, newest first. */
  ids: string[];
  /** The ids of the units of its parents. */
  parents: string[];
  commit: GitCommit;
  chips: RefChip[];
  hasChild: boolean;
  lane: number;
  edges: Array<{ from: string; to: string; L: number; k: number }>;
  /** The item of the list that shows it. */
  item: Item | null;
}

export type Item =
  | { kind: 'row'; key: string; y: number; h: number; unit: Unit }
  | { kind: 'mark'; key: string; y: number; h: number; tide: string; label: string }
  | { kind: 'pleat'; key: string; y: number; h: number; unit: Unit; run: string[] }
  | { kind: 'foldbar'; key: string; y: number; h: number; run: string[]; id: string }
  | { kind: 'details'; key: string; y: number; h: number; commit: GitCommit }
  | { kind: 'more'; key: string; y: number; h: number; shown: number }
  | { kind: 'end'; key: string; y: number; h: number; shown: number };

export interface Strand {
  from: string;
  to: string;
  /** The lane that the strand runs in, between the two units. */
  L: number;
  /** 0 for the first parent; more for a merge. */
  k: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  xl: number;
  merge: boolean;
  fromLane: number;
  toLane: number;
}

export interface BeadPlace {
  id: string;
  lane: number;
  x: number;
  y: number;
  merge: boolean;
  head: boolean;
  /** The commit has a branch name on it, or no child. */
  tip: boolean;
  /** The name of the branch on it, if any (a place to drop a branch). */
  branch: string | null;
}

export interface PleatPlace {
  id: string;
  x: number;
  y: number;
  n: number;
  lane: number;
}

export interface GraphInput {
  /** The commits of the history, newest first, with their refs. */
  commits: readonly GitCommit[];
  remotes: ReadonlySet<string>;
  look: GraphLook;
  /** The hash of HEAD, or null. */
  head: string | null;
  /** The commit whose details show, or null. */
  selected: string | null;
  /** The ids of the pleats that show their commits. */
  unfolded: ReadonlySet<string>;
  /** The column of each branch name. The function adds the branches that have none. */
  pref: Record<string, number>;
  now?: number;
  /** A narrow sheet: the lanes are closer. */
  compact?: boolean;
  /** More commits can be loaded. */
  more: boolean;
}

export interface GraphLayout {
  look: GraphLook;
  geometry: Geometry;
  items: Item[];
  strands: Strand[];
  beads: BeadPlace[];
  pleats: PleatPlace[];
  units: Unit[];
  unitById: Map<string, Unit>;
  lanes: number;
  height: number;
  /** The width that the strands need, in pixels. */
  gutter: number;
  /** The x of a lane. */
  x(lane: number): number;
  shown: number;
  /** Runs that are unfolded now: they get a bar to fold them again. */
  foldRuns: Map<string, string[]>;
}

/** The names of the branches on a commit, without the head marker. */
function branchNames(chips: readonly RefChip[]): string[] {
  return chips.filter((c) => c.kind === 'branch' && c.name !== 'HEAD').map((c) => c.name);
}

/**
 * The runs of plain commits that fold in Pleats: each commit has one parent, one child and no ref, and it
 * is not kept open. A run has at least two commits. A run is a chain of first parents, newest first.
 */
export function findRuns(
  commits: readonly GitCommit[],
  chipsOf: ReadonlyMap<string, readonly RefChip[]>,
  keep: ReadonlySet<string>,
): string[][] {
  const known = new Set(commits.map((c) => c.hash));
  const byHash = new Map(commits.map((c) => [c.hash, c]));
  const children = new Map<string, string[]>();
  for (const c of commits)
    for (const p of c.parents)
      if (known.has(p)) children.set(p, [...(children.get(p) ?? []), c.hash]);
  const boring = (hash: string): boolean => {
    const c = byHash.get(hash);
    if (c?.parents.length !== 1 || !known.has(c.parents[0] as string)) return false;
    if ((children.get(hash) ?? []).length !== 1) return false;
    if ((chipsOf.get(hash) ?? []).length > 0) return false;
    return !keep.has(hash);
  };
  const runs: string[][] = [];
  const taken = new Set<string>();
  for (const c of commits) {
    if (taken.has(c.hash) || !boring(c.hash)) continue;
    // The newest commit of a run: its child is not in the run.
    const child = (children.get(c.hash) ?? [])[0];
    if (child && boring(child) && byHash.get(child)?.parents[0] === c.hash) continue;
    const run = [c.hash];
    let cur = c;
    for (;;) {
      const parent = cur.parents[0];
      const next = parent ? byHash.get(parent) : undefined;
      if (!next || !boring(next.hash) || taken.has(next.hash)) break;
      run.push(next.hash);
      cur = next;
    }
    for (const h of run) taken.add(h);
    if (run.length >= 2) runs.push(run);
    else taken.delete(run[0] as string);
  }
  return runs;
}

/** The layout of a history. */
export function buildGraph(input: GraphInput): GraphLayout {
  const { look } = input;
  const base = GEOMETRY[look];
  const geometry: Geometry = input.compact
    ? { ...base, lane: Math.round(base.lane * 0.8), pad: Math.round(base.pad * 0.85) }
    : base;
  const now = input.now ?? Date.now();
  const commits = input.commits;
  const hash = new Set(commits.map((c) => c.hash));
  const chipsOf = new Map<string, RefChip[]>();
  for (const c of commits) chipsOf.set(c.hash, refChips(c.refs, input.remotes));
  const keep = new Set([input.selected, input.head].filter((x): x is string => !!x));

  // Units: a commit, or (Pleats) a run that is folded.
  let units: Unit[] = [];
  const mk = (ids: string[], kind: 'c' | 'p'): Unit => {
    const newest = commits.find((c) => c.hash === ids[0]) as GitCommit;
    const oldest = commits.find((c) => c.hash === ids[ids.length - 1]) as GitCommit;
    return {
      id: newest.hash,
      kind,
      ids,
      parents: oldest.parents.filter((p) => hash.has(p)),
      commit: newest,
      chips: chipsOf.get(newest.hash) ?? [],
      hasChild: false,
      lane: 0,
      edges: [],
      item: null,
    };
  };
  const runs = look === 'pleats' ? findRuns(commits, chipsOf, keep) : [];
  const foldRuns = new Map<string, string[]>();
  const folded = new Map<string, string[]>();
  for (const r of runs) {
    const id = r[0] as string;
    if (input.unfolded.has(id)) foldRuns.set(id, r);
    else for (const h of r) folded.set(h, r);
  }
  const seenRun = new Set<string>();
  for (const c of commits) {
    const run = folded.get(c.hash);
    if (run) {
      if (seenRun.has(run[0] as string)) continue;
      seenRun.add(run[0] as string);
      units.push(mk(run, 'p'));
    } else units.push(mk([c.hash], 'c'));
  }
  // The parents of a unit are units: the unit that holds the commit.
  const unitOf = new Map<string, Unit>();
  for (const u of units) for (const h of u.ids) unitOf.set(h, u);
  for (const u of units) u.parents = u.parents.map((p) => (unitOf.get(p) as Unit).id);
  // A commit that is the parent of itself (a broken history) has no meaning: leave it out of the strands.
  units = units.filter(Boolean);
  const byId = new Map(units.map((u) => [u.id, u]));
  const rowIdx = new Map(units.map((u, i) => [u.id, i]));
  const childCount = new Map<string, number>();
  for (const u of units)
    for (const p of u.parents) {
      childCount.set(p, (childCount.get(p) ?? 0) + 1);
      const pu = byId.get(p);
      if (pu) pu.hasChild = true;
    }

  // Lanes. The trunk keeps lane 0. A branch keeps its column (pref). A strand with no column of its own
  // takes a free one that no branch is going to need before the strand ends.
  const names = new Set(units.flatMap((u) => branchNames(u.chips)));
  const trunk = ['main', 'master'].find((n) => names.has(n)) ?? null;
  const pref = input.pref;
  if (trunk && !(trunk in pref)) pref[trunk] = 0;
  const active: Array<string | null> = [];
  const firstFree = (from: number) => {
    let i = from;
    while (active[i] != null) i++;
    return i;
  };
  const tipName = (u: Unit): string | null => {
    const bs = branchNames(u.chips);
    if (bs.length === 0) {
      const r = u.chips.find((c) => c.kind === 'remote');
      return r ? r.name.replace(/^[^/]+\//, '') : null;
    }
    // The branch with the lowest column gives its column to the commit (the trunk keeps its place).
    return [...bs].sort((a, b) => (pref[a] ?? 99) - (pref[b] ?? 99))[0] ?? null;
  };
  const strandEnd = (u: Unit): number => {
    let cur = u;
    for (let guard = 0; guard < 100_000; guard++) {
      const p = cur.parents[0];
      if (!p) return rowIdx.get(cur.id) as number;
      if ((childCount.get(p) ?? 0) > 1) return rowIdx.get(p) as number;
      cur = byId.get(p) as Unit;
    }
    return rowIdx.get(cur.id) as number;
  };
  const prefRows = new Map<number, number[]>();
  for (const u of units) {
    const n = tipName(u);
    if (!u.hasChild && n && n in pref) {
      const col = pref[n] as number;
      prefRows.set(col, [...(prefRows.get(col) ?? []), rowIdx.get(u.id) as number]);
    }
  }
  const pickLane = (R: number, E: number, from: number): number => {
    for (let L = from; L < 12; L++) {
      if (active[L] != null) continue;
      if ((prefRows.get(L) ?? []).some((r) => r > R && r <= E)) continue;
      return L;
    }
    return firstFree(from);
  };
  const prefFor = (id: string): number | undefined => {
    const u = byId.get(id);
    if (!u) return undefined;
    const n = tipName(u);
    return n && n in pref ? pref[n] : undefined;
  };
  for (const u of units) {
    const expected: number[] = [];
    active.forEach((x, i) => {
      if (x === u.id) expected.push(i);
    });
    let lane: number;
    if (expected.length > 0) lane = expected[0] as number;
    else {
      const n = tipName(u);
      const wanted = n && n in pref ? (pref[n] as number) : undefined;
      if (wanted !== undefined && active[wanted] == null) lane = wanted;
      else
        lane = pickLane(
          rowIdx.get(u.id) as number,
          strandEnd(u),
          n !== null && n === trunk ? 0 : trunk ? 1 : 0,
        );
    }
    u.lane = lane;
    for (const i of expected) active[i] = null;
    u.parents.forEach((pid, k) => {
      let L: number;
      if (k === 0) L = lane;
      else {
        const pf = prefFor(pid);
        L =
          pf !== undefined && active[pf] == null && pf !== lane
            ? pf
            : pickLane(rowIdx.get(u.id) as number, strandEnd(byId.get(pid) as Unit), 1);
        if (L === lane) L = firstFree(lane + 1);
      }
      active[L] = pid;
      u.edges.push({ from: u.id, to: pid, L, k });
    });
  }
  // The columns that this layout used stay for the next one.
  for (const u of units) {
    const n = tipName(u);
    if (n && !(n in pref) && u.kind === 'c') pref[n] = u.lane;
  }
  const lanes = Math.max(
    1,
    ...units.map((u) => u.lane + 1),
    ...units.flatMap((u) => u.edges.map((e) => e.L + 1)),
  );

  // The items of the list, top to bottom.
  const items: Item[] = [];
  let y = 0;
  const push = <T extends Item>(item: T): T => {
    items.push(item);
    y += item.h;
    return item;
  };
  let lastTide: string | null = null;
  const addRow = (u: Unit): void => {
    u.item = push({ kind: 'row', key: u.id, y, h: ROW, unit: u });
    if (input.selected === u.id)
      push({ kind: 'details', key: `d:${u.id}`, y, h: DETAILS, commit: u.commit });
  };
  for (const u of units) {
    if (look === 'tideline') {
      const t = tideLabel(u.commit.date, now);
      if (t.key !== lastTide) {
        push({ kind: 'mark', key: `mk:${t.key}`, y, h: MARK, tide: t.key, label: t.label });
        lastTide = t.key;
      }
    }
    if (u.kind === 'p') {
      u.item = push({ kind: 'pleat', key: `p:${u.id}`, y, h: PLEAT, unit: u, run: u.ids });
      continue;
    }
    const open = foldRuns.get(u.id);
    if (open) push({ kind: 'foldbar', key: `f:${u.id}`, y, h: FOLDBAR, run: open, id: u.id });
    addRow(u);
  }
  if (input.more) push({ kind: 'more', key: 'more', y, h: MORE, shown: commits.length });
  else push({ kind: 'end', key: 'end', y, h: END, shown: commits.length });
  const height = y;

  const x = (lane: number) => geometry.pad + lane * geometry.lane;
  const yOf = (u: Unit) => {
    const it = u.item as Item;
    return u.kind === 'p' ? it.y + PLEAT / 2 : it.y + ROW / 2;
  };
  const strands: Strand[] = [];
  for (const u of units)
    for (const e of u.edges) {
      const pu = byId.get(e.to);
      if (!pu) continue;
      strands.push({
        from: u.id,
        to: e.to,
        L: e.L,
        k: e.k,
        x1: x(u.lane),
        y1: yOf(u),
        x2: x(pu.lane),
        y2: yOf(pu),
        xl: x(e.L),
        merge: e.k > 0,
        fromLane: u.lane,
        toLane: pu.lane,
      });
    }
  const beads: BeadPlace[] = units
    .filter((u) => u.kind === 'c')
    .map((u) => ({
      id: u.id,
      lane: u.lane,
      x: x(u.lane),
      y: yOf(u),
      merge: u.parents.length > 1,
      head: u.id === input.head,
      tip: !u.hasChild || u.chips.some((c) => c.kind === 'branch'),
      branch: u.chips.find((c) => c.kind === 'branch' && c.name !== 'HEAD')?.name ?? null,
    }));
  const pleatPlaces: PleatPlace[] = units
    .filter((u) => u.kind === 'p')
    .map((u) => ({ id: u.id, x: x(u.lane), y: yOf(u), n: u.ids.length, lane: u.lane }));

  return {
    look,
    geometry,
    items,
    strands,
    beads,
    pleats: pleatPlaces,
    units,
    unitById: byId,
    lanes,
    height,
    gutter: geometry.pad + (lanes - 1) * geometry.lane + geometry.pad,
    x,
    shown: commits.length,
    foldRuns,
  };
}

// ---------------------------------------------------------------------------
// The path of a strand

const r1 = (n: number) => Math.round(n * 10) / 10;

/** The SVG path of one strand, in the style of a look. A strand that goes up draws nothing but its start. */
export function strandPath(look: GraphLook, e: Strand, geometry: Geometry): string {
  const { x1, y1, x2, y2, xl } = e;
  const H = geometry.bend;
  const dy = y2 - y1;
  if (dy <= 0) return `M${r1(x1)} ${r1(y1)}`;
  const segs: string[] = [];
  let cy = y1;
  const childBend = xl !== x1;
  const parentBend = x2 !== xl;
  const h1 = childBend ? Math.min(H, parentBend ? dy / 2 : dy) : 0;
  const h2 = parentBend ? Math.min(H, childBend ? dy - h1 : dy) : 0;
  segs.push(`M${r1(x1)} ${r1(y1)}`);
  const turn = (fx: number, fy: number, tx: number, ty: number) => {
    if (look === 'pleats') {
      // A crisp fold: down, a diagonal at 45 degrees, down.
      const run = Math.min(Math.abs(tx - fx), ty - fy);
      segs.push(`L${r1(fx)} ${r1(ty - run)}`, `L${r1(tx)} ${r1(ty)}`);
    } else {
      const my = (fy + ty) / 2;
      segs.push(`C${r1(fx)} ${r1(my)} ${r1(tx)} ${r1(my)} ${r1(tx)} ${r1(ty)}`);
    }
  };
  if (childBend) {
    turn(x1, cy, xl, y1 + h1);
    cy = y1 + h1;
  }
  if (parentBend) {
    if (y2 - h2 > cy) segs.push(`L${r1(xl)} ${r1(y2 - h2)}`);
    turn(xl, Math.max(cy, y2 - h2), x2, y2);
  } else if (y2 > cy) segs.push(`L${r1(x2)} ${r1(y2)}`);
  return segs.join(' ');
}

/** Points along a strand, for a bead that travels on it (the move of a merge). */
export function sampleStrand(
  look: GraphLook,
  e: Strand,
  geometry: Geometry,
): Array<[number, number]> {
  const d = strandPath(look, e, geometry);
  const pts: Array<[number, number]> = [];
  let cur: [number, number] = [e.x1, e.y1];
  for (const t of d.match(/[MLC][^MLC]*/g) ?? []) {
    const n = t.slice(1).trim().split(/\s+/).map(Number);
    if (t[0] === 'M' || t[0] === 'L') {
      cur = [n[0] as number, n[1] as number];
      pts.push(cur);
    } else {
      const p0 = cur;
      const p1: [number, number] = [n[0] as number, n[1] as number];
      const p2: [number, number] = [n[2] as number, n[3] as number];
      const p3: [number, number] = [n[4] as number, n[5] as number];
      for (let i = 1; i <= 12; i++) {
        const u = i / 12;
        const v = 1 - u;
        pts.push([
          v * v * v * p0[0] + 3 * v * v * u * p1[0] + 3 * v * u * u * p2[0] + u * u * u * p3[0],
          v * v * v * p0[1] + 3 * v * v * u * p1[1] + 3 * v * u * u * p2[1] + u * u * u * p3[1],
        ]);
      }
      cur = p3;
    }
  }
  return pts;
}

/** The point at a share (0 to 1) of the length of a polyline. */
export function pointOn(
  pts: ReadonlyArray<readonly [number, number]>,
  t: number,
): [number, number] {
  if (pts.length === 0) return [0, 0];
  const seg: number[] = [];
  let len = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1] as readonly [number, number];
    const b = pts[i] as readonly [number, number];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
    seg.push(l);
    len += l;
  }
  let at = Math.max(0, Math.min(1, t)) * len;
  for (let i = 0; i < seg.length; i++) {
    const l = seg[i] as number;
    if (at <= l || i === seg.length - 1) {
      const a = pts[i] as readonly [number, number];
      const b = pts[i + 1] as readonly [number, number];
      const u = l ? Math.min(1, at / l) : 0;
      return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u];
    }
    at -= l;
  }
  const last = pts[pts.length - 1] as readonly [number, number];
  return [last[0], last[1]];
}
