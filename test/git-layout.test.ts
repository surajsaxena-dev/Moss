/**
 * The layout of the graph of the Git sheet (src/moss/git/layout.ts): the lanes,
 * the pleats that fold a straight run, the tides of Tideline, the places of
 * the items, and the paths of the strands in each look.
 */
import { describe, expect, it } from 'vitest';
import {
  buildGraph,
  DETAILS,
  findRuns,
  GEOMETRY,
  type GraphInput,
  type GraphLayout,
  MARK,
  MORE,
  PLEAT,
  pointOn,
  ROW,
  sampleStrand,
  strandPath,
} from '../src/moss/git/layout.ts';
import { type GitCommit, refChips } from '../src/moss/git/model.ts';

const NOW = Date.parse('2026-10-18T15:00:00Z');

const c = (
  hash: string,
  parents: string[],
  date: string,
  refs: string[] = [],
  subject = hash,
): GitCommit => ({ hash, parents, author: 'Ada', date, subject, refs });

/** A history: C and D branch from B; E merges them; newest first. */
const MERGE: GitCommit[] = [
  c('E', ['C', 'D'], '2026-10-18T10:00:00Z', ['HEAD -> main', 'origin/main']),
  c('D', ['B'], '2026-10-18T09:00:00Z', ['feature/x']),
  c('C', ['B'], '2026-10-17T09:00:00Z'),
  c('B', ['A'], '2026-10-10T09:00:00Z'),
  c('A', [], '2026-09-01T09:00:00Z', ['tag: v1.0.0']),
];

/** main: a straight run of four plain commits between the head and the root. */
const LINE: GitCommit[] = [
  c('h', ['g'], '2026-10-18T09:00:00Z', ['HEAD -> main']),
  c('g', ['f'], '2026-10-17T09:00:00Z'),
  c('f', ['e'], '2026-10-16T09:00:00Z'),
  c('e', ['d'], '2026-10-15T09:00:00Z'),
  c('d', ['k'], '2026-10-14T09:00:00Z'),
  c('k', [], '2026-10-13T09:00:00Z', ['tag: v1']),
];

function graph(commits: GitCommit[], over: Partial<GraphInput> = {}): GraphLayout {
  return buildGraph({
    commits,
    remotes: new Set(['origin']),
    look: 'braid',
    head: commits[0]?.hash ?? null,
    selected: null,
    unfolded: new Set(),
    pref: {},
    now: NOW,
    more: false,
    ...over,
  });
}

describe('the lanes', () => {
  it('keeps the trunk in lane 0 and puts a branch in its own lane that joins at the merge', () => {
    const g = graph(MERGE);
    const lane = Object.fromEntries(g.units.map((u) => [u.id, u.lane]));
    expect(lane.E).toBe(0);
    expect(lane.D).toBe(1);
    expect(lane.C).toBe(0);
    expect(lane.B).toBe(0);
    expect(lane.A).toBe(0);
    expect(g.lanes).toBe(2);
    const merge = g.strands.filter((s) => s.from === 'E');
    expect(merge.map((s) => `${s.to}:${s.L}:${s.merge}`)).toEqual(['C:0:false', 'D:1:true']);
    // D has a strand to B in its own lane, and B is in lane 0.
    expect(g.strands.find((s) => s.from === 'D')).toMatchObject({
      to: 'B',
      L: 1,
      fromLane: 1,
      toLane: 0,
    });
  });

  it('gives a straight history one lane', () => {
    const g = graph(LINE);
    expect(g.lanes).toBe(1);
    expect(g.units.every((u) => u.lane === 0)).toBe(true);
  });

  it('keeps the column of a branch from one layout to the next, when new commits come on top', () => {
    const pref: Record<string, number> = {};
    graph(MERGE, { pref });
    expect(pref).toMatchObject({ main: 0, 'feature/x': 1 });
    // A new commit on feature/x comes: the branch keeps its column, and so does the trunk.
    const next = [
      c('F', ['D'], '2026-10-18T11:00:00Z', ['feature/x']),
      c('E', ['C', 'D'], '2026-10-18T10:00:00Z', ['HEAD -> main', 'origin/main']),
      ...MERGE.slice(1).map((m) => ({ ...m, refs: m.hash === 'D' ? [] : m.refs })),
    ];
    const g = graph(next, { pref, head: 'E' });
    const lane = Object.fromEntries(g.units.map((u) => [u.id, u.lane]));
    expect(lane.F).toBe(1);
    expect(lane.E).toBe(0);
    expect(lane.D).toBe(1);
  });

  it('puts the current branch in lane 0 when the repo has no main', () => {
    const g = graph([
      c('b', ['a'], '2026-10-18T10:00:00Z', ['HEAD -> work']),
      c('a', [], '2026-10-17T10:00:00Z'),
    ]);
    expect(g.units.map((u) => u.lane)).toEqual([0, 0]);
  });
});

describe('the items of the list', () => {
  it('has a row for each commit, with the height and the place of each one', () => {
    const g = graph(MERGE);
    const rows = g.items.filter((i) => i.kind === 'row');
    expect(rows.map((r) => r.y)).toEqual([0, ROW, 2 * ROW, 3 * ROW, 4 * ROW]);
    expect(g.items.at(-1)).toMatchObject({ kind: 'end', y: 5 * ROW, shown: 5 });
    expect(g.height).toBe(5 * ROW + 30);
  });

  it('shows the details of the selected commit under its row', () => {
    const g = graph(MERGE, { selected: 'C' });
    const kinds = g.items.map((i) => i.kind);
    expect(kinds).toEqual(['row', 'row', 'row', 'details', 'row', 'row', 'end']);
    const details = g.items[3];
    expect(details).toMatchObject({ kind: 'details', y: 3 * ROW, h: DETAILS });
    // The row after the details moves down by the height of the details.
    expect(g.items[4]).toMatchObject({ kind: 'row', y: 3 * ROW + DETAILS });
  });

  it('ends with a button to load more when more commits can come', () => {
    const g = graph(MERGE, { more: true });
    expect(g.items.at(-1)).toMatchObject({ kind: 'more', h: MORE, shown: 5 });
  });

  it('puts tide marks over the rows in Tideline, one for each tide', () => {
    const g = graph(MERGE, { look: 'tideline' });
    expect(g.items.map((i) => (i.kind === 'mark' ? `mark:${i.label}` : i.kind))).toEqual([
      'mark:Today',
      'row',
      'row',
      'mark:Yesterday',
      'row',
      'mark:Last week',
      'row',
      'mark:September',
      'row',
      'end',
    ]);
    const mark = g.items[0];
    expect(mark).toMatchObject({ kind: 'mark', y: 0, h: MARK });
    expect(g.items[1]).toMatchObject({ kind: 'row', y: MARK });
  });
});

describe('the pleats', () => {
  it('finds the straight runs of plain commits', () => {
    const chips = new Map(LINE.map((x) => [x.hash, refChips(x.refs, new Set())]));
    expect(findRuns(LINE, chips, new Set())).toEqual([['g', 'f', 'e', 'd']]);
    // A commit that is kept open (selected, or the head) splits the run.
    expect(findRuns(LINE, chips, new Set(['e']))).toEqual([['g', 'f']]);
  });

  it('does not fold a merge, a fork point, a commit with a ref, or a run of one', () => {
    const chips = new Map(MERGE.map((x) => [x.hash, refChips(x.refs, new Set(['origin']))]));
    expect(findRuns(MERGE, chips, new Set())).toEqual([]);
  });

  it('folds a run into one strip in Pleats, and shows its commits when it is unfolded', () => {
    const g = graph(LINE, { look: 'pleats' });
    expect(g.items.map((i) => i.kind)).toEqual(['row', 'pleat', 'row', 'end']);
    const pleat = g.items[1];
    expect(pleat).toMatchObject({ kind: 'pleat', y: ROW, h: PLEAT, run: ['g', 'f', 'e', 'd'] });
    expect(g.pleats).toEqual([
      { id: 'g', x: GEOMETRY.pleats.pad, y: ROW + PLEAT / 2, n: 4, lane: 0 },
    ]);
    expect(g.shown).toBe(6);
    // The strand of the head goes to the pleat, and the one of the pleat goes to the root.
    expect(g.strands.map((s) => `${s.from}>${s.to}`)).toEqual(['h>g', 'g>k']);

    const open = graph(LINE, { look: 'pleats', unfolded: new Set(['g']) });
    expect(open.items.map((i) => i.kind)).toEqual([
      'row',
      'foldbar',
      'row',
      'row',
      'row',
      'row',
      'row',
      'end',
    ]);
    expect(open.pleats).toEqual([]);
  });

  it('does not fold in Braid and Tideline', () => {
    expect(graph(LINE, { look: 'braid' }).items.filter((i) => i.kind === 'pleat')).toEqual([]);
    expect(graph(LINE, { look: 'tideline' }).items.filter((i) => i.kind === 'pleat')).toEqual([]);
  });
});

describe('the places of the beads and the strands', () => {
  it('puts each bead at its lane and the middle of its row', () => {
    const g = graph(MERGE);
    const bead = Object.fromEntries(g.beads.map((b) => [b.id, b]));
    const geo = GEOMETRY.braid;
    expect(bead.E).toMatchObject({
      x: geo.pad,
      y: ROW / 2,
      merge: true,
      head: true,
      branch: 'main',
    });
    expect(bead.D).toMatchObject({
      x: geo.pad + geo.lane,
      y: ROW + ROW / 2,
      merge: false,
      branch: 'feature/x',
    });
    expect(bead.C).toMatchObject({ x: geo.pad, y: 2 * ROW + ROW / 2, tip: false });
    expect(bead.A?.tip).toBe(false);
    expect(g.gutter).toBe(geo.pad + geo.lane + geo.pad);
  });

  it('makes the lanes closer in a narrow sheet', () => {
    const wide = graph(MERGE);
    const narrow = graph(MERGE, { compact: true });
    expect(narrow.geometry.lane).toBeLessThan(wide.geometry.lane);
    expect(narrow.gutter).toBeLessThan(wide.gutter);
  });

  it('gives a different geometry to each look', () => {
    const geos = (['braid', 'tideline', 'pleats'] as const).map(
      (look) => graph(MERGE, { look }).geometry,
    );
    expect(new Set(geos.map((g) => g.lane)).size).toBe(3);
  });
});

describe('the path of a strand', () => {
  const geo = GEOMETRY.braid;
  const straight = {
    from: 'a',
    to: 'b',
    L: 0,
    k: 0,
    x1: 18,
    y1: 20,
    x2: 18,
    y2: 100,
    xl: 18,
    merge: false,
    fromLane: 0,
    toLane: 0,
  };

  it('is a straight line when the lane stays the same', () => {
    expect(strandPath('braid', straight, geo)).toBe('M18 20 L18 100');
    expect(strandPath('pleats', straight, GEOMETRY.pleats)).toBe('M18 20 L18 100');
  });

  it('bends away from the child with a curve, and back to the parent with another one', () => {
    const e = { ...straight, x1: 18, x2: 18, xl: 38, y2: 220, merge: true, k: 1, L: 1, toLane: 0 };
    const d = strandPath('braid', e, geo);
    expect(d.startsWith('M18 20 C')).toBe(true);
    expect(d.match(/C/g)).toHaveLength(2);
    expect(d).toContain('L38 ');
    // Pleats folds with a diagonal and no curve.
    const p = strandPath('pleats', e, GEOMETRY.pleats);
    expect(p).not.toContain('C');
    expect(p.startsWith('M18 20 L')).toBe(true);
  });

  it('draws nothing for a strand that does not go down', () => {
    expect(strandPath('braid', { ...straight, y2: 20 }, geo)).toBe('M18 20');
    expect(strandPath('braid', { ...straight, y2: 10 }, geo)).toBe('M18 20');
  });

  it('gives points along the strand, from the child to the parent, for a bead that travels', () => {
    const e = { ...straight, xl: 38, y2: 220, merge: true, k: 1, L: 1 };
    const pts = sampleStrand('braid', e, geo);
    expect(pts[0]).toEqual([18, 20]);
    expect(pts.at(-1)?.[1]).toBeCloseTo(220, 5);
    expect(pointOn(pts, 0)).toEqual([18, 20]);
    const end = pointOn(pts, 1);
    expect(end[0]).toBeCloseTo(18, 5);
    expect(end[1]).toBeCloseTo(220, 5);
    const mid = pointOn(pts, 0.5);
    expect(mid[1]).toBeGreaterThan(20);
    expect(mid[1]).toBeLessThan(220);
    expect(pointOn([], 0.5)).toEqual([0, 0]);
  });
});
