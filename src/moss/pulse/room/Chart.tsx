/**
 * The charts of an answer: bars, a line, an area, a pie or a scatter of the
 * first list of records. A chart takes the size of its place, so its words
 * keep their size in a narrow pane and in the large view in front.
 *
 * - One measure, one axis. The color of Pulse draws it; only the parts of a
 *   pie have colors of their own, each with its name and its number beside it.
 * - The pointer or ← → reads each value. The Table view has all of them.
 * - Minis shows every chart that suits the same data side by side: pick one.
 */
import {
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  axisOf,
  type Chart,
  type ChartKind,
  chartsOf,
  isIsoDate,
  type Part,
  partsOf,
  type Table,
} from '../shape.ts';
import { SlideBar } from './motion.tsx';

const NAMES: Record<ChartKind, string> = {
  bar: 'Bars',
  line: 'Line',
  area: 'Area',
  pie: 'Pie',
  scatter: 'Scatter',
};

/** The most rows that a chart draws. The Table view has the rest. */
const MOST: Record<ChartKind, number> = { bar: 40, line: 400, area: 400, scatter: 400, pie: 5000 };

/** "amount by status"; a scatter puts one measure against the other. */
const titleOf = (c: Chart) => `${c.y} ${c.type === 'scatter' ? 'against' : 'by'} ${c.x}`;

/** A number for an axis or a cap: in full under 10,000, else short ("12.5K"). */
const num = (v: number) =>
  Math.abs(v) < 10_000
    ? v.toLocaleString('en', { maximumFractionDigits: 2 })
    : v.toLocaleString('en', { notation: 'compact', maximumFractionDigits: 1 });

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, Math.max(1, n - 1))}…` : s);

/** A date of the answer for people. A day with no time stays that day in every time zone. */
function day(v: string | number, span: number): string {
  const d = new Date(v);
  const zone = typeof v === 'string' && v.length === 10 ? { timeZone: 'UTC' } : {};
  if (span < 2 * 86_400_000)
    return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', ...zone });
  return d.toLocaleDateString(
    'en-GB',
    span > 400 * 86_400_000
      ? { month: 'short', year: 'numeric', ...zone }
      : { day: 'numeric', month: 'short', ...zone },
  );
}

function useSize(ref: RefObject<HTMLElement | null>): { w: number; h: number } {
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    read();
    const r = new ResizeObserver(read);
    r.observe(el);
    return () => r.disconnect();
  }, [ref]);
  return size;
}

interface Point {
  x: number;
  y: number;
  /** What the pointer reads: the number, and what it belongs to. */
  value: string;
  name: string;
}

interface Drawing {
  points: Point[];
  ticks: Array<{ y: number; text: string }>;
  labels: Array<{ x: number; text: string }>;
  /** The line of zero (or of the lowest tick), where the bars stand. */
  base: number;
  /** The room of one bar. */
  band: number;
  left: number;
  right: number;
  bottom: number;
}

function drawingOf(table: Table, chart: Chart, w: number, h: number, mini: boolean): Drawing {
  const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  let rows = table.rows.filter((r) => finite(r[chart.y]));
  if (chart.type === 'scatter') rows = rows.filter((r) => finite(r[chart.x]));
  const dates =
    chart.type !== 'scatter' &&
    rows.length > 0 &&
    rows.every((r) => typeof r[chart.x] === 'string' && isIsoDate(r[chart.x] as string));
  const time = (r: Record<string, unknown>) => Date.parse(r[chart.x] as string);
  // Time runs from left to right, also when the newest record comes first in the answer.
  if (dates) rows = [...rows].sort((a, b) => time(a) - time(b));
  rows = rows.slice(0, MOST[chart.type]);
  const ys = rows.map((r) => r[chart.y] as number);
  // A bar, an area and a line of one measure stand on zero; a scatter shows its own range.
  const own = chart.type === 'scatter';
  const ticks = axisOf(
    Math.min(...(own ? ys : [0, ...ys])),
    Math.max(...(own ? ys : [0, ...ys])),
    h < 180 ? 2 : 4,
  );
  const lo = ticks[0] as number;
  const hi = ticks[ticks.length - 1] as number;
  const left = mini ? 4 : Math.max(...ticks.map((t) => num(t).length)) * 6.6 + 16;
  const right = mini ? w - 4 : w - 14;
  const top = mini ? 6 : 20;
  const bottom = mini ? h - 5 : h - 26;
  const yAt = (v: number) => bottom - ((v - lo) / (hi - lo)) * (bottom - top);
  const band = (right - left) / Math.max(1, rows.length);

  let xAt: (r: Record<string, unknown>, i: number) => number = (_, i) => left + band * (i + 0.5);
  let labels: Drawing['labels'] = [];
  const times = dates ? rows.map(time) : [];
  const span = dates ? (times[times.length - 1] as number) - (times[0] as number) : 0;
  const pad = mini ? 4 : 14;
  if (chart.type === 'scatter') {
    const xs = rows.map((r) => r[chart.x] as number);
    const marks = axisOf(Math.min(...xs), Math.max(...xs), Math.max(2, Math.floor(w / 140)));
    const a = marks[0] as number;
    const b = marks[marks.length - 1] as number;
    const at = (v: number) => left + pad + ((v - a) / (b - a)) * (right - left - 2 * pad);
    xAt = (r) => at(r[chart.x] as number);
    labels = marks.map((m) => ({ x: at(m), text: num(m) }));
  } else if (dates && span > 0 && chart.type !== 'bar') {
    // Days with no record keep their room: the line does not bend time.
    const from = times[0] as number;
    const at = (t: number) => left + pad + ((t - from) / span) * (right - left - 2 * pad);
    xAt = (r) => at(time(r));
    const n = Math.max(2, Math.min(7, Math.floor((right - left) / 90)));
    labels = Array.from({ length: n }, (_, i) => from + (span * i) / (n - 1)).map((t) => ({
      x: at(t),
      text: day(t, span),
    }));
  } else {
    // Each name when it has the room, else every second, third… one.
    const step = Math.max(1, Math.ceil(52 / band));
    labels = rows.flatMap((r, i) => {
      if (i % step !== 0) return [];
      const v = r[chart.x];
      const text = dates ? day(v as string, span) : String(v ?? '');
      return [{ x: left + band * (i + 0.5), text: cut(text, Math.floor((band * step - 6) / 6.6)) }];
    });
  }
  return {
    points: rows.map((r, i) => {
      const x = r[chart.x];
      const v = r[chart.y] as number;
      return {
        x: xAt(r, i),
        y: yAt(v),
        value: v.toLocaleString('en', { maximumFractionDigits: 6 }),
        name:
          chart.type === 'scatter'
            ? `${chart.x} ${(x as number).toLocaleString('en', { maximumFractionDigits: 6 })}`
            : dates
              ? day(x as string, Math.max(span, 2 * 86_400_000))
              : cut(String(x ?? 'No name'), 60),
      };
    }),
    ticks: ticks.map((t) => ({ y: yAt(t), text: num(t) })),
    labels,
    base: yAt(Math.max(lo, Math.min(hi, 0))),
    band,
    left,
    right,
    bottom,
  };
}

/** A bar with a round end, square where it stands. */
function barPath(x: number, w: number, y: number, base: number): string {
  const r = Math.min(4, w / 2, Math.abs(base - y));
  const s = y <= base ? 1 : -1;
  return `M${x} ${base}V${y + s * r}Q${x} ${y} ${x + r} ${y}H${x + w - r}Q${x + w} ${y} ${x + w} ${y + s * r}V${base}Z`;
}

function Marks({
  d,
  type,
  mini,
  at,
}: {
  d: Drawing;
  type: ChartKind;
  mini: boolean;
  at: number | null;
}) {
  if (type === 'bar') {
    // Thin bars with air between them.
    const w = Math.max(1, Math.min(24, d.band - 2, d.band * 0.6 + 1));
    return d.points.map((p, i) => (
      <path
        // biome-ignore lint/suspicious/noArrayIndexKey: the bars follow the rows
        key={i}
        className={`pr-bar ${at === i ? 'is-on' : ''}`}
        style={{ '--dl': `${Math.min(i, 12) * 40}ms` } as CSSProperties}
        d={barPath(p.x - w / 2, w, p.y, d.base)}
      />
    ));
  }
  if (type === 'scatter')
    return d.points.map((p, i) => (
      <circle
        // biome-ignore lint/suspicious/noArrayIndexKey: the points follow the rows
        key={i}
        className={`pr-pt ${at === i ? 'is-on' : ''}`}
        cx={p.x}
        cy={p.y}
        r={mini ? 2.5 : 4.5}
      />
    ));
  const line = d.points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  const [first, last] = [d.points[0], d.points[d.points.length - 1]];
  return (
    <>
      {type === 'area' && first && last ? (
        <polygon className="pr-arf" points={`${first.x},${d.base} ${line} ${last.x},${d.base}`} />
      ) : null}
      <polyline className="pr-ln" points={line} />
      {last && (d.points.length === 1 || !mini) ? (
        <circle className="pr-pt" cx={last.x} cy={last.y} r={4} />
      ) : null}
    </>
  );
}

function Plot({ table, chart, tall }: { table: Table; chart: Chart; tall: boolean }) {
  const box = useRef<HTMLDivElement | null>(null);
  const size = useSize(box);
  const h = tall ? size.h : Math.round(Math.max(190, Math.min(280, size.w * 0.34)));
  const d = useMemo(
    () => (size.w > 0 && h > 0 ? drawingOf(table, chart, size.w, h, false) : null),
    [table, chart, size.w, h],
  );
  const [at, setAt] = useState<number | null>(null);
  const on = at !== null ? d?.points[at] : undefined;

  const find = (e: PointerEvent<HTMLElement>) => {
    if (!d) return;
    const r = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    let best = -1;
    let far = Number.POSITIVE_INFINITY;
    d.points.forEach((p, i) => {
      const away =
        chart.type === 'scatter' ? Math.hypot(p.x - x, p.y - y) : Math.abs(p.x - x) + i * 1e-6;
      if (away < far) {
        far = away;
        best = i;
      }
    });
    setAt(best < 0 || (chart.type === 'scatter' && far > 40) ? null : best);
  };
  const onKey = (e: KeyboardEvent) => {
    const n = d?.points.length ?? 0;
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!step || n === 0) return;
    e.preventDefault();
    setAt((i) => (i === null ? (step > 0 ? 0 : n - 1) : Math.max(0, Math.min(n - 1, i + step))));
  };
  const caps = d && chart.type === 'bar' && d.band >= 46;
  const last = d?.points[d.points.length - 1];
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset is for a form; this group holds a chart
    <div
      ref={box}
      className={`pr-chartw ${tall ? 'is-tall' : ''}`}
      style={tall ? undefined : { height: h }}
      role="group"
      aria-label={`${NAMES[chart.type]} chart of ${titleOf(chart)}. The left and right arrows read each value.`}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: the arrows read the values of the chart
      tabIndex={0}
      onPointerMove={find}
      onPointerLeave={() => setAt(null)}
      onBlur={() => setAt(null)}
      onKeyDown={onKey}
      data-testid="pulse-chart"
      data-kind={chart.type}
    >
      {d ? (
        <svg className="pr-chart" width={size.w} height={h} aria-hidden>
          {d.ticks.map((t) => (
            <g key={t.text}>
              <line className="pr-gl" x1={d.left} x2={d.right} y1={t.y} y2={t.y} />
              <text className="pr-ax" x={d.left - 8} y={t.y + 3.5} textAnchor="end">
                {t.text}
              </text>
            </g>
          ))}
          {d.labels.map((l) => (
            <text
              key={l.x}
              className="pr-ax"
              x={Math.max(d.left + 10, Math.min(d.right - 10, l.x))}
              y={h - 8}
              textAnchor="middle"
            >
              {l.text}
            </text>
          ))}
          {on && chart.type !== 'scatter' && chart.type !== 'bar' ? (
            <line className="pr-cross" x1={on.x} x2={on.x} y1={10} y2={d.bottom} />
          ) : null}
          <Marks d={d} type={chart.type} mini={false} at={at} />
          {on && chart.type !== 'scatter' && chart.type !== 'bar' ? (
            <circle className="pr-pt is-on" cx={on.x} cy={on.y} r={5} />
          ) : null}
          {caps
            ? d.points.map((p, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: the labels follow the rows
                <text key={i} className="pr-vl" x={p.x} y={p.y - 7} textAnchor="middle">
                  {p.value.length * 6.6 < d.band ? p.value : ''}
                </text>
              ))
            : null}
          {last && (chart.type === 'line' || chart.type === 'area') && at === null ? (
            <text className="pr-vl" x={last.x} y={last.y - 10} textAnchor="end">
              {last.value}
            </text>
          ) : null}
        </svg>
      ) : null}
      {on ? (
        <div
          className={`pr-ctip ${on.x > size.w - 170 ? 'is-left' : ''}`}
          role="status"
          style={{ left: on.x, top: Math.max(26, on.y) }}
        >
          <b>{on.value}</b>
          <span>{on.name}</span>
        </div>
      ) : null}
    </div>
  );
}

const colorOf = (i: number) => (i < 5 ? `is-c${i + 1}` : 'is-rest');

/** The pie itself: the parts run clockwise from the top, the largest first. */
function Slices({ parts, size, at }: { parts: Part[]; size: number; at: number | null }) {
  const m = size / 2;
  const r = m - 3;
  let sum = 0;
  return (
    <svg className="pr-pie" width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden>
      {parts.map((p, i) => {
        const a = sum * 2 * Math.PI;
        sum += p.share;
        const b = sum * 2 * Math.PI;
        const look = `pr-slice ${colorOf(i)} ${at !== null && at !== i ? 'is-dim' : ''}`;
        if (p.share > 0.9999) return <circle key={p.name} className={look} cx={m} cy={m} r={r} />;
        const x = (t: number) => (m + r * Math.sin(t)).toFixed(2);
        const y = (t: number) => (m - r * Math.cos(t)).toFixed(2);
        return (
          <path
            key={p.name}
            className={look}
            d={`M${m} ${m}L${x(a)} ${y(a)}A${r} ${r} 0 ${p.share > 0.5 ? 1 : 0} 1 ${x(b)} ${y(b)}Z`}
          />
        );
      })}
    </svg>
  );
}

function Pie({ table, chart, tall }: { table: Table; chart: Chart; tall: boolean }) {
  const parts = useMemo(() => partsOf(table.rows, chart.x, chart.y), [table, chart]);
  const [at, setAt] = useState<number | null>(null);
  return (
    <div
      className={`pr-piew ${tall ? 'is-tall' : ''}`}
      data-testid="pulse-chart"
      data-kind={chart.type}
    >
      <Slices parts={parts} size={tall ? 320 : 190} at={at} />
      <ul className="pr-parts" aria-label={`Parts of ${titleOf(chart)}`}>
        {parts.map((p, i) => (
          <li key={p.name} onPointerEnter={() => setAt(i)} onPointerLeave={() => setAt(null)}>
            <i className={colorOf(i)} aria-hidden />
            <span title={p.name}>{p.name}</span>
            <b>{p.value.toLocaleString('en', { maximumFractionDigits: 2 })}</b>
            <small>{(p.share * 100).toLocaleString('en', { maximumFractionDigits: 1 })}%</small>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ChartView({
  table,
  kind,
  onKind,
  tall,
}: {
  table: Table | null;
  /** The chart that you picked, or null for the one that suits the data best. */
  kind: ChartKind | null;
  onKind(k: ChartKind): void;
  /** The large view in front: the chart fills its place. */
  tall: boolean;
}) {
  const charts = useMemo(() => chartsOf(table), [table]);
  const chart = charts.find((c) => c.type === kind) ?? charts[0];
  if (!table || !chart)
    return (
      <p className="pr-empty">
        Chart needs a list with a number field, such as body.data[*].amount.
      </p>
    );
  const most = MOST[chart.type];
  return (
    <>
      <div className="pr-vtop">
        <span className="pr-ctitle">
          <b>{chart.y}</b> {chart.type === 'scatter' ? 'against' : 'by'} <b>{chart.x}</b>
          {table.rows.length > most
            ? ` · the first ${most} of ${table.rows.length} rows`
            : ` · ${table.rows.length} rows`}
        </span>
        <SlideBar
          className="is-sm"
          label="Chart type"
          items={charts.map((c) => ({ id: c.type, name: NAMES[c.type] }))}
          value={chart.type}
          onChange={onKind}
          testId="pulse-chart-kind"
        />
      </div>
      {chart.type === 'pie' ? (
        <Pie table={table} chart={chart} tall={tall} />
      ) : (
        <Plot key={chart.type} table={table} chart={chart} tall={tall} />
      )}
    </>
  );
}

/** Every chart that suits the data, small and side by side. A click shows one large. */
export function Minis({
  table,
  kind,
  onPick,
}: {
  table: Table;
  kind: ChartKind | null;
  onPick(k: ChartKind): void;
}) {
  const charts = useMemo(() => chartsOf(table), [table]);
  return (
    <div className="pr-minis">
      {charts.map((c) => (
        <button
          key={c.type}
          type="button"
          className={`pr-mini ${c.type === (kind ?? charts[0]?.type) ? 'is-on' : ''}`}
          onClick={() => onPick(c.type)}
          data-testid={`pulse-similar-chart-${c.type}`}
        >
          {c.type === 'pie' ? (
            <Slices parts={partsOf(table.rows, c.x, c.y)} size={72} at={null} />
          ) : (
            <svg className="pr-chart" width={132} height={72} aria-hidden>
              <Marks d={drawingOf(table, c, 132, 72, true)} type={c.type} mini at={null} />
            </svg>
          )}
          <b>{NAMES[c.type]}</b>
          <small title={titleOf(c)}>{titleOf(c)}</small>
        </button>
      ))}
    </div>
  );
}
