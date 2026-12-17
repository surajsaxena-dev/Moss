/**
 * The views of an answer in the room of Pulse, besides the Tree, the charts
 * (Chart.tsx) and Similar (Similar.tsx): Table, Preview, Raw, Shape, Diff and
 * Stats. Each view reads the answer that the page shows; none of them sends a
 * request by itself, except Repeat and the Diff with another place, which you
 * start with a button.
 */

import { openUrl } from '@engine';
import { type CSSProperties, useMemo, useState } from 'react';
import { Orb } from '../../../ui/fx/index.ts';
import { toast } from '../../../ui/toast.ts';
import type { StoredAnswer } from '../answers.ts';
import { type DiffMarks, type JsonNode, nodeAt, type PathPart, shortText } from '../json.ts';
import { csvOf, shapeOf, type Table } from '../shape.ts';
import { pictureForWeb, pictureSearchUrl } from '../similar.ts';
import { sizeLabel } from '../timing.ts';
import { type Try, triesStats } from '../tries.ts';
import { Ico } from './icons.tsx';
import { SlideBar } from './motion.tsx';
import type { ViewId } from './state.ts';

// ---- Table -----------------------------------------------------------------------------------------

function cell(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/** A value that the lens can take: one value, not a list or an object. */
const isOne = (v: unknown) => v !== null && v !== undefined && typeof v !== 'object';

export function TableView({
  table,
  sort,
  onSort,
  lens,
  onLens,
}: {
  table: Table | null;
  sort: { col: string | null; dir: 1 | -1 };
  onSort(col: string): void;
  /** The path under the lens, and a click on a cell. Null: the rows have no path in the answer (CSV). */
  lens: string | null;
  onLens: ((path: string, el: HTMLElement) => void) | null;
}) {
  const rows = useMemo(() => {
    if (!table) return [];
    const list = table.rows.slice(0, 2000).map((r, i) => [r, i] as const);
    if (!sort.col) return list;
    const c = sort.col;
    return [...list].sort(([a], [b]) => {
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
            {rows.map(([r, at], i) => (
              <tr key={at} style={{ '--dl': `${Math.min(i, 12) * 40}ms` } as CSSProperties}>
                {table.columns.map((c) => {
                  const text =
                    typeof r[c] === 'number' ? (r[c] as number).toLocaleString('en') : cell(r[c]);
                  // A column with a name that a path cannot hold has no lens.
                  const path =
                    onLens && isOne(r[c]) && /^[A-Za-z_$][\w$-]*$/.test(c)
                      ? `${table.path}[${at}].${c}`
                      : null;
                  return (
                    <td key={c} className={num(c) ? 'is-n' : ''} title={cell(r[c])}>
                      {path ? (
                        <button
                          type="button"
                          className={`pr-jv ${lens === path ? 'is-on' : ''}`}
                          // One stop of Tab for each row would be too many: the JSON view has them all.
                          tabIndex={-1}
                          data-path={path}
                          onClick={(e) => onLens?.(path, e.currentTarget)}
                        >
                          {text}
                        </button>
                      ) : (
                        text
                      )}
                    </td>
                  );
                })}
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

const isPicture = (answer: StoredAnswer, type: string) =>
  type.startsWith('image/') &&
  (answer.bodyBase64 !== undefined || (type === 'image/svg+xml' && answer.body !== undefined));

/** The view that suits an answer best, until you pick one. */
export function viewFor(answer: StoredAnswer, type: string, isTable: boolean): ViewId {
  if (isPicture(answer, type) || (answer.body !== undefined && /html/.test(type))) return 'preview';
  return isTable ? 'table' : 'tree';
}

/** A picture: how large it is, and the web for pictures like it (only when you press the button). */
function PictureView({ answer, type }: { answer: StoredAnswer; type: string }) {
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const web = pictureForWeb(answer.url);
  // An SVG in <img> runs no script and loads nothing from outside.
  const src =
    answer.bodyBase64 !== undefined
      ? `data:${type};base64,${answer.bodyBase64}`
      : `data:${type},${encodeURIComponent(answer.body ?? '')}`;
  return (
    <>
      <div className="pr-vtop">
        <span className="pr-cap">
          {[
            size ? `${size.w} × ${size.h}` : null,
            type.replace(/^image\//, '').toUpperCase(),
            sizeLabel(answer.bytes),
          ]
            .filter(Boolean)
            .join(' · ')}
        </span>
        <span className="pr-end">
          {web.ok ? null : <span className="pr-quiet">{web.why}</span>}
          <button
            type="button"
            className="pr-btn is-ghost is-sm"
            disabled={!web.ok}
            title="Opens Google in your browser with the address of this picture"
            onClick={() => web.ok && openUrl(pictureSearchUrl(web.url))}
            data-testid="pulse-similar-pictures"
          >
            <Ico name="picture" size={12} />
            Similar pictures on the web
          </button>
        </span>
      </div>
      <div className="pr-image">
        <img
          src={src}
          alt="The answer"
          style={size ? ({ '--w': size.w } as CSSProperties) : undefined}
          onLoad={(e) => {
            const { naturalWidth: w, naturalHeight: h } = e.currentTarget;
            setSize(w && h ? { w, h } : null);
          }}
        />
      </div>
    </>
  );
}

export function PreviewView({ answer, type }: { answer: StoredAnswer; type: string }) {
  if (isPicture(answer, type)) return <PictureView answer={answer} type={type} />;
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
      Preview draws HTML pages and pictures. This answer is {type || 'text'}: use JSON, Table or
      Raw.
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

/** The values that differ, side by side. */
export function DiffTable({ rows, left, right }: { rows: DiffRow[]; left: string; right: string }) {
  if (rows.length === 0) return <p className="pr-empty">No value differs.</p>;
  return (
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
  );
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
      ) : (
        <DiffTable rows={rows} left={left} right={right} />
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
