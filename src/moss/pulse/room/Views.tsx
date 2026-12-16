/**
 * The views of an answer in the room of Pulse, besides the Tree: Table,
 * Chart, Preview, Raw, Shape, Diff and Stats. Each view reads the answer
 * that the page shows; none of them sends a request by itself, except
 * Repeat and the Diff with another place, which you start with a button.
 */

import { type CSSProperties, useMemo, useState } from 'react';
import { Orb } from '../../../ui/fx/index.ts';
import { toast } from '../../../ui/toast.ts';
import type { StoredAnswer } from '../answers.ts';
import { type DiffMarks, type JsonNode, nodeAt, type PathPart, shortText } from '../json.ts';
import { chartOf, csvOf, rowsOf, shapeOf, type Table } from '../shape.ts';
import { sizeLabel } from '../timing.ts';
import { type Try, triesStats } from '../tries.ts';
import { Ico } from './icons.tsx';
import { SlideBar } from './motion.tsx';

// ---- Table -----------------------------------------------------------------------------------------

function cell(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

export function TableView({
  root,
  sort,
  onSort,
}: {
  root: JsonNode;
  sort: { col: string | null; dir: 1 | -1 };
  onSort(col: string): void;
}) {
  const table = useMemo(() => rowsOf(root), [root]);
  const rows = useMemo(() => {
    if (!table) return [];
    const list = table.rows.slice(0, 2000);
    if (!sort.col) return list;
    const c = sort.col;
    return [...list].sort((a, b) => {
      const x = a[c];
      const y = b[c];
      if (typeof x === 'number' && typeof y === 'number') return (x - y) * sort.dir;
      return cell(x).localeCompare(cell(y), 'en', { numeric: true }) * sort.dir;
    });
  }, [table, sort]);
  if (!table)
    return (
      <p className="pr-empty">
        Table shows a list of objects, such as body.data. This answer has none.
      </p>
    );
  const num = (c: string) =>
    typeof table.rows.find((r) => r[c] !== null && r[c] !== undefined)?.[c] === 'number';
  return (
    <>
      <div className="pr-vtop">
        <span className="pr-cap">
          Rows from <b>{table.path}</b> · {table.rows.length} rows · {table.columns.length} columns
        </span>
        <button type="button" className="pr-btn is-ghost is-sm" onClick={() => copyCsv(table)}>
          <Ico name="copy" size={12} />
          Copy as CSV
        </button>
      </div>
      <div className="pr-table" data-testid="pulse-table">
        <table>
          <thead>
            <tr>
              {table.columns.map((c) => (
                <th
                  key={c}
                  className={num(c) ? 'is-n' : ''}
                  aria-sort={sort.col === c ? (sort.dir > 0 ? 'ascending' : 'descending') : 'none'}
                >
                  <button type="button" onClick={() => onSort(c)}>
                    {c}
                    {sort.col === c ? (sort.dir > 0 ? ' ↑' : ' ↓') : ''}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: the rows of an answer have no id of their own
              <tr key={i} style={{ '--dl': `${Math.min(i, 12) * 40}ms` } as CSSProperties}>
                {table.columns.map((c) => (
                  <td key={c} className={num(c) ? 'is-n' : ''} title={cell(r[c])}>
                    {typeof r[c] === 'number' ? (r[c] as number).toLocaleString('en') : cell(r[c])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function copyCsv(table: Table): void {
  void navigator.clipboard.writeText(csvOf(table)).then(
    () => toast(`Copied ${table.rows.length} rows as CSV.`),
    () => toast('Moss could not copy to the clipboard.', { tone: 'error' }),
  );
}

// ---- Chart -----------------------------------------------------------------------------------------

/** A step of an axis that reads well: 1, 2, 2.5 or 5 times a power of 10. */
function niceMax(max: number): { top: number; step: number } {
  if (max <= 0) return { top: 1, step: 0.25 };
  const raw = max / 4;
  const p = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => s >= raw) ?? raw;
  return { top: step * 4, step };
}

function label(v: unknown): string {
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) {
    const d = new Date(v);
    if (!Number.isNaN(d.getTime()))
      return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  }
  const s = cell(v);
  return s.length > 10 ? `${s.slice(0, 9)}…` : s;
}

export function ChartView({
  root,
  type,
  onType,
}: {
  root: JsonNode;
  type: 'bar' | 'line' | null;
  onType(t: 'bar' | 'line'): void;
}) {
  const table = useMemo(() => rowsOf(root), [root]);
  const pick = useMemo(() => chartOf(table), [table]);
  if (!table || !pick)
    return (
      <p className="pr-empty">
        Chart needs a list with a number field, such as body.data[*].amount.
      </p>
    );
  const kind = type ?? pick.type;
  const rows = table.rows.slice(0, 40).filter((r) => typeof r[pick.y] === 'number');
  const W = 760;
  const H = 250;
  const L = 56;
  const R = 12;
  const T = 22;
  const B = 28;
  const iw = W - L - R;
  const ih = H - T - B;
  const max = Math.max(0, ...rows.map((r) => r[pick.y] as number));
  const { top, step } = niceMax(max);
  const bw = iw / Math.max(1, rows.length);
  const pts = rows.map((r, i) => {
    const v = r[pick.y] as number;
    return {
      x: L + bw * i + bw / 2,
      y: T + ih - (ih * Math.max(0, v)) / top,
      v,
      label: label(r[pick.x]),
    };
  });
  const ticks = [0, 1, 2, 3, 4].map((i) => i * step);
  const showLabels = rows.length <= 16;
  return (
    <>
      <div className="pr-vtop">
        <span className="pr-cap">
          <b>{pick.y}</b> by <b>{pick.x}</b> · picked from the shape of the answer
        </span>
        <SlideBar
          className="is-sm"
          label="Chart type"
          items={[
            { id: 'bar', name: 'Bars' },
            { id: 'line', name: 'Line' },
          ]}
          value={kind}
          onChange={onType}
        />
      </div>
      <svg
        className="pr-chart"
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={`${kind === 'bar' ? 'Bar' : 'Line'} chart of ${pick.y} by ${pick.x}`}
        data-testid="pulse-chart"
      >
        {ticks.map((t) => {
          const y = T + ih - (ih * t) / top;
          return (
            <g key={t}>
              <line className="pr-gl" x1={L} x2={W - R} y1={y} y2={y} />
              <text className="pr-ax" x={L - 8} y={y + 3.5} textAnchor="end">
                {t.toLocaleString('en')}
              </text>
            </g>
          );
        })}
        {kind === 'bar'
          ? pts.map((p, i) => (
              <rect
                // biome-ignore lint/suspicious/noArrayIndexKey: the bars follow the rows
                key={i}
                className="pr-bar"
                style={{ '--dl': `${Math.min(i, 12) * 60}ms` } as CSSProperties}
                x={p.x - bw * 0.26}
                y={p.y}
                width={bw * 0.52}
                height={Math.max(0, T + ih - p.y)}
                rx={4}
              />
            ))
          : null}
        {kind === 'line' ? (
          <>
            <polyline className="pr-ln" points={pts.map((p) => `${p.x},${p.y}`).join(' ')} />
            {pts.map((p, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: the points follow the rows
              <circle key={i} className="pr-pt" cx={p.x} cy={p.y} r={4} />
            ))}
          </>
        ) : null}
        {pts.map((p, i) =>
          showLabels ? (
            // biome-ignore lint/suspicious/noArrayIndexKey: the labels follow the rows
            <g key={i}>
              <text className="pr-vl" x={p.x} y={p.y - 8} textAnchor="middle">
                {p.v.toLocaleString('en')}
              </text>
              <text className="pr-ax" x={p.x} y={H - 8} textAnchor="middle">
                {p.label}
              </text>
            </g>
          ) : null,
        )}
      </svg>
      <p className="pr-note">
        A script can set the chart: pulse.visualize({'{'} type: "bar", x: "{pick.x}", y: "{pick.y}"{' '}
        {'}'}).
      </p>
    </>
  );
}

// ---- Preview -----------------------------------------------------------------------------------------

const KEEP_TAGS = new Set(
  'p h1 h2 h3 h4 h5 h6 div span ul ol li table thead tbody tfoot tr td th b strong i em u small br hr pre code blockquote section article header footer main figure figcaption dl dt dd caption sub sup mark img a'.split(
    ' ',
  ),
);

/** HTML with no scripts, no styles and no outside loads: the tags of text, and images in data. */
export function cleanHtml(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const walk = (n: Element) => {
    for (const child of [...n.children]) {
      const tag = child.tagName.toLowerCase();
      if (!KEEP_TAGS.has(tag)) {
        if (
          [
            'script',
            'style',
            'iframe',
            'object',
            'embed',
            'link',
            'meta',
            'base',
            'form',
            'svg',
            'math',
            'template',
            'noscript',
          ].includes(tag)
        )
          child.remove();
        else {
          walk(child);
          child.replaceWith(...child.childNodes);
        }
        continue;
      }
      for (const a of [...child.attributes]) {
        const keep =
          (tag === 'img' &&
            a.name === 'src' &&
            /^data:image\/(png|jpeg|gif|webp);base64,/i.test(a.value)) ||
          (tag === 'img' && a.name === 'alt') ||
          ((tag === 'td' || tag === 'th') && (a.name === 'colspan' || a.name === 'rowspan'));
        if (!keep) child.removeAttribute(a.name);
      }
      if (tag === 'img' && !child.getAttribute('src')) child.remove();
      else walk(child);
    }
  };
  walk(doc.body);
  return doc.body.innerHTML;
}

export function PreviewView({ answer, type }: { answer: StoredAnswer; type: string }) {
  if (answer.bodyBase64 !== undefined && type.startsWith('image/'))
    return (
      <div className="pr-image">
        <img src={`data:${type};base64,${answer.bodyBase64}`} alt="The answer" />
      </div>
    );
  if (answer.body !== undefined && /html|xml/.test(type)) {
    const html = cleanHtml(answer.body.slice(0, 400_000));
    return (
      <>
        <div className="pr-vtop">
          <span className="pr-cap">{type || 'text/html'} · scripts off · no outside images</span>
        </div>
        {/* The HTML went through cleanHtml: only the tags of text stay, with no attribute but data images. */}
        {/* biome-ignore lint/security/noDangerouslySetInnerHtml: the HTML is cleaned above */}
        <div className="pr-preview" dangerouslySetInnerHTML={{ __html: html }} />
      </>
    );
  }
  return (
    <p className="pr-empty">
      Preview draws HTML pages and images. This answer is {type || 'text'}: use Tree, Table or Raw.
    </p>
  );
}

// ---- Raw -------------------------------------------------------------------------------------------

export function RawView({ answer }: { answer: StoredAnswer }) {
  const [pretty, setPretty] = useState(true);
  const text = useMemo(() => {
    if (answer.body === undefined)
      return answer.bodyBase64 ? `${answer.bodyBase64.slice(0, 4000)}…` : '';
    if (!pretty) return answer.body;
    try {
      return JSON.stringify(JSON.parse(answer.body), null, 2);
    } catch {
      return answer.body;
    }
  }, [answer, pretty]);
  return (
    <>
      <div className="pr-vtop">
        <span className="pr-cap">
          {answer.bodyBase64 !== undefined ? 'base64' : 'text'} · {sizeLabel(answer.bytes)}
        </span>
        <span className="pr-end">
          <button
            type="button"
            className="pr-btn is-ghost is-sm"
            onClick={() => setPretty((v) => !v)}
          >
            {pretty ? 'As it came' : 'Pretty'}
          </button>
          <button
            type="button"
            className="pr-btn is-ghost is-sm"
            onClick={() =>
              void navigator.clipboard.writeText(text).then(
                () => toast('Copied the answer.'),
                () => toast('Moss could not copy to the clipboard.', { tone: 'error' }),
              )
            }
          >
            <Ico name="copy" size={12} />
            Copy
          </button>
        </span>
      </div>
      <pre className="pr-code pr-raw">
        {text.length > 300_000 ? `${text.slice(0, 300_000)}\n…` : text}
      </pre>
    </>
  );
}

// ---- Shape -----------------------------------------------------------------------------------------

export function ShapeView({ root, spec }: { root: JsonNode; spec: string | null }) {
  const rows = useMemo(() => shapeOf(root), [root]);
  return (
    <>
      <div className="pr-vtop">
        {spec ? (
          <span className="pr-okb">
            <Ico name="check" size={12} stroke={2.2} />
            {spec}
          </span>
        ) : (
          <span className="pr-cap">The shape of the answer, read from its values</span>
        )}
      </div>
      <div className="pr-shape" data-testid="pulse-shape">
        {rows.map((r, i) => (
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: the rows of a shape keep their order
            key={i}
            className="pr-shr"
            style={{ '--d': r.depth, '--dl': `${Math.min(i, 14) * 30}ms` } as CSSProperties}
          >
            <span className="pr-k">{r.key}</span>
            <span className={`pr-t is-${r.type}`}>{r.type}</span>
            <span className="pr-n">{r.note}</span>
          </div>
        ))}
      </div>
    </>
  );
}

// ---- Diff ------------------------------------------------------------------------------------------

/** "$.data.0.id" → "data[0].id". */
function readable(id: string): string {
  return id
    .replace(/^\$\.?/, '')
    .split('.')
    .map((p, i) => (/^\d+$/.test(p) ? `[${p}]` : i === 0 ? p : `.${p}`))
    .join('');
}

function partsOfId(id: string): PathPart[] {
  return id
    .replace(/^\$\.?/, '')
    .split('.')
    .filter(Boolean)
    .map((p) => (/^\d+$/.test(p) ? Number(p) : p));
}

export interface DiffRow {
  path: string;
  before: string;
  after: string;
  kind: 'chg' | 'add' | 'gone';
}

/** The rows of a difference of two JSON answers, for the Diff view. */
export function diffRows(marks: DiffMarks, now: JsonNode, max = 200): DiffRow[] {
  const out: DiffRow[] = [];
  for (const [id, before] of marks.chg) {
    const n = nodeAt(now, partsOfId(id));
    out.push({ path: readable(id), before, after: n ? shortText(n) : '', kind: 'chg' });
  }
  for (const id of marks.add) {
    const n = nodeAt(now, partsOfId(id));
    out.push({ path: readable(id), before: '—', after: n ? shortText(n) : '', kind: 'add' });
  }
  for (const [id, gone] of marks.gone)
    for (const [k, n] of gone)
      out.push({ path: readable(`${id}.${k}`), before: shortText(n), after: '—', kind: 'gone' });
  return out.slice(0, max);
}

export function DiffView({
  rows,
  left,
  right,
  places,
  withPlace,
  onWith,
  note,
}: {
  rows: DiffRow[] | null;
  left: string;
  right: string;
  places: string[];
  withPlace: string;
  onWith(place: string): void;
  note: string;
}) {
  return (
    <>
      <div className="pr-vtop">
        <SlideBar
          className="is-sm"
          label="Compare with"
          items={[
            { id: 'last', name: 'The last answer' },
            ...places.map((p) => ({ id: p, name: p })),
          ]}
          value={withPlace}
          onChange={onWith}
          testId="pulse-diff-with"
        />
        <span className="pr-cap">{note}</span>
      </div>
      {rows === null ? (
        <p className="pr-empty">
          Pulse sends the same GET to the other place, then shows what differs.
        </p>
      ) : rows.length === 0 ? (
        <p className="pr-empty">No value differs.</p>
      ) : (
        <table className="pr-dft" data-testid="pulse-diff">
          <thead>
            <tr>
              <th>Path</th>
              <th>{left}</th>
              <th>{right}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr
                key={r.path}
                className={r.kind === 'add' ? 'is-add' : r.kind === 'gone' ? 'is-gone' : ''}
                style={{ '--dl': `${Math.min(i, 12) * 40}ms` } as CSSProperties}
              >
                <td className="is-p">{r.path}</td>
                <td className="is-o">{r.before}</td>
                <td className="is-n">{r.after}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

// ---- Stats ------------------------------------------------------------------------------------------

function Area({ times }: { times: number[] }) {
  const w = 720;
  const h = 120;
  const pad = 8;
  const max = Math.max(1, ...times) * 1.15;
  const n = times.length;
  const pts = times.map(
    (v, i) =>
      [
        pad + (i * (w - 2 * pad)) / Math.max(1, n - 1),
        h - pad - (v / max) * (h - 2 * pad),
      ] as const,
  );
  const line = pts.length
    ? `M${pts.map((p) => `${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(' L')}`
    : '';
  const last = pts[pts.length - 1];
  const first = pts[0];
  const fill =
    last && first
      ? `${line} L${last[0].toFixed(1)} ${h - pad} L${first[0].toFixed(1)} ${h - pad} Z`
      : '';
  const s = triesStatsLike(times);
  const y = (v: number) => h - pad - (v / max) * (h - 2 * pad);
  return (
    <div className="pr-area">
      <svg
        viewBox={`0 0 ${w} ${h}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={`Time of the last ${n} sends`}
      >
        <path className="pr-af" d={fill} />
        <path className="pr-al" d={line} />
        <line className="pr-pl" x1={0} x2={w} y1={y(s.p50)} y2={y(s.p50)} />
        <line className="pr-pl" x1={0} x2={w} y1={y(s.p95)} y2={y(s.p95)} />
      </svg>
      <span className="pr-plab" style={{ top: `${((y(s.p95) / h) * 100).toFixed(1)}%` }}>
        p95 {s.p95}
      </span>
      <span className="pr-plab" style={{ top: `${((y(s.p50) / h) * 100).toFixed(1)}%` }}>
        p50 {s.p50}
      </span>
      <i className="pr-reveal" aria-hidden />
    </div>
  );
}

function triesStatsLike(times: number[]) {
  const sorted = [...times].sort((a, b) => a - b);
  const rank = (p: number) =>
    sorted.length
      ? (sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] as number)
      : 0;
  return { p50: Math.round(rank(50)), p95: Math.round(rank(95)) };
}

function Ring({ f, size }: { f: number; size: number }) {
  const r = size / 2 - 4;
  const c = 2 * Math.PI * r;
  const m = size / 2;
  return (
    <svg
      className="pr-ring3"
      viewBox={`0 0 ${size} ${size}`}
      width={size}
      height={size}
      aria-hidden
    >
      <circle className="pr-rb" cx={m} cy={m} r={r} />
      <circle
        className="pr-rf"
        cx={m}
        cy={m}
        r={r}
        strokeDasharray={`${(c * f).toFixed(1)} ${c.toFixed(1)}`}
        transform={`rotate(-90 ${m} ${m})`}
      />
    </svg>
  );
}

export { Ring as StatsRing };

const codeClass = (s: number) =>
  s >= 500 ? 'pr-s5' : s >= 400 ? 'pr-s4' : s >= 300 ? 'pr-s3' : 'pr-s2';

export function StatsView({
  tries,
  live,
  busy,
  onRepeat,
}: {
  tries: readonly Try[];
  live: boolean;
  busy: boolean;
  onRepeat(times: number): void;
}) {
  const [times, setTimes] = useState(20);
  const s = useMemo(() => triesStats(tries), [tries]);
  if (s.n === 0)
    return (
      <p className="pr-empty">
        Stats need a few sends of this request. Send it, or Repeat it below.
      </p>
    );
  return (
    <div className="pr-stats" data-testid="pulse-stats">
      <div className="pr-stc is-wide">
        <div className="pr-sth">
          <span className="pr-cap">
            <b>Time</b> · the last {s.n} {s.n === 1 ? 'send' : 'sends'}
          </span>
          {s.slowest ? (
            <span className="pr-stv">
              slowest <b>{Math.round(s.slowest.ms)} ms</b> at{' '}
              {new Date(s.slowest.at).toLocaleTimeString('en-GB', {
                hour: '2-digit',
                minute: '2-digit',
              })}
            </span>
          ) : null}
        </div>
        <Area times={s.times} />
      </div>
      <div className="pr-stc">
        <span className="pr-cap">
          <b>Checks passed</b>
        </span>
        <div className="pr-ringw">
          <Ring f={s.passed / s.n} size={58} />
          <div>
            <b className="pr-big">{Math.round((s.passed / s.n) * 100)}%</b>
            <small>
              {s.passed} of {s.n} sends
            </small>
          </div>
        </div>
      </div>
      <div className="pr-stc">
        <span className="pr-cap">
          <b>Status codes</b>
        </span>
        <div
          className="pr-sbar"
          role="img"
          aria-label={s.codes.map(([c, k]) => `${c} ${k} times`).join(', ')}
        >
          {s.codes.map(([c, k]) => (
            <i key={c} className={codeClass(c)} style={{ flex: k }} />
          ))}
        </div>
        <div className="pr-slg">
          {s.codes.map(([c, k]) => (
            <span key={c}>
              <i className={codeClass(c)} />
              {c} × {k}
            </span>
          ))}
        </div>
      </div>
      <div className="pr-stc">
        <span className="pr-cap">
          <b>Size</b>
        </span>
        <b className="pr-big">{sizeLabel(s.size)}</b>
        <small>
          from {sizeLabel(s.sizeMin)} to {sizeLabel(s.sizeMax)}
        </small>
      </div>
      <div className="pr-stc">
        <span className="pr-cap">
          <b>Repeat</b>
        </span>
        <div className="pr-end" style={{ flexWrap: 'wrap' }}>
          <span className="pr-step">
            <button
              type="button"
              aria-label="Fewer"
              onClick={() => setTimes((t) => Math.max(2, t - 5))}
            >
              −
            </button>
            <b>{times} ×</b>
            <button
              type="button"
              aria-label="More"
              onClick={() => setTimes((t) => Math.min(50, t + 5))}
            >
              +
            </button>
          </span>
          <button
            type="button"
            className="pr-btn is-pri is-sm"
            disabled={live || busy}
            onClick={() => onRepeat(times)}
            data-testid="pulse-repeat"
          >
            {busy ? <Orb activity="running" size={20} /> : <Ico name="restore" size={12} />}
            {busy ? 'Sending…' : 'Repeat now'}
          </button>
        </div>
        <small>{live ? 'Never to a live place.' : 'At most 50, one at a time.'}</small>
      </div>
    </div>
  );
}
