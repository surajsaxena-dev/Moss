/**
 * The panel view "Profile": the flame view of a run with a profile, and two
 * runs side by side.
 *
 * - The flame view is an icicle: the root on top, the functions that it
 *   calls below it. The width of a frame is its share of the time. One
 *   canvas draws it; a frame under 1 px does not draw.
 * - The functions of the repo have the colors of the accent; the runtime
 *   and native code are grey.
 * - Hover shows the name, the place, the time and the share. A click zooms
 *   into a frame (the trail on top goes back); a double-click opens the
 *   file at the line. The keys: arrows move, Return zooms, O opens.
 * - Compare two runs: each function, its share before and after, and a bar
 *   of the change (green: a smaller share, red: a larger share).
 *
 * The canvas draws only when its data, its size, the theme or the frame
 * under the pointer changes.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { fonts } from '../design/index.ts';
import { Wait } from '../ui/fx/index.ts';
import { Glyph } from '../ui/icons.tsx';
import {
  baseName,
  type DebugInfo,
  diffProfiles,
  type FlameChange,
  type FlameNode,
  keyedBy,
  loadProfile,
  type Profile,
  runsOfRepo,
  setStartMode,
  stopRun,
  useDebug,
} from './debug.ts';
import { showDebugSide } from './debugkeys.ts';
import { openFile } from './docs.ts';
import { ideDef } from './ides.ts';
import { themeOf, useMoss } from './moss.ts';
import { useCode } from './store.ts';
import { themeDef } from './themes.ts';

const ROW = 20;
const MAX_DEPTH = 120;

// ---------------------------------------------------------------------------
// Pure parts (test/debug.test.ts checks them)

/** A frame of the flame view: its node, its place in pixels, its depth, and the index of its parent. */
export interface FlameRect {
  node: FlameNode;
  x: number;
  w: number;
  depth: number;
  parent: number;
}

/**
 * The frames of an icicle for a width in pixels. The root is on top. Each
 * child is under its parent, from the left, as wide as its share of the
 * time. A frame under 1 px (and all under it) does not show.
 */
export function flameLayout(root: FlameNode, width: number, maxDepth = MAX_DEPTH): FlameRect[] {
  const out: FlameRect[] = [];
  if (!(root.total > 0) || !(width > 0)) return out;
  const scale = width / root.total;
  const todo: Array<[FlameNode, number, number, number]> = [[root, 0, 0, -1]];
  while (todo.length > 0) {
    const [n, x, depth, parent] = todo.pop() as [FlameNode, number, number, number];
    const w = n.total * scale;
    if (w < 1) continue;
    const index = out.length;
    out.push({ node: n, x, w, depth, parent });
    if (depth >= maxDepth) continue;
    let cx = x;
    const kids: Array<[FlameNode, number, number, number]> = [];
    for (const c of n.children) {
      kids.push([c, cx, depth + 1, index]);
      cx += c.total * scale;
    }
    for (let i = kids.length - 1; i >= 0; i--)
      todo.push(kids[i] as [FlameNode, number, number, number]);
  }
  return out;
}

/** The frame at a point of the canvas, or -1. */
export function flameHit(rects: readonly FlameRect[], x: number, y: number, row = ROW): number {
  const depth = Math.floor(y / row);
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i] as FlameRect;
    if (r.depth === depth && x >= r.x && x < r.x + r.w) return i;
  }
  return -1;
}

/** The nodes from a frame up to the root of the layout (the root not in it), the root side first. */
export function flamePath(rects: readonly FlameRect[], index: number): FlameNode[] {
  const out: FlameNode[] = [];
  for (let i = index; i > 0; i = rects[i]?.parent ?? 0) {
    const r = rects[i];
    if (!r) break;
    out.unshift(r.node);
  }
  return out;
}

function rgbOf(color: string): [number, number, number] {
  const c = color.trim();
  if (c.startsWith('#')) {
    const h = c.length === 4 ? [...c.slice(1)].map((x) => x + x).join('') : c.slice(1, 7);
    const n = Number.parseInt(h, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const m = /rgba?\(([^)]+)\)/.exec(c);
  const [r = 0, g = 0, b = 0] = (m?.[1] ?? '').split(',').map((x) => Number.parseFloat(x));
  return [r, g, b];
}

/** A color between two colors: 0 gives the first, 1 the second. */
export function mixColor(a: string, b: string, t: number): string {
  const x = rgbOf(a);
  const y = rgbOf(b);
  const k = Math.min(1, Math.max(0, t));
  const ch = (i: 0 | 1 | 2) => Math.round(x[i] + (y[i] - x[i]) * k);
  return `rgb(${ch(0)}, ${ch(1)}, ${ch(2)})`;
}

/** The light of a color (0 dark, 1 light), for the color of the text on it. */
export function lightOf(color: string): number {
  const [r, g, b] = rgbOf(color.startsWith('rgb(') ? color.replace('rgb(', 'rgba(') : color);
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

function hashOf(text: string): number {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) >>> 0;
  return h;
}

export interface FlamePalette {
  accent: string;
  surface: string;
  grey: string;
}

/** The color of a frame: the accent family for a file of the repo, grey for the runtime. */
export function flameFill(node: FlameNode, p: FlamePalette): string {
  if (!node.file) return mixColor(p.grey, p.surface, 0.3 + (hashOf(node.name) % 3) * 0.1);
  return mixColor(p.accent, p.surface, 0.08 + (hashOf(node.file) % 5) * 0.1);
}

/** "12 ms", "1.4 s" or "320 samples". */
export function amountText(n: number, unit: Profile['unit']): string {
  if (unit === 'samples') return `${Math.round(n)} ${Math.round(n) === 1 ? 'sample' : 'samples'}`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10_000 ? 0 : 2)} s`;
  return `${n < 10 ? n.toFixed(1) : Math.round(n)} ms`;
}

/** "34.2%". */
export function shareText(share: number): string {
  const p = share * 100;
  return `${p < 10 ? p.toFixed(1) : Math.round(p)}%`;
}

const placeOf = (n: FlameNode) =>
  n.file ? `${n.file}${n.line > 0 ? `:${n.line}` : ''}` : 'runtime or native code';

// ---------------------------------------------------------------------------

export function FlamePanel({ repoId }: { repoId: string }) {
  const runsAll = useDebug((s) => s.runs);
  const runs = useMemo(
    () => runsOfRepo(runsAll, repoId).filter((r) => r.mode === 'profile'),
    [runsAll, repoId],
  );
  const ended = runs.filter((r) => r.state === 'ended');
  const [chosen, setChosen] = useState<string | null>(null);
  const [against, setAgainst] = useState<string | null>(null);
  const ide = useCode((s) => s.ide);
  const current = ended.find((r) => r.id === chosen) ?? ended[0] ?? null;
  const other = ended.find((r) => r.id === against && r.id !== current?.id) ?? null;
  const runningNow = runs.find((r) => r.state !== 'ended') ?? null;

  if (runs.length === 0) {
    return (
      <div className="rumi-flame is-empty" data-testid="flame-panel">
        <div className="rumi-debug-empty">
          <Glyph name="flame" size={22} />
          <p>
            No profile yet. Start a run in the mode Profile: Moss takes a CPU profile of the
            program, and its flame view shows here when it ends.
          </p>
          <button
            type="button"
            className="rumi-moss-button"
            onClick={() => {
              setStartMode(repoId, 'profile');
              showDebugSide(ideDef(ide));
            }}
            data-testid="flame-start"
          >
            <Glyph name="flame" size={13} /> Choose Profile in Run and Debug
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="rumi-flame" data-testid="flame-panel">
      <nav className="rumi-flame-runs" aria-label="Runs with a profile">
        <p className="rumi-debug-sec-label">Profiles</p>
        <ul>
          {runs.map((r) => {
            const n = ended.indexOf(r) + 1;
            const on = r.id === current?.id;
            return (
              <li key={r.id}>
                <button
                  type="button"
                  className={`rumi-flame-run ${on ? 'is-on' : ''} ${r.id === other?.id ? 'is-other' : ''}`}
                  aria-current={on ? 'true' : undefined}
                  disabled={r.state !== 'ended'}
                  onClick={() => setChosen(r.id)}
                  title={r.program}
                  data-testid={r.state === 'ended' ? `flame-run-${n}` : 'flame-run-live'}
                >
                  <span className="rumi-flame-run-name">{baseName(r.program)}</span>
                  <span className="rumi-flame-run-when">
                    {r.state === 'ended' ? (
                      new Date(r.startedAt).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                        second: '2-digit',
                      })
                    ) : (
                      <Wait activity="running">taking a profile…</Wait>
                    )}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
        {runningNow ? (
          <button
            type="button"
            className="rumi-moss-link rumi-flame-stop"
            onClick={() => void stopRun(runningNow.id)}
          >
            <Glyph name="stop" size={11} /> Stop the run
          </button>
        ) : null}
      </nav>
      {current ? (
        <FlameMain
          key={current.id}
          repoId={repoId}
          run={current}
          other={other}
          runs={ended}
          onAgainst={setAgainst}
          ide={ide}
        />
      ) : (
        <div className="rumi-debug-empty">
          <p>The program runs. Its flame view shows when it ends.</p>
        </div>
      )}
    </div>
  );
}

function FlameMain({
  repoId,
  run,
  other,
  runs,
  onAgainst,
  ide,
}: {
  repoId: string;
  run: DebugInfo;
  other: DebugInfo | null;
  runs: DebugInfo[];
  onAgainst(id: string | null): void;
  ide: string;
}) {
  const profile = useDebug((s) => s.profiles[run.id]);
  const [failed, setFailed] = useState(false);
  const [zoom, setZoom] = useState<FlameNode[]>([]);

  useEffect(() => {
    if (profile) return;
    let live = true;
    void loadProfile(run.id).then((p) => {
      if (live && !p) setFailed(true);
    });
    return () => {
      live = false;
    };
  }, [run.id, profile]);

  const others = runs.filter((r) => r.id !== run.id);
  return (
    <div className="rumi-flame-main">
      <div className="rumi-flame-head">
        <nav className="rumi-flame-trail" aria-label="The frames that you zoomed into">
          <button
            type="button"
            className={zoom.length === 0 ? 'is-on' : ''}
            onClick={() => setZoom([])}
            data-testid="flame-zoom-all"
          >
            All
          </button>
          {keyedBy(zoom, (n) => n.name).map(({ item: n, key }, i) => (
            <span key={key} className="rumi-flame-trail-part">
              <Glyph name="chevron-right" size={10} />
              <button
                type="button"
                className={i === zoom.length - 1 ? 'is-on' : ''}
                onClick={() => setZoom(zoom.slice(0, i + 1))}
                title={placeOf(n)}
              >
                {n.name}
              </button>
            </span>
          ))}
        </nav>
        <span className="flex-1" />
        {profile ? (
          <span className="rumi-debug-quiet-inline">
            {amountText(profile.total, profile.unit)} · {profile.samples} samples
          </span>
        ) : null}
        {others.length > 0 ? (
          <label className="rumi-flame-against">
            <span>Compare with</span>
            <select
              className="rumi-moss-select"
              value={other?.id ?? ''}
              onChange={(e) => onAgainst(e.target.value || null)}
              data-testid="flame-compare-select"
            >
              <option value="">No other run</option>
              {others.map((r) => (
                <option key={r.id} value={r.id}>
                  {baseName(r.program)} ·{' '}
                  {new Date(r.startedAt).toLocaleTimeString([], {
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                  })}
                </option>
              ))}
            </select>
          </label>
        ) : null}
      </div>
      {other ? (
        <FlameCompare repoId={repoId} a={other} b={run} />
      ) : profile ? (
        <FlameView repoId={repoId} profile={profile} zoom={zoom} onZoom={setZoom} ide={ide} />
      ) : (
        <p className="rumi-debug-quiet">
          {failed ? (
            'This run has no profile. The program can end before Moss reads it.'
          ) : (
            <Wait activity="reading">Moss reads the profile…</Wait>
          )}
        </p>
      )}
    </div>
  );
}

function FlameView({
  repoId,
  profile,
  zoom,
  onZoom,
  ide,
}: {
  repoId: string;
  profile: Profile;
  zoom: FlameNode[];
  onZoom(path: FlameNode[]): void;
  ide: string;
}) {
  const wrap = useRef<HTMLDivElement | null>(null);
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const [width, setWidth] = useState(0);
  const [hover, setHover] = useState<{ i: number; x: number; y: number } | null>(null);
  const [focus, setFocus] = useState(0);
  const [focused, setFocused] = useState(false);
  const theme = useMoss((s) => themeOf(ide, s));
  const root = zoom.at(-1) ?? profile.root;
  const rects = useMemo(() => flameLayout(root, width), [root, width]);
  const rows = rects.reduce((m, r) => Math.max(m, r.depth + 1), 1);
  const height = rows * ROW;

  useLayoutEffect(() => {
    const el = wrap.current;
    if (!el) return;
    setWidth(el.clientWidth);
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Draw: only when the frames, the size, the theme or the marked frame change.
  useEffect(() => {
    const c = canvas.current;
    const ctx = c?.getContext('2d');
    if (!c || !ctx || width <= 0) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.round(width * dpr);
    c.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const th = themeDef(theme);
    const chrome = th.chrome;
    const palette: FlamePalette = {
      accent: chrome.accent,
      surface: chrome.surface,
      grey: chrome.ink3,
    };
    const darkText = th.dark ? chrome.bedrock : chrome.ink;
    const lightText = th.dark ? chrome.ink : '#ffffff';
    ctx.font = `500 11px ${fonts.ui}`;
    ctx.textBaseline = 'middle';
    const marked = hover?.i ?? (focused ? focus : -1);
    rects.forEach((r, i) => {
      const fill = flameFill(r.node, palette);
      const y = r.depth * ROW;
      ctx.fillStyle = fill;
      ctx.beginPath();
      ctx.roundRect(r.x + 0.5, y + 0.5, Math.max(0.5, r.w - 1), ROW - 2, Math.min(4, r.w / 2));
      ctx.fill();
      if (i === marked) {
        ctx.strokeStyle = chrome.ink;
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
      if (r.w > 34) {
        const chars = Math.floor((r.w - 10) / 6.4);
        const name =
          r.node.name.length > chars
            ? `${r.node.name.slice(0, Math.max(1, chars - 1))}…`
            : r.node.name;
        ctx.fillStyle = lightOf(fill) > 0.55 ? darkText : lightText;
        ctx.fillText(name, r.x + 5, y + ROW / 2 - 0.5);
      }
    });
  }, [rects, width, height, theme, hover, focus, focused]);

  const at = (e: React.PointerEvent | React.MouseEvent) => {
    const box = canvas.current?.getBoundingClientRect();
    if (!box) return -1;
    return flameHit(rects, e.clientX - box.left, e.clientY - box.top);
  };

  const zoomInto = (i: number) => {
    const r = rects[i];
    if (!r) return;
    if (i === 0) onZoom(zoom.slice(0, -1));
    else onZoom([...zoom, ...flamePath(rects, i)]);
    setFocus(0);
    setHover(null);
  };

  const openAt = (i: number) => {
    const n = rects[i]?.node;
    if (n?.file) void openFile(repoId, n.file, n.line > 0 ? n.line : undefined);
  };

  const moveFocus = (key: string) => {
    const now = rects[focus];
    if (!now) return setFocus(0);
    let next = -1;
    if (key === 'ArrowUp') next = now.parent;
    else if (key === 'ArrowDown') next = rects.findIndex((r) => r.parent === focus);
    else {
      const row = rects
        .map((r, i) => ({ r, i }))
        .filter((x) => x.r.depth === now.depth)
        .sort((p, q) => p.r.x - q.r.x);
      const k = row.findIndex((x) => x.i === focus);
      next = row[k + (key === 'ArrowRight' ? 1 : -1)]?.i ?? -1;
    }
    if (next >= 0) setFocus(next);
  };

  const tip = hover ?? null;
  const tipRect = tip ? rects[tip.i] : focused ? rects[focus] : undefined;
  const tipNode = tipRect?.node ?? null;
  const total = profile.total || 1;

  return (
    <div ref={wrap} className="rumi-flame-wrap" data-testid="flame-view">
      <canvas
        ref={canvas}
        className="rumi-flame-canvas"
        style={{ width, height }}
        tabIndex={0}
        role="img"
        aria-label={`Flame view of ${rects.length} frames. Arrows move, Return zooms into a frame, O opens its file.`}
        onPointerMove={(e) => {
          const i = at(e);
          const box = wrap.current?.getBoundingClientRect();
          if (i < 0 || !box) setHover(null);
          else
            setHover({
              i,
              x: e.clientX - box.left,
              y: e.clientY - box.top + (wrap.current?.scrollTop ?? 0),
            });
        }}
        onPointerLeave={() => setHover(null)}
        onClick={(e) => {
          const i = at(e);
          if (i >= 0 && e.detail === 1) zoomInto(i);
        }}
        onDoubleClick={(e) => {
          const i = at(e);
          if (i >= 0) openAt(i);
        }}
        onKeyDown={(e) => {
          if (e.key.startsWith('Arrow')) {
            e.preventDefault();
            setFocused(true);
            moveFocus(e.key);
          } else if (e.key === 'Enter') {
            e.preventDefault();
            zoomInto(focus);
          } else if (e.key === 'o' || e.key === 'O') {
            e.preventDefault();
            openAt(focus);
          } else if (e.key === 'Escape' && zoom.length > 0) {
            e.preventDefault();
            onZoom(zoom.slice(0, -1));
          }
        }}
        onFocus={(e) => {
          // A click gives the focus too: the frame of the keys shows only for the focus of the keys.
          setFocused(e.currentTarget.matches(':focus-visible'));
          setFocus((f) => (rects[f] ? f : 0));
        }}
        onBlur={() => setFocused(false)}
        data-testid="flame-canvas"
      />
      {tipNode && tipRect ? (
        <div
          className="rumi-flame-tip"
          role="status"
          style={{
            left: Math.min(Math.max(8, (tip?.x ?? tipRect.x + 8) + 14), Math.max(8, width - 300)),
            top: (tip?.y ?? tipRect.depth * ROW + ROW) + 14,
          }}
        >
          <b>{tipNode.name}</b>
          <span className="rumi-flame-tip-place">{placeOf(tipNode)}</span>
          <span>
            self {amountText(tipNode.self, profile.unit)} · total{' '}
            {amountText(tipNode.total, profile.unit)}
          </span>
          <span className="rumi-flame-tip-share">
            {shareText(tipNode.total / total)} of the run
          </span>
        </div>
      ) : null}
    </div>
  );
}

function FlameCompare({ repoId, a, b }: { repoId: string; a: DebugInfo; b: DebugInfo }) {
  const [changes, setChanges] = useState<FlameChange[] | null>(null);
  // The older run is "before", the newer run is "after".
  const [before, after] = a.startedAt <= b.startedAt ? [a, b] : [b, a];

  useEffect(() => {
    let live = true;
    setChanges(null);
    void Promise.all([loadProfile(before.id), loadProfile(after.id)]).then(async ([x, y]) => {
      if (!x || !y) {
        if (live) setChanges([]);
        return;
      }
      const list = await diffProfiles(repoId, before.id, after.id);
      if (live) setChanges(list);
    });
    return () => {
      live = false;
    };
  }, [repoId, before.id, after.id]);

  const most = Math.max(0.0001, ...(changes ?? []).map((c) => Math.abs(c.after - c.before)));
  const time = (r: DebugInfo) =>
    new Date(r.startedAt).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  return (
    <section
      className="rumi-flame-compare"
      aria-label="Two runs side by side"
      data-testid="flame-compare"
    >
      <p className="rumi-flame-compare-head">
        <b>{time(before)}</b> <Glyph name="chevron-right" size={10} /> <b>{time(after)}</b>
        <span className="rumi-debug-quiet-inline">the share of the time of each function</span>
      </p>
      {changes === null ? (
        <p className="rumi-debug-quiet">Moss compares the two profiles…</p>
      ) : changes.length === 0 ? (
        <p className="rumi-debug-quiet">No function changed its share of the time.</p>
      ) : (
        <ul className="rumi-flame-changes">
          {changes.map((c) => {
            const d = c.after - c.before;
            const size = `${Math.max(2, (Math.abs(d) / most) * 50)}%`;
            return (
              <li key={`${c.name}:${c.file ?? ''}:${c.line}`} className="rumi-flame-change">
                <span className="rumi-flame-change-name" title={c.name}>
                  {c.name}
                </span>
                {c.file ? (
                  <button
                    type="button"
                    className="rumi-debug-link rumi-flame-change-place"
                    onClick={() =>
                      void openFile(repoId, c.file as string, c.line > 0 ? c.line : undefined)
                    }
                    title={`${c.file}:${c.line}`}
                  >
                    {baseName(c.file)}
                    {c.line > 0 ? `:${c.line}` : ''}
                  </button>
                ) : (
                  <span className="rumi-flame-change-place rumi-debug-quiet-inline">runtime</span>
                )}
                <span className="rumi-flame-change-shares">
                  {shareText(c.before)} → {shareText(c.after)}
                </span>
                <span
                  className={`rumi-flame-change-bar ${d < 0 ? 'is-faster' : 'is-slower'}`}
                  role="img"
                  aria-label={d < 0 ? 'A smaller share: faster' : 'A larger share: slower'}
                >
                  <i style={d < 0 ? { right: '50%', width: size } : { left: '50%', width: size }} />
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
