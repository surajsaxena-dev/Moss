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
 * - Orbit works for any file: a file with no links shows the files that name it
 *   (dashed). With two or more selected files (⌘-click, ⇧-click) the selection
 *   is the center, as a cluster in a dashed ring. A file that all of them use
 *   has a filled mark; a file that some use has a ring; small pips in the
 *   color of each selected file show which ones use it.
 * - Files from Finder drop on the map. The new node comes in from the bottom
 *   with its links.
 */
import { kernel } from '@rumi/app-sdk';
import {
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { create } from 'zustand';
import { reducedMotion } from '../motion/spring.ts';
import { invalidateGraph, loadGraph, loadMentions, type RepoGraph } from '../repo/graph.ts';
import { Glyph } from '../ui/icons.tsx';
import { openFile } from './docs.ts';
import { DropVeil } from './files/DropViews.tsx';
import { useFileDrop } from './files/drop.ts';
import { dropFolder } from './files/model.ts';
import { modeOf, openFileMenu, selectPath, useFx, useMany, useSelection } from './files/store.ts';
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
  /** A file that only names this one in its text (no import): the link is dashed. */
  names?: boolean;
  /** A cluster: the selected files that this file links with. */
  who?: string[];
  /** A cluster: how many of the selected files this one links with. */
  share?: 'all' | 'some' | 'one';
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
  /** Files that name the center in their text. They show only when no import links to it. */
  mentions: readonly string[] = [],
): { nodes: OrbitNode[]; moreUses: number; moreBy: number } {
  const uses = [
    ...new Set(edges.filter((e) => e.from === center && e.to !== center).map((e) => e.to)),
  ].sort();
  const linked = [
    ...new Set(edges.filter((e) => e.to === center && e.from !== center).map((e) => e.from)),
  ]
    .filter((p) => !uses.includes(p))
    .sort();
  // A file with no links at all shows the files that name it.
  const named =
    uses.length === 0 && linked.length === 0
      ? [...new Set(mentions.filter((p) => p !== center))].sort()
      : [];
  const usedBy = [...linked, ...named];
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
    nodes.push({
      path: p,
      side: 'by',
      angle: ba[i] as number,
      ring: 1,
      via: null,
      ...(named.includes(p) ? { names: true } : {}),
    });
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

/** The most selected files that the cluster draws; the others count in the caption. */
export const MAX_MEMBERS = 8;

/**
 * The places of the files around several selected files (a cluster).
 * The files that the selection uses go to the right, the files that use the
 * selection go to the left. A file that links with more of the selected files
 * comes first, so the shared ones are always in view. Pure, for the tests.
 */
export function orbitOfMany(
  selected: readonly string[],
  edges: ReadonlyArray<{ from: string; to: string }>,
): { members: string[]; nodes: OrbitNode[]; moreUses: number; moreBy: number; hidden: number } {
  const members = [...new Set(selected)].slice(0, MAX_MEMBERS);
  const set = new Set(members);
  const collect = (side: 'uses' | 'by') => {
    const map = new Map<string, Set<string>>();
    for (const e of edges) {
      const member = side === 'uses' ? e.from : e.to;
      const other = side === 'uses' ? e.to : e.from;
      if (!set.has(member) || set.has(other)) continue;
      const who = map.get(other) ?? new Set<string>();
      who.add(member);
      map.set(other, who);
    }
    return [...map.entries()]
      .map(([path, who]) => ({ path, who: members.filter((m) => who.has(m)) }))
      .sort((a, b) => b.who.length - a.who.length || a.path.localeCompare(b.path));
  };
  const uses = collect('uses');
  const by = collect('by');
  // A file that is both used and a user stays on the side that it links most.
  const bySet = new Set(by.map((x) => x.path));
  const usesOnly = uses.filter(
    (x) =>
      !bySet.has(x.path) || x.who.length >= (by.find((b) => b.path === x.path)?.who.length ?? 0),
  );
  const usesSet = new Set(usesOnly.map((x) => x.path));
  const byOnly = by.filter((x) => !usesSet.has(x.path));
  const shownUses = usesOnly.slice(0, MAX_SIDE);
  const shownBy = byOnly.slice(0, MAX_SIDE);
  const spread = (n: number, from: number, to: number) =>
    Array.from({ length: n }, (_, i) =>
      n === 1 ? (from + to) / 2 : from + ((to - from) * i) / (n - 1),
    );
  const shareOf = (n: number): 'all' | 'some' | 'one' =>
    members.length > 1 && n === members.length ? 'all' : n > 1 ? 'some' : 'one';
  const nodes: OrbitNode[] = [];
  const ua = spread(
    shownUses.length,
    shownUses.length > 2 ? -50 : -26,
    shownUses.length > 2 ? 50 : 26,
  );
  shownUses.forEach((x, i) => {
    nodes.push({
      path: x.path,
      side: 'uses',
      angle: ua[i] as number,
      ring: 1,
      via: null,
      who: x.who,
      share: shareOf(x.who.length),
    });
  });
  const ba = spread(shownBy.length, shownBy.length > 2 ? 130 : 154, shownBy.length > 2 ? 230 : 206);
  shownBy.forEach((x, i) => {
    nodes.push({
      path: x.path,
      side: 'by',
      angle: ba[i] as number,
      ring: 1,
      via: null,
      who: x.who,
      share: shareOf(x.who.length),
    });
  });
  return {
    members,
    nodes,
    moreUses: Math.max(0, usesOnly.length - shownUses.length),
    moreBy: Math.max(0, byOnly.length - shownBy.length),
    hidden: Math.max(0, selected.length - members.length),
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

/** The color of the nth selected file: the same in Orbit and in Blueprint. */
export const memberColor = (i: number): string =>
  `var(${['--rgit-sky', '--rgit-lav', '--rgit-apr', '--rgit-peach', '--rgit-mint'][i % 5]})`;

/** The places of the selected files inside the dashed ring: one, two side by side, or a circle. */
function clusterPlaces(
  n: number,
  cx: number,
  cy: number,
  r: number,
): Array<readonly [number, number]> {
  if (n === 1) return [[cx, cy]];
  if (n === 2)
    return [
      [cx - r * 0.85, cy],
      [cx + r * 0.85, cy],
    ];
  return Array.from({ length: n }, (_, i) => {
    const a = -Math.PI / 2 + (i * 2 * Math.PI) / n;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)] as const;
  });
}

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
  const [mentions, setMentions] = useState<string[]>([]);
  const tabs = useCode((s) => s.tabs);
  const fresh = useFx((s) => s.fresh);
  const many = useMany(repoId);
  const { status } = useGitStatus(repoId);

  useEffect(() => {
    let live = true;
    setError(null);
    loadGraph(repoId).then(
      (g) => live && setGraph(g),
      () => live && setError('Moss could not read the links of the files.'),
    );
    return () => {
      live = false;
    };
  }, [repoId]);

  // The graph reads again when files come in, go or move (not on each save), after a short wait.
  useEffect(() => {
    let timer = 0;
    const off = kernel.onEvent((e) => {
      if (e.event !== 'fs.changed') return;
      const d = e.data as { repoId?: string; kind?: string };
      if (
        d.repoId !== repoId ||
        !(d.kind === 'create' || d.kind === 'rename' || d.kind === 'remove')
      )
        return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        invalidateGraph(repoId);
        loadGraph(repoId).then(setGraph, () => {});
      }, 500);
    });
    return () => {
      off();
      window.clearTimeout(timer);
    };
  }, [repoId]);

  // A file that no import links to shows the files that name it (an image, a data file).
  useEffect(() => {
    if (!graph || !path || many || graph.edges.some((e) => e.from === path || e.to === path)) {
      setMentions((m) => (m.length ? [] : m));
      return;
    }
    let live = true;
    loadMentions(repoId, path).then(
      (p) => live && setMentions(p),
      () => live && setMentions([]),
    );
    return () => {
      live = false;
    };
  }, [graph, path, many, repoId]);

  const group = useMemo(
    () => (graph && many ? orbitOfMany(many, graph.edges) : null),
    [graph, many],
  );
  const layout = useMemo(
    () => group ?? (graph && path ? orbitOf(path, graph.edges, mentions) : null),
    [graph, path, mentions, group],
  );
  const members = group?.members ?? null;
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
  // The selected files of a cluster sit in a small ring in the middle.
  const rm = compact ? Math.min(13, H * 0.14) : big ? 26 : 17;
  const spots = members ? clusterPlaces(members.length, cx, cy, rm) : [];
  const memberAt = new Map<string, readonly [number, number]>();
  members?.forEach((m, i) => {
    memberAt.set(m, spots[i] as readonly [number, number]);
  });
  const hullRx = compact ? rm + 14 : rm + 18;
  const hullRy = compact ? Math.min(rm + 12, H * 0.3) : rm + 18;
  const centerName = path ? shortName(path) : '';
  const pillW = centerName.length * 6.4 + 22;

  const go = (n: OrbitNode) => {
    useOrbitFly.setState({ side: n.side, at: Date.now(), path: n.path });
    selectPath(repoId, n.path, 'one');
    void openFile(repoId, n.path);
  };
  // ⌘-click or ⇧-click adds a file to the selection. The file in front joins first.
  const pickNode = (n: OrbitNode, e: ReactMouseEvent | KeyboardEvent) => {
    const mode = modeOf(e);
    if (mode === 'one') return go(n);
    const sel = useSelection.getState();
    if (!(sel.repoId === repoId && sel.paths.length > 0))
      useSelection.setState({ repoId, paths: path ? [path] : [], anchor: path });
    selectPath(repoId, n.path, 'toggle');
  };
  const pickMember = (m: string) => {
    selectPath(repoId, m, 'one');
    void openFile(repoId, m);
  };
  const menu = (e: ReactMouseEvent, p: string) => {
    e.preventDefault();
    openFileMenu({ repoId, path: p, kind: 'file', x: e.clientX, y: e.clientY });
  };

  const target = useCallback(
    () => ({
      folder: dropFolder(path),
      note: path ? `next to ${base(path)}` : 'the top folder of the repo',
    }),
    [path],
  );
  const drop = useFileDrop(repoId, target);
  const title = members ? `${members.length} files` : path ? base(path) : 'no file';

  return (
    <section
      className={`rumi-orbit ${big ? 'is-large' : ''} ${compact ? 'is-compact' : ''} ${members ? 'is-cluster' : ''}`}
      aria-label="Orbit map"
      data-testid="moss-orbit"
      // A compact orbit is as tall as its map, or as its note when there is no map.
      style={compact ? { width: W } : { width: W, height: H + 72 }}
      {...drop.props}
    >
      {compact ? null : (
        <div className="rumi-orbit-head">
          <Glyph name="orbit" size={15} />
          <b>Orbit</b>
          <small>{title}</small>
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
      {!path && !members ? (
        <p className="rumi-moss-note">Open a file: its links show here.</p>
      ) : null}
      {path && !members && layout && layout.nodes.length === 0 ? (
        <p className="rumi-moss-note">
          {base(path)} has no links to other files of the repo, and no file names it.
        </p>
      ) : null}
      {members && layout && layout.nodes.length === 0 ? (
        <p className="rumi-moss-note">These files have no links to other files of the repo.</p>
      ) : null}
      {/* biome-ignore lint/a11y/useSemanticElements: an SVG can not be a fieldset; its nodes are buttons */}
      <svg
        width={W}
        height={H}
        viewBox={`0 0 ${W} ${H}`}
        role="group"
        aria-label={
          members
            ? `The links of ${members.length} selected files`
            : `The links of ${path ?? 'no file'}`
        }
        className={`rfil-under ${drop.over ? 'is-over' : ''}`}
      >
        <ellipse cx={cx} cy={cy} rx={ring(1).rx} ry={ring(1).ry} className="rumi-orbit-ring" />
        <ellipse
          cx={cx}
          cy={cy}
          rx={ring(2).rx}
          ry={ring(2).ry}
          className="rumi-orbit-ring is-outer"
        />
        {(layout?.nodes ?? []).flatMap((n) => {
          const [x, y] = place.get(n.path) as readonly [number, number];
          const isFresh = fresh[n.path] !== undefined;
          const cls = `rumi-orbit-link is-${n.side} ${n.names ? 'is-names' : ''} ${n.share ? `is-${n.share}` : ''} ${isFresh ? 'is-fresh' : ''}`;
          if (n.who && memberAt.size) {
            return n.who.map((w) => {
              const [fx, fy] = memberAt.get(w) ?? [cx, cy];
              return (
                <line key={`l:${n.path}:${w}`} x1={fx} y1={fy} x2={x} y2={y} className={cls} />
              );
            });
          }
          const [fx, fy] = n.via ? (place.get(n.via) ?? [cx, cy]) : [cx, cy];
          return [<line key={`l:${n.path}`} x1={fx} y1={fy} x2={x} y2={y} className={cls} />];
        })}
        {members ? (
          <>
            <ellipse cx={cx} cy={cy} rx={hullRx} ry={hullRy} className="rorb-hull" />
            {members.map((m, i) => {
              const [x, y] = memberAt.get(m) as readonly [number, number];
              return (
                // biome-ignore lint/a11y/useSemanticElements: an SVG node can not be a button element
                <g
                  key={m}
                  className="rorb-member"
                  style={{
                    transform: `translate(${x}px, ${y}px)`,
                    ['--mc' as string]: memberColor(i),
                  }}
                  role="button"
                  tabIndex={0}
                  aria-label={`${m}, selected. Look at it alone.`}
                  onClick={() => pickMember(m)}
                  onContextMenu={(e) => menu(e, m)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      pickMember(m);
                    }
                  }}
                  data-fpath={m}
                  data-testid={`moss-orbit-member-${m}`}
                >
                  <title>{m}</title>
                  <circle r={compact ? 8 : 11} className="rorb-disc" />
                  <text y={compact ? 3 : 4} textAnchor="middle" className="rorb-initial">
                    {(base(m)[0] ?? '?').toUpperCase()}
                  </text>
                </g>
              );
            })}
            {compact ? null : (
              <>
                <text x={cx} y={cy - hullRy - 7} textAnchor="middle" className="rorb-caption">
                  {members.length} files
                  {group && group.hidden > 0 ? ` · ${group.hidden} more not shown` : ''}
                </text>
                <text x={cx} y={cy + hullRy + 15} textAnchor="middle" className="rorb-names">
                  {members.map(shortName).join(' · ').slice(0, 38)}
                </text>
              </>
            )}
          </>
        ) : compact ? (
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
          // A cluster shows short names (no extension), so the label and its pips fit the map.
          const shown = compact || members ? shortName(n.path) : base(n.path);
          const room = shown.length * 6.3 + 14 + (n.who && !compact ? n.who.length * 8 : 0);
          const flip = (side === 'right' && x + room > W - 4) || (side === 'left' && x - room < 4);
          const lside = flip ? (side === 'right' ? 'left' : 'right') : side;
          // A compact orbit puts each label over or under its dot, inside the map.
          const name = shown;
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
          const isFresh = fresh[n.path] !== undefined;
          const arrive = isFresh
            ? ({
                ['--dx' as string]: `${cx - x}px`,
                ['--dy' as string]: `${H + 12 - y}px`,
              } as CSSProperties)
            : undefined;
          const share = n.share ?? 'one';
          const kindOf = n.who
            ? `${n.who.length} of ${members?.length ?? n.who.length} selected files`
            : n.names
              ? 'names'
              : n.side === 'uses'
                ? 'used by'
                : n.side === 'by'
                  ? 'uses'
                  : 'linked to';
          return (
            // biome-ignore lint/a11y/useSemanticElements: an SVG node can not be a button element
            <g
              key={n.path}
              className={`rumi-orbit-node is-${n.side} ${isOpen ? 'is-open' : ''} ${n.names ? 'is-names' : ''} ${members ? `is-${share}` : ''}`}
              style={{ transform: `translate(${x}px, ${y}px)` }}
              role="button"
              tabIndex={0}
              aria-label={
                n.who
                  ? `${n.path}, used by or using ${kindOf}. Open it.`
                  : `${n.path}, ${kindOf} ${base(path ?? '')}. Open it.`
              }
              onClick={(e) => pickNode(n, e)}
              onContextMenu={(e) => menu(e, n.path)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  pickNode(n, e);
                }
              }}
              data-fpath={n.path}
              data-testid={`moss-orbit-${n.path}`}
            >
              <g className={isFresh ? 'rorb-in' : undefined} style={arrive}>
                <title>{n.path}</title>
                <circle r={compact ? 11 : 14} className="rumi-orbit-hit" />
                <circle
                  r={
                    share === 'all'
                      ? compact
                        ? 6
                        : 7.5
                      : n.ring === 2
                        ? compact
                          ? 3.2
                          : 4
                        : compact
                          ? 4.5
                          : 5.5
                  }
                  className="rumi-orbit-dot"
                />
                {changed.has(n.path) ? (
                  <circle cx={5} cy={-5} r={2.6} className="rumi-orbit-mod" />
                ) : null}
                <text x={lx} y={ly} textAnchor={anchor} className="rumi-orbit-label">
                  {name}
                  {n.who && members && !compact ? (
                    <>
                      {' '}
                      {members.map((m, i) => (
                        <tspan key={m} style={{ fill: memberColor(i) }}>
                          {n.who?.includes(m) ? '●' : '○'}
                        </tspan>
                      ))}
                    </>
                  ) : null}
                </text>
              </g>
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
      {drop.over ? (
        <DropVeil
          folder={drop.over.folder}
          note={drop.over.note}
          count={drop.over.count}
          placement={compact ? 'top' : 'bottom'}
        />
      ) : null}
      {compact ? null : (
        <div className="rumi-orbit-foot">
          {members ? (
            <>
              <span>
                <i className="rorb-key is-all" /> shared by all
              </span>
              <span>
                <i className="rorb-key is-some" /> shared by some
              </span>
              <span>
                <i className="is-closed" /> one file
              </span>
            </>
          ) : (
            <>
              <span>
                <i className="is-uses" /> uses
              </span>
              <span>
                <i className="is-by" /> used by
              </span>
              <span>
                <i className="is-closed" /> not open
              </span>
              {layout?.nodes.some((n) => n.names) ? (
                <span>
                  <i className="rorb-key is-names" /> names it
                </span>
              ) : null}
            </>
          )}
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
