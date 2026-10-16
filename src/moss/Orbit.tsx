/**
 * The orbit map: the file in front in the center, the files that it uses on
 * the right, the files that use it on the left, and the next ring of links
 * outside. The data is the file graph of Rumi (fs.graph): import lines, read
 * with no code run.
 *
 * - A full dot is an open file; a ring is a file that is not open.
 * - A small dot in the color of a change marks a changed file (git).
 * - A click opens the file. It comes in from its side of the orbit (useFlyIn).
 * - When the file in front changes, the nodes move to their new places with
 *   one transition (transforms only); nothing moves in a loop.
 */
import { type RefObject, useEffect, useMemo, useRef, useState } from 'react';
import { create } from 'zustand';
import { reducedMotion } from '../motion/spring.ts';
import { loadGraph, type RepoGraph } from '../repo/graph.ts';
import { Glyph } from '../ui/icons.tsx';
import { openFile } from './docs.ts';
import { useGitStatus } from './soul.tsx';
import { useCode } from './store.ts';

export type OrbitSide = 'uses' | 'by' | 'far';

export interface OrbitNode {
  path: string;
  side: OrbitSide;
  /** The angle in degrees: 0 is to the right, 90 is down. */
  angle: number;
  /** 1: the inner ring, 2: the outer ring. */
  ring: 1 | 2;
  /** The node of the inner ring that it links from (outer ring only). */
  via: string | null;
}

/** The most files on each side of the inner ring. */
const MAX_SIDE = 7;
/** The most files on the outer ring. */
const MAX_FAR = 6;

/**
 * The places of the files around a file. Pure, so the tests can check it.
 * "edges" are the links "from uses to".
 */
export function orbitOf(
  center: string,
  edges: ReadonlyArray<{ from: string; to: string }>,
): { nodes: OrbitNode[]; moreUses: number; moreBy: number } {
  const uses = [
    ...new Set(edges.filter((e) => e.from === center && e.to !== center).map((e) => e.to)),
  ].sort();
  const usedBy = [
    ...new Set(edges.filter((e) => e.to === center && e.from !== center).map((e) => e.from)),
  ]
    .filter((p) => !uses.includes(p))
    .sort();
  const shownUses = uses.slice(0, MAX_SIDE);
  const shownBy = usedBy.slice(0, MAX_SIDE);
  const spread = (n: number, from: number, to: number) =>
    Array.from({ length: n }, (_, i) =>
      n === 1 ? (from + to) / 2 : from + ((to - from) * i) / (n - 1),
    );
  const nodes: OrbitNode[] = [];
  const ua = spread(
    shownUses.length,
    shownUses.length > 2 ? -70 : -30,
    shownUses.length > 2 ? 70 : 30,
  );
  shownUses.forEach((p, i) => {
    nodes.push({ path: p, side: 'uses', angle: ua[i] as number, ring: 1, via: null });
  });
  const ba = spread(shownBy.length, shownBy.length > 2 ? 110 : 150, shownBy.length > 2 ? 250 : 210);
  shownBy.forEach((p, i) => {
    nodes.push({ path: p, side: 'by', angle: ba[i] as number, ring: 1, via: null });
  });
  // The outer ring: what the used files use in turn, near their parent.
  const taken = new Set([center, ...shownUses, ...shownBy]);
  let far = 0;
  for (const n of nodes.filter((x) => x.side === 'uses')) {
    const next = [...new Set(edges.filter((e) => e.from === n.path).map((e) => e.to))]
      .filter((p) => !taken.has(p))
      .sort()
      .slice(0, 2);
    next.forEach((p, k) => {
      if (far >= MAX_FAR) return;
      taken.add(p);
      far++;
      nodes.push({
        path: p,
        side: 'far',
        angle: n.angle + (next.length === 1 ? 0 : k === 0 ? -14 : 14),
        ring: 2,
        via: n.path,
      });
    });
  }
  return {
    nodes,
    moreUses: Math.max(0, uses.length - shownUses.length),
    moreBy: Math.max(0, usedBy.length - shownBy.length),
  };
}

/** The last click on a node of the orbit: the editor lets the file come in from its side. */
export const useOrbitFly = create<{ side: OrbitSide | null; at: number; path: string | null }>(
  () => ({ side: null, at: 0, path: null }),
);

/**
 * The editor group lets a file that you opened from the orbit come in from
 * its side: from the right for a file that the old one uses, from the left
 * for a file that uses it. Transforms and opacity only; nothing with reduce
 * motion.
 */
export function useFlyIn(el: RefObject<HTMLElement | null>, path: string | null): void {
  const last = useRef(path);
  useEffect(() => {
    if (path === last.current) return;
    last.current = path;
    const fly = useOrbitFly.getState();
    const node = el.current;
    if (!node || !fly.side || fly.path !== path || Date.now() - fly.at > 900 || reducedMotion())
      return;
    const dx = fly.side === 'by' ? -56 : 56;
    node.animate(
      [
        { transform: `translateX(${dx}px)`, opacity: 0.35 },
        { transform: 'translateX(0)', opacity: 1 },
      ],
      { duration: 320, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
    );
  }, [path, el]);
}

const base = (p: string) => p.split('/').pop() ?? p;

/** The name of a file with no extension, cut to 12 characters: for the small labels of a compact orbit. */
const shortName = (p: string) => {
  const name = base(p).replace(/\.[^.]+$/, '') || base(p);
  return name.length > 12 ? `${name.slice(0, 11)}…` : name;
};

export function Orbit({
  repoId,
  path,
  onClose,
  compact = false,
  width = 240,
  height = 150,
}: {
  repoId: string;
  /** The file in the center, or null. */
  path: string | null;
  onClose?: () => void;
  /**
   * A small orbit for a panel of Threadwork: no head and no legend (the panel
   * has its caption), and rings that are ovals, to fit a short panel.
   */
  compact?: boolean;
  /** The width and the height of a compact orbit. */
  width?: number;
  height?: number;
}) {
  const [graph, setGraph] = useState<RepoGraph | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [large, setLarge] = useState(false);
  const tabs = useCode((s) => s.tabs);
  const { status } = useGitStatus(repoId);

  useEffect(() => {
    let live = true;
    setError(null);
    loadGraph(repoId).then(
      (g) => live && setGraph(g),
      () => live && setError('Rumi could not read the links of the files.'),
    );
    return () => {
      live = false;
    };
  }, [repoId]);

  const layout = useMemo(() => (graph && path ? orbitOf(path, graph.edges) : null), [graph, path]);
  const open = useMemo(
    () => new Set(tabs.filter((t) => t.repoId === repoId).map((t) => t.path)),
    [tabs, repoId],
  );
  const changed = useMemo(() => new Set((status?.entries ?? []).map((e) => e.path)), [status]);

  const big = large && !compact;
  const W = compact ? Math.max(160, Math.round(width)) : big ? 420 : 290;
  const H = compact ? Math.max(96, Math.round(height)) : big ? 420 : 300;
  const cx = W / 2;
  const cy = compact ? H / 2 : H / 2 + 4;
  const r1 = big ? 104 : 70;
  const r2 = big ? 170 : 116;
  // A compact orbit has oval rings: wide and short.
  const ring = (n: 1 | 2) =>
    compact
      ? n === 1
        ? { rx: W * 0.33, ry: H * 0.3 }
        : { rx: W * 0.45, ry: H * 0.42 }
      : { rx: n === 1 ? r1 : r2, ry: n === 1 ? r1 : r2 };
  const at = (n: OrbitNode) => {
    const r = ring(n.ring);
    const a = (n.angle * Math.PI) / 180;
    return [cx + r.rx * Math.cos(a), cy + r.ry * Math.sin(a)] as const;
  };
  const place = new Map<string, readonly [number, number]>();
  for (const n of layout?.nodes ?? []) place.set(n.path, at(n));
  const centerName = path ? shortName(path) : '';
  const pillW = centerName.length * 6.4 + 22;

  const go = (n: OrbitNode) => {
    useOrbitFly.setState({ side: n.side, at: Date.now(), path: n.path });
    void openFile(repoId, n.path);
  };

  return (
    <section
      className={`rumi-orbit ${big ? 'is-large' : ''} ${compact ? 'is-compact' : ''}`}
      aria-label="Orbit map"
      data-testid="moss-orbit"
      // A compact orbit is as tall as its map, or as its note when there is no map.
      style={compact ? { width: W } : { width: W, height: H + 72 }}
    >
      {compact ? null : (
        <div className="rumi-orbit-head">
          <Glyph name="orbit" size={15} />
          <b>Orbit</b>
          <small>{path ? base(path) : 'no file'}</small>
          <span className="flex-1" />
          <button
            type="button"
            className="rumi-moss-icon"
            aria-label={large ? 'Make the orbit small' : 'Make the orbit large'}
            onClick={() => setLarge((v) => !v)}
          >
            <Glyph name={large ? 'shrink' : 'expand'} size={14} />
          </button>
          {onClose ? (
            <button
              type="button"
              className="rumi-moss-icon"
              aria-label="Hide the orbit"
              onClick={onClose}
            >
              <Glyph name="close" size={13} />
            </button>
          ) : null}
        </div>
      )}
      {error ? <p className="rumi-moss-note">{error}</p> : null}
      {!path ? <p className="rumi-moss-note">Open a file: its links show here.</p> : null}
      {path && layout && layout.nodes.length === 0 ? (
        <p className="rumi-moss-note">{base(path)} has no links to other files of the repo.</p>
      ) : null}
      {/* biome-ignore lint/a11y/useSemanticElements: an SVG can not be a fieldset; its nodes are buttons */}
      <svg
        width={W}
        height={H}
        viewBox={`0 0 ${W} ${H}`}
        role="group"
        aria-label={`The links of ${path ?? 'no file'}`}
      >
        <ellipse cx={cx} cy={cy} rx={ring(1).rx} ry={ring(1).ry} className="rumi-orbit-ring" />
        <ellipse
          cx={cx}
          cy={cy}
          rx={ring(2).rx}
          ry={ring(2).ry}
          className="rumi-orbit-ring is-outer"
        />
        {(layout?.nodes ?? []).map((n) => {
          const [x, y] = place.get(n.path) as readonly [number, number];
          const [fx, fy] = n.via ? (place.get(n.via) ?? [cx, cy]) : [cx, cy];
          return (
            <line
              key={`l:${n.path}`}
              x1={fx}
              y1={fy}
              x2={x}
              y2={y}
              className={`rumi-orbit-link is-${n.side}`}
            />
          );
        })}
        {compact ? (
          // A compact orbit: the name of the file in a pill in the middle.
          <>
            <rect
              x={cx - pillW / 2}
              y={cy - 11}
              width={pillW}
              height={22}
              rx={11}
              className="rumi-orbit-glow is-pill"
            />
            <text x={cx} y={cy + 3.5} textAnchor="middle" className="rumi-orbit-label is-center">
              {centerName}
            </text>
          </>
        ) : (
          <>
            <circle cx={cx} cy={cy} r={28} className="rumi-orbit-glow" />
            <circle cx={cx} cy={cy} r={8.5} className="rumi-orbit-center" />
            <text x={cx} y={cy + 26} textAnchor="middle" className="rumi-orbit-label is-center">
              {path ? base(path) : ''}
            </text>
          </>
        )}
        {(layout?.nodes ?? []).map((n) => {
          const [x, y] = place.get(n.path) as readonly [number, number];
          const a = ((n.angle % 360) + 360) % 360;
          const side =
            a > 60 && a < 120
              ? 'bottom'
              : a > 240 && a < 300
                ? 'top'
                : a >= 120 && a <= 240
                  ? 'left'
                  : 'right';
          // A label that would leave the map goes to the other side of its dot.
          const room = base(n.path).length * 6.3 + 14;
          const flip = (side === 'right' && x + room > W - 4) || (side === 'left' && x - room < 4);
          const lside = flip ? (side === 'right' ? 'left' : 'right') : side;
          // A compact orbit puts each label over or under its dot, inside the map.
          const name = compact ? shortName(n.path) : base(n.path);
          const half = (name.length * 6 + 4) / 2;
          const lx = compact
            ? Math.min(Math.max(x, half + 2), W - half - 2) - x
            : lside === 'left'
              ? -10
              : lside === 'right'
                ? 10
                : 0;
          const ly = compact
            ? y < cy
              ? -9
              : 16
            : side === 'top'
              ? -11
              : side === 'bottom'
                ? 18
                : 4;
          const anchor = compact
            ? 'middle'
            : lside === 'left'
              ? 'end'
              : lside === 'right'
                ? 'start'
                : 'middle';
          const isOpen = open.has(n.path);
          return (
            // biome-ignore lint/a11y/useSemanticElements: an SVG node can not be a button element
            <g
              key={n.path}
              className={`rumi-orbit-node is-${n.side} ${isOpen ? 'is-open' : ''}`}
              style={{ transform: `translate(${x}px, ${y}px)` }}
              role="button"
              tabIndex={0}
              aria-label={`${n.path}, ${n.side === 'uses' ? 'used by' : n.side === 'by' ? 'uses' : 'linked to'} ${base(path ?? '')}. Open it.`}
              onClick={() => go(n)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  go(n);
                }
              }}
              data-testid={`moss-orbit-${n.path}`}
            >
              <title>{n.path}</title>
              <circle r={compact ? 11 : 14} className="rumi-orbit-hit" />
              <circle
                r={n.ring === 2 ? (compact ? 3.2 : 4) : compact ? 4.5 : 5.5}
                className="rumi-orbit-dot"
              />
              {changed.has(n.path) ? (
                <circle cx={5} cy={-5} r={2.6} className="rumi-orbit-mod" />
              ) : null}
              <text x={lx} y={ly} textAnchor={anchor} className="rumi-orbit-label">
                {name}
              </text>
            </g>
          );
        })}
        {layout && layout.moreUses > 0 ? (
          <text x={W - 10} y={H - 8} textAnchor="end" className="rumi-orbit-more">
            +{layout.moreUses} more used
          </text>
        ) : null}
        {layout && layout.moreBy > 0 ? (
          <text x={10} y={H - 8} className="rumi-orbit-more">
            +{layout.moreBy} more users
          </text>
        ) : null}
      </svg>
      {compact ? null : (
        <div className="rumi-orbit-foot">
          <span>
            <i className="is-uses" /> uses
          </span>
          <span>
            <i className="is-by" /> used by
          </span>
          <span>
            <i className="is-closed" /> not open
          </span>
        </div>
      )}
    </section>
  );
}

/** How the files of the repo link to a file, for the marks of the tree (Constellation). */
export function useLinkMarks(
  repoId: string,
  path: string | null,
): ReadonlyMap<string, 'use' | 'by'> | null {
  const [graph, setGraph] = useState<RepoGraph | null>(null);
  useEffect(() => {
    let live = true;
    loadGraph(repoId).then(
      (g) => live && setGraph(g),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [repoId]);
  return useMemo(() => {
    if (!graph || !path) return null;
    const out = new Map<string, 'use' | 'by'>();
    for (const e of graph.edges) {
      if (e.from === path && e.to !== path) out.set(e.to, 'use');
    }
    for (const e of graph.edges) {
      if (e.to === path && e.from !== path && !out.has(e.from)) out.set(e.from, 'by');
    }
    return out;
  }, [graph, path]);
}
