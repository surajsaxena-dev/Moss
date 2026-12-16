/**
 * The values and the plots of Atman in Threadwork.
 *
 * - The values: one row for each variable of the console, with its name, a
 *   short tag of its type and a small picture of its value. A table shows as
 *   a strip of cells, a list of numbers as a sparkline (or bars, when it has
 *   values below zero), any other value as its text. Each picture comes from
 *   the kernel: Moss draws only the values that it reads.
 * - The rows that the last run changed take the soft hue; a thread links each
 *   one to the line of code that set it (Science.tsx).
 * - Enter, Space or a double-click opens a value large; the arrows move.
 * - The plots: the plot in front, large, and a strip of the others.
 */

import { kernel } from '@engine';
import { type CSSProperties, useEffect, useMemo, useRef, useState } from 'react';
import { Wait } from '../../ui/fx/index.ts';
import { Glyph } from '../../ui/icons.tsx';
import type { VarDetail } from '../atman.tsx';
import { plotSrc } from '../atman.tsx';
import {
  removePlot,
  type Session,
  useJupyter,
  type VarRow,
  watchPreviews,
  watchVariables,
} from '../jupyter.ts';
import { Spark } from './parts.tsx';
import { isTable, stripOf, typeTag } from './sci.ts';

type Strip = Array<Array<number | null>>;

/** The strips of the tables of a session, read once for each new value of a table. */
const strips = new Map<string, { key: string; strip: Strip | null }>();

/**
 * The first rows of the tables of a listing, as strips. The listing gives a
 * small preview only for a frame; an array of two sides needs its rows, so
 * Moss reads them once for each new value (at most a few at a time).
 */
function useStrips(
  session: Session,
  rows: readonly VarRow[] | null | undefined,
): Map<string, Strip> {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!rows) return;
    let live = true;
    for (const r of rows.filter((x) => isTable(x.type, x.size)).slice(0, 8)) {
      const id = `${session.id}:${r.name}`;
      const key = `${r.size}|${r.value}`;
      if (strips.get(id)?.key === key) continue;
      strips.set(id, { key, strip: null });
      kernel
        .call<{ variable: VarDetail }>(
          'jupyter.variable',
          { repoId: session.repoId, id: session.id, name: r.name },
          40_000,
        )
        .then(
          (res) => {
            const d = res.variable;
            if (d.kind !== 'table' || !d.rows || strips.get(id)?.key !== key) return;
            strips.set(id, { key, strip: stripOf(d.rows) });
            if (live) setTick((n) => n + 1);
          },
          () => {
            // No picture: the row shows the text of the value.
          },
        );
    }
    return () => {
      live = false;
    };
  }, [session, rows]);
  return useMemo(() => {
    void tick;
    const out = new Map<string, Strip>();
    for (const r of rows ?? []) {
      const s = strips.get(`${session.id}:${r.name}`)?.strip;
      if (s && s.length > 0) out.set(r.name, s);
    }
    return out;
  }, [session.id, rows, tick]);
}

/** A strip of cells: the first rows of a table, each cell as strong as its value in its column. */
function StripPicture({ levels }: { levels: Strip }) {
  const cols = Math.max(0, ...levels.map((r) => r.length));
  if (cols === 0) return null;
  const w = 12;
  const h = 5;
  const gap = 2;
  return (
    <svg
      className="tw-strip"
      width={cols * (w + gap) - gap}
      height={levels.length * (h + gap) - gap}
      aria-hidden
    >
      {levels.map((row, i) =>
        row.map((v, j) => (
          <rect
            // biome-ignore lint/suspicious/noArrayIndexKey: the cells of a strip keep their places
            key={`${i}:${j}`}
            x={j * (w + gap)}
            y={i * (h + gap)}
            width={w}
            height={h}
            rx={1.5}
            className={v === null ? 'is-none' : undefined}
            style={v === null ? undefined : { opacity: 0.24 + v * 0.7 }}
          />
        )),
      )}
    </svg>
  );
}

/** Bars up and down from a middle line: a list of numbers with values below zero. */
function SignBars({ values }: { values: readonly number[] }) {
  const list = values.slice(-24);
  const max = Math.max(...list.map((v) => Math.abs(v))) || 1;
  const bw = 4;
  const gap = 2.5;
  const h = 22;
  const mid = h / 2;
  return (
    <svg className="tw-signbars" width={list.length * (bw + gap) - gap} height={h} aria-hidden>
      {list.map((v, i) => {
        const bh = Math.max(1, (Math.abs(v) / max) * (mid - 1));
        return (
          <rect
            // biome-ignore lint/suspicious/noArrayIndexKey: the bars keep their order
            key={i}
            x={i * (bw + gap)}
            y={v >= 0 ? mid - bh : mid}
            width={bw}
            height={bh}
            rx={1}
            className={v >= 0 ? 'is-up' : 'is-down'}
          />
        );
      })}
    </svg>
  );
}

/** The picture of a value: a strip, a sparkline, bars or its text. */
function Picture({ row, strip, hot }: { row: VarRow; strip: Strip | undefined; hot: boolean }) {
  if (strip) return <StripPicture levels={strip} />;
  const p = row.preview;
  if (p?.kind === 'nums' && p.values.length > 1) {
    return p.values.some((v) => v < 0) ? (
      <SignBars values={p.values} />
    ) : (
      <Spark values={p.values} width={84} height={22} area={hot} />
    );
  }
  if (p?.kind === 'table' && p.rows.length > 0) return <StripPicture levels={stripOf(p.rows)} />;
  return <span className="tw-var-text">{p?.kind === 'text' ? p.text : row.value}</span>;
}

/** The size of a value when it tells something: "5 x 4", "13". Not for one value, nor for a text. */
function sizeOf(row: VarRow): string | null {
  if (row.size === '1' || row.type === 'str' || row.type === 'bytes') return null;
  return row.size;
}

/** The variables of a session as rows. */
export function VarRows({
  session,
  changed,
  selected,
  onSelect,
  onOpen,
}: {
  session: Session;
  changed: ReadonlySet<string>;
  selected: string | null;
  onSelect(name: string): void;
  onOpen(name: string): void;
}) {
  const rows = useJupyter((s) => s.variables[session.id]);
  const list = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    watchVariables(session.id, true);
    watchPreviews(session.id, true);
    return () => {
      watchPreviews(session.id, false);
      watchVariables(session.id, false);
    };
  }, [session.id]);
  const pictures = useStrips(session, rows);

  if (!session.variables) {
    return <p className="tw-empty">The values need a Python kernel: Python with ipykernel.</p>;
  }
  if (rows === null || rows === undefined)
    return (
      <p className="tw-empty">
        <Wait activity="reading">Reading the values…</Wait>
      </p>
    );
  if (rows.length === 0) {
    return <p className="tw-empty">No values yet. Run a cell (⌘↩): its values show here.</p>;
  }
  const focusRow = (i: number) =>
    list.current?.querySelectorAll<HTMLElement>('[role="option"]')[i]?.focus();
  const first = selected && rows.some((r) => r.name === selected) ? selected : rows[0]?.name;
  return (
    <div
      ref={list}
      className="tw-vars tw-cascade"
      role="listbox"
      aria-label="Variables"
      data-testid="atman-variables"
    >
      {rows.map((v, i) => {
        const on = selected === v.name;
        const hot = changed.has(v.name);
        const size = sizeOf(v);
        return (
          <div
            key={v.name}
            role="option"
            aria-selected={on}
            tabIndex={v.name === first ? 0 : -1}
            className={`tw-var ${hot ? 'is-changed' : ''} ${on ? 'is-on' : ''}`}
            style={{ '--i': Math.min(i, 12) } as CSSProperties}
            title={`${v.name}: ${v.module ? `${v.module}.` : ''}${v.type}${hot ? ' · the last run changed it' : ''}. Enter opens it.`}
            onClick={() => onSelect(v.name)}
            onDoubleClick={() => onOpen(v.name)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onOpen(v.name);
              } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const j = Math.max(
                  0,
                  Math.min(rows.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)),
                );
                const next = rows[j];
                // A move picks the next value; at the end of the list the pick stays.
                if (next && next.name !== selected) onSelect(next.name);
                focusRow(j);
              }
            }}
            data-tw-anchor={`var:${v.name}`}
            data-testid={`atman-var-${v.name}`}
          >
            <span className="tw-var-name">{v.name}</span>
            <span className="tw-var-tag">{typeTag(v.type)}</span>
            <span className="tw-var-pic">
              <Picture row={v} strip={pictures.get(v.name)} hot={hot} />
              {size ? <small className="tw-var-size">{size}</small> : null}
            </span>
          </div>
        );
      })}
    </div>
  );
}

/** The kind of a plot file, for its name when you save it: png, jpeg, gif or svg. */
function extOf(mime: string): string {
  return (mime.split('/')[1] ?? 'png').replace('svg+xml', 'svg');
}

/** The plots of a session: the plot in front, large, and a strip of all plots under it. */
export function PlotsBody({
  session,
  current,
  onPick,
}: {
  session: Session | null;
  current: string | null;
  onPick(id: string): void;
}) {
  const plots = useJupyter((s) => (session ? s.plots[session.id] : undefined)) ?? [];
  const front = plots.find((p) => p.id === current) ?? plots.at(-1) ?? null;
  if (!session || !front) {
    return <p className="tw-empty">Plots show here, for example from matplotlib.</p>;
  }
  return (
    <div className="tw-plots" data-testid="atman-plots">
      <div className="tw-plot">
        <img src={plotSrc(front)} alt="A plot of the kernel" />
      </div>
      {plots.length > 1 ? (
        <div
          className="tw-plot-strip"
          role="listbox"
          aria-label="Plots"
          aria-orientation="horizontal"
        >
          {plots.map((p, i) => (
            <button
              key={p.id}
              type="button"
              role="option"
              aria-selected={p.id === front.id}
              aria-label={`Plot ${i + 1}`}
              className={p.id === front.id ? 'is-on' : undefined}
              onClick={() => onPick(p.id)}
            >
              <img src={plotSrc(p)} alt="" />
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** The tools of the plot in front: save it, remove it, remove all. */
export function PlotTools({
  session,
  current,
}: {
  session: Session | null;
  current: string | null;
}) {
  const plots = useJupyter((s) => (session ? s.plots[session.id] : undefined)) ?? [];
  const front = plots.find((p) => p.id === current) ?? plots.at(-1) ?? null;
  if (!session || !front) return null;
  return (
    <>
      <a
        className="tw-icon-btn"
        href={plotSrc(front)}
        download={`plot-${front.id}.${extOf(front.mime)}`}
        aria-label="Save the plot"
        title="Save"
      >
        <Glyph name="download" size={13} />
      </a>
      <button
        type="button"
        className="tw-icon-btn"
        aria-label="Remove the plot"
        title="Remove"
        onClick={() => removePlot(session.id, front.id)}
      >
        <Glyph name="trash" size={13} />
      </button>
      {plots.length > 1 ? (
        <button
          type="button"
          className="tw-icon-btn"
          aria-label="Remove all plots"
          title="Remove all"
          onClick={() => removePlot(session.id, null)}
        >
          <Glyph name="close" size={12} />
        </button>
      ) : null}
    </>
  );
}
