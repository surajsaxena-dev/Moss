/**
 * The run river of Atman and Zeal: each run of the console on a line of
 * time, in the color of its cell. A larger drop ran longer; red is an error.
 *
 * - Click a run: the Variable Explorer shows the values after that run, and
 *   the change since the run before (VarSnapshot).
 * - Option-click a second run: compare the two runs, value by value.
 * - "Made from": where a value came from, read from the code of the runs
 *   (lineage.ts). Nothing runs to draw it.
 *
 * The newest run flows in from the right, once. Nothing moves in a loop.
 */
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { reducedMotion } from '../motion/spring.ts';
import { Glyph } from '../ui/icons.tsx';
import { type Session, useJupyter, type VarRow } from './jupyter.ts';
import { ancestors, lineageOf } from './lineage.ts';
import {
  cellColors,
  diffVars,
  pickRun,
  previousWithVars,
  type RunRecord,
  riverX,
  runsOf,
  useRiver,
  useRunMeta,
} from './runs.ts';
import { themeDef } from './themes.ts';

/** The runs of a session, oldest first. */
export function useRuns(session: Session | null): RunRecord[] {
  const cells = useJupyter((s) => (session ? s.cells[session.id] : undefined));
  const meta = useRunMeta((s) => s.meta);
  return useMemo(() => runsOf(cells ?? [], meta), [cells, meta]);
}

const clock = (ms: number | null) =>
  ms ? new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
const seconds = (r: RunRecord) =>
  r.startedAt && r.endedAt ? Math.max(0, (r.endedAt - r.startedAt) / 1000) : 0;
const duration = (r: RunRecord) => {
  const s = seconds(r);
  return s < 1 ? `${Math.round(s * 1000)} ms` : `${s.toFixed(s < 10 ? 2 : 1)} s`;
};

export function RunRiver({
  session,
  theme,
  height = 96,
}: {
  session: Session;
  theme: string;
  height?: number;
}) {
  const runs = useRuns(session);
  const picked = useRiver((s) => s.picked[session.id] ?? null);
  const compare = useRiver((s) => s.compare[session.id] ?? null);
  const box = useRef<HTMLDivElement | null>(null);
  const count = useRef(runs.length);
  const [fresh, setFresh] = useState<string | null>(null);
  const palette = themeDef(theme).cells;
  const colors = useMemo(() => cellColors(runs, palette), [runs, palette]);
  const xs = useMemo(() => riverX(runs), [runs]);
  const width = Math.max(box.current?.clientWidth ?? 600, (xs.at(-1) ?? 0) + 96);
  const base = Math.round(height * 0.5);
  const wave = (x: number) => base + 4 * Math.sin(x / 90);

  // A new run: it flows in, and the river scrolls to the end.
  useEffect(() => {
    if (runs.length > count.current) {
      const last = runs.at(-1);
      if (last && !reducedMotion()) {
        setFresh(last.msgId);
        const t = window.setTimeout(() => setFresh(null), 600);
        count.current = runs.length;
        const el = box.current;
        if (el && el.scrollWidth - el.scrollLeft - el.clientWidth < 160)
          el.scrollTo({ left: el.scrollWidth });
        return () => window.clearTimeout(t);
      }
    }
    count.current = runs.length;
  }, [runs]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: wave depends on the height only
  const path = useMemo(() => {
    let d = '';
    for (let x = 0; x <= width; x += 8) d += `${x ? 'L' : 'M'}${x} ${wave(x).toFixed(1)} `;
    return d;
  }, [width, height]);

  const move = (step: number) => {
    if (runs.length === 0) return;
    const i = picked ? runs.findIndex((r) => r.msgId === picked) : runs.length;
    const next = runs[Math.min(runs.length - 1, Math.max(0, i + step))];
    if (next) pickRun(session.id, next.msgId);
  };

  const pi = runs.findIndex((r) => r.msgId === picked);
  const ci = runs.findIndex((r) => r.msgId === compare);
  const ticks = runs.length
    ? [...new Set([0, Math.floor((runs.length - 1) / 2), runs.length - 1])]
    : [];
  const legend = [...colors.entries()].slice(0, 6);

  return (
    <section className="rumi-river" aria-label="Run river" data-testid="moss-river">
      <div className="rumi-river-head">
        <Glyph name="river" size={15} />
        <b>Run river</b>
        {legend.map(([key, color]) => (
          <span key={key} className="rumi-river-legend">
            <i style={{ background: color }} />
            {key.split('#').pop()}
          </span>
        ))}
        <span className="rumi-river-legend">
          <i className="is-console" /> Console
        </span>
        <span className="flex-1" />
        {picked ? (
          <button
            type="button"
            className="rumi-moss-link"
            onClick={() => pickRun(session.id, null)}
          >
            Back to now
          </button>
        ) : (
          <span className="rumi-river-hint">
            <kbd className="rumi-moss-kbd">⌥</kbd> click a second run to compare
          </span>
        )}
      </div>
      {runs.length === 0 ? (
        <p className="rumi-moss-note">Each run of the console shows here, on a line of time.</p>
      ) : (
        <div
          ref={box}
          className="rumi-river-body"
          tabIndex={0}
          role="listbox"
          aria-label="Runs"
          onKeyDown={(e) => {
            if (e.key === 'ArrowLeft') {
              e.preventDefault();
              move(-1);
            } else if (e.key === 'ArrowRight') {
              e.preventDefault();
              move(1);
            } else if (e.key === 'Escape' && picked) {
              e.preventDefault();
              pickRun(session.id, null);
            }
          }}
        >
          <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden>
            <path d={path} className="rumi-river-band" />
            <path d={path} className="rumi-river-line" />
            {pi >= 0 && ci >= 0 ? (
              <g className="rumi-river-bracket">
                <path
                  d={`M ${xs[pi]} 22 L ${xs[pi]} 14 L ${xs[ci]} 14 L ${xs[ci]} 22`}
                  fill="none"
                />
              </g>
            ) : null}
            {ticks.map((i) => (
              <text
                key={`t${i}`}
                x={xs[i]}
                y={height - 4}
                textAnchor="middle"
                className="rumi-river-time"
              >
                {clock(runs[i]?.startedAt ?? null)}
              </text>
            ))}
          </svg>
          {runs.map((r, i) => {
            const x = xs[i] as number;
            const y = wave(x);
            const rad =
              r.kind === 'console' ? 4 : 4.5 + Math.min(4, Math.log2(1 + seconds(r)) * 1.6);
            const color =
              r.status === 'error'
                ? 'var(--moss-err)'
                : (colors.get(r.cellKey) ?? 'var(--moss-ink3)');
            const on = r.msgId === picked || r.msgId === compare;
            return (
              <button
                key={r.msgId}
                type="button"
                role="option"
                aria-selected={on}
                className={`rumi-river-drop ${r.kind === 'console' ? 'is-console' : ''} ${r.status === 'error' ? 'is-error' : ''} ${on ? 'is-on' : ''} ${fresh === r.msgId ? 'is-fresh' : ''}`}
                style={{
                  transform: `translate(${x}px, ${y}px)`,
                  ['--drop' as string]: color,
                  ['--r' as string]: `${rad}px`,
                }}
                onClick={(e) => pickRun(session.id, on && !e.altKey ? null : r.msgId, e.altKey)}
                aria-label={`Run ${r.n ?? '?'}: ${r.title}, ${duration(r)}${r.status === 'error' ? ', an error' : ''}`}
                title={`Run ${r.n ?? '?'} · ${r.title} · ${duration(r)}`}
                data-testid={`moss-river-run-${r.n ?? i}`}
              >
                <i />
                <span>{r.n ?? ''}</span>
              </button>
            );
          })}
          <span
            className="rumi-river-now"
            style={{ transform: `translateX(${(xs.at(-1) ?? 0) + 44}px)` }}
          >
            now
          </span>
        </div>
      )}
    </section>
  );
}

/** The values after a picked run, with the change since the run before; or two runs side by side. */
export function VarSnapshot({
  session,
  selected,
  onSelect,
}: {
  session: Session;
  selected: string | null;
  onSelect(name: string | null): void;
}) {
  const runs = useRuns(session);
  const picked = useRiver((s) => s.picked[session.id] ?? null);
  const compare = useRiver((s) => s.compare[session.id] ?? null);
  const run = runs.find((r) => r.msgId === picked) ?? null;
  const other = runs.find((r) => r.msgId === compare) ?? null;
  if (!run) return null;
  if (other) {
    const [a, b] = runs.indexOf(run) < runs.indexOf(other) ? [run, other] : [other, run];
    const changes = diffVars(a.vars, b.vars);
    const changed = changes.filter((c) => c.kind !== 'same').length;
    return (
      <div className="rumi-snap" data-testid="moss-snapshot">
        <div className="rumi-snap-head">
          <Glyph name="compare" size={14} />
          <b>
            Run {a.n} and run {b.n}
          </b>
          <span>
            · {changed} {changed === 1 ? 'value' : 'values'} changed
          </span>
          <button
            type="button"
            className="rumi-moss-button"
            onClick={() => pickRun(session.id, null)}
          >
            Done
          </button>
        </div>
        <table className="rumi-table rumi-vars">
          <thead>
            <tr>
              <th>Name</th>
              <th>Run {a.n}</th>
              <th>Run {b.n}</th>
            </tr>
          </thead>
          <tbody>
            {changes.map((c) => (
              <tr
                key={c.name}
                className={selected === c.name ? 'is-selected' : ''}
                onClick={() => onSelect(selected === c.name ? null : c.name)}
              >
                <td className="rumi-var-name">{c.name}</td>
                <td className="rumi-var-value">{c.before ? short(c.before) : '—'}</td>
                <td className={`rumi-var-value ${c.kind === 'same' ? '' : 'is-changed'}`}>
                  {c.after ? short(c.after) : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  const before = previousWithVars(runs, run.msgId);
  const changes = diffVars(before?.vars ?? null, run.vars);
  const changed = changes.filter((c) => c.kind !== 'same').length;
  return (
    <div className="rumi-snap" data-testid="moss-snapshot">
      <div className="rumi-snap-head">
        <Glyph name="history" size={14} />
        <b>At run {run.n}</b>
        <span>
          · {run.title} · {clock(run.endedAt)} · {changed} {changed === 1 ? 'value' : 'values'}{' '}
          changed
        </span>
        <button
          type="button"
          className="rumi-moss-button"
          onClick={() => pickRun(session.id, null)}
        >
          Back to now
        </button>
      </div>
      {!run.vars ? (
        <p className="rumi-moss-note">
          This run kept no values: its kernel is not an IPython kernel, or the run stopped early.
        </p>
      ) : (
        <table className="rumi-table rumi-vars">
          <thead>
            <tr>
              <th>Name</th>
              <th>Type</th>
              <th>Value</th>
              <th>{before ? `Since run ${before.n}` : 'Change'}</th>
            </tr>
          </thead>
          <tbody>
            {changes
              .filter((c) => c.after)
              .map((c) => (
                <tr
                  key={c.name}
                  className={selected === c.name ? 'is-selected' : ''}
                  onClick={() => onSelect(selected === c.name ? null : c.name)}
                >
                  <td className="rumi-var-name">{c.name}</td>
                  <td>{c.after?.type}</td>
                  <td className="rumi-var-value">{c.after ? short(c.after) : ''}</td>
                  <td className={`rumi-var-change ${c.kind === 'same' ? 'is-same' : ''}`}>
                    {c.kind === 'same' ? '—' : c.note}
                  </td>
                </tr>
              ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

const short = (v: VarRow) => (v.value.length > 40 ? `${v.value.slice(0, 39)}…` : v.value);

/**
 * "Made from": where the values came from. With a name, its sources; with
 * no name, the sources of the values that the last (or the picked) run
 * changed.
 */
export function MadeFrom({ session, name }: { session: Session; name: string | null }) {
  const runs = useRuns(session);
  const picked = useRiver((s) => s.picked[session.id] ?? null);
  const upTo = picked ? runs.findIndex((r) => r.msgId === picked) + 1 : runs.length;
  const used = runs.slice(0, upTo).filter((r) => r.status !== 'error');
  const lineage = useMemo(() => lineageOf(used.map((r) => r.code)), [used]);
  const last = used.at(-1);
  const prev = last ? previousWithVars(used, last.msgId) : null;
  const changed = last
    ? diffVars(prev?.vars ?? null, last.vars)
        .filter((c) => c.kind === 'new' || c.kind === 'changed')
        .map((c) => c.name)
    : [];
  const targets = name ? [name] : changed.slice(0, 3);
  const targetsKey = targets.join('\n');
  const graph = useMemo(() => {
    const nodes = new Set<string>();
    const edges = new Map<string, [string, string]>();
    const files = new Set<string>();
    for (const t of targetsKey.split('\n').filter(Boolean)) {
      const a = ancestors(lineage, t, 10);
      for (const n of a.nodes) nodes.add(n);
      for (const e of a.edges) edges.set(`${e[0]}>${e[1]}`, e);
      for (const f of a.files) files.add(f);
    }
    return { nodes: [...nodes], edges: [...edges.values()], files: [...files] };
  }, [lineage, targetsKey]);

  // Layers: the distance of each value from the sources (files and values with no source).
  const level = new Map<string, number>();
  const into = new Map<string, string[]>();
  for (const [from, to] of graph.edges) into.set(to, [...(into.get(to) ?? []), from]);
  const depth = (n: string, seen = new Set<string>()): number => {
    if (level.has(n)) return level.get(n) as number;
    if (seen.has(n)) return 0;
    seen.add(n);
    const d = Math.max(0, ...(into.get(n) ?? []).map((m) => depth(m, seen) + 1));
    level.set(n, d);
    return d;
  };
  for (const n of graph.nodes) depth(n);
  const maxLevel = Math.max(0, ...level.values());
  const rows = new Map<number, string[]>();
  for (const n of graph.nodes)
    rows.set(level.get(n) ?? 0, [...(rows.get(level.get(n) ?? 0) ?? []), n]);
  const W = 176;
  const step = 40;
  const H = Math.max(80, (maxLevel + 1) * step + (graph.files.length ? step : 0) + 24);
  const pos = new Map<string, [number, number]>();
  const off = graph.files.length ? step : 0;
  for (const [lv, list] of rows) {
    list.forEach((n, i) => {
      pos.set(n, [24 + ((i + lv) % 3) * 44, 22 + off + lv * step]);
    });
  }
  graph.files.forEach((f, i) => {
    pos.set(`file:${f}`, [24 + i * 60, 22]);
  });

  if (graph.nodes.length === 0) {
    return (
      <div className="rumi-made" data-testid="moss-made-from">
        <p className="rumi-made-head">Made from</p>
        <p className="rumi-moss-note">Pick a value: its sources show here.</p>
      </div>
    );
  }
  return (
    <div className="rumi-made" data-testid="moss-made-from">
      <p className="rumi-made-head">Made from</p>
      <svg
        width={W}
        height={H}
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={`Made from: ${graph.edges.map((e) => `${e[0]} to ${e[1]}`).join(', ')}`}
      >
        {graph.edges.map(([from, to]) => {
          const a = pos.get(from);
          const b = pos.get(to);
          if (!a || !b) return null;
          return (
            <line
              key={`${from}>${to}`}
              x1={a[0]}
              y1={a[1]}
              x2={b[0]}
              y2={b[1]}
              className="rumi-made-link"
            />
          );
        })}
        {graph.files.map((f) => {
          const p = pos.get(`file:${f}`) as [number, number];
          const firsts = graph.nodes.filter((n) => (lineage.files.get(n) ?? []).includes(f));
          return (
            <Fragment key={f}>
              {firsts.map((n) => {
                const b = pos.get(n);
                return b ? (
                  <line
                    key={`${f}>${n}`}
                    x1={p[0]}
                    y1={p[1]}
                    x2={b[0]}
                    y2={b[1]}
                    className="rumi-made-link is-file"
                  />
                ) : null;
              })}
              <rect
                x={p[0] - 4.5}
                y={p[1] - 4.5}
                width={9}
                height={9}
                transform={`rotate(45 ${p[0]} ${p[1]})`}
                className="rumi-made-file"
              />
              <text x={p[0] + 10} y={p[1] + 4} className="rumi-made-label">
                {f.split('/').pop()}
              </text>
            </Fragment>
          );
        })}
        {graph.nodes.map((n) => {
          const p = pos.get(n) as [number, number];
          const hot = targets.includes(n) || changed.includes(n);
          return (
            <g key={n} className={`rumi-made-node ${hot ? 'is-hot' : ''}`}>
              {hot ? <circle cx={p[0]} cy={p[1]} r={11} className="rumi-made-glow" /> : null}
              <circle cx={p[0]} cy={p[1]} r={5} />
              <text x={p[0] + 10} y={p[1] + 4} className="rumi-made-label">
                {n}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

/** The names that the last run changed, for the marks of the variables. */
export function useChangedNames(session: Session | null): Set<string> {
  const runs = useRuns(session);
  return useMemo(() => {
    const withVars = runs.filter((r) => r.vars);
    const last = withVars.at(-1);
    const prev = withVars.at(-2);
    if (!last) return new Set<string>();
    return new Set(
      diffVars(prev?.vars ?? null, last.vars)
        .filter((c) => c.kind === 'new' || c.kind === 'changed')
        .map((c) => c.name),
    );
  }, [runs]);
}
