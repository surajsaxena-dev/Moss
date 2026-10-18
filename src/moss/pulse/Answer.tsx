/**
 * The parts of an answer that the request page, the sheet and the room
 * share: the thread of its time (a loop that goes out and comes back, a
 * straight line, or the hem of the sheet), its head, and its body (JSON with
 * folds and what changed, text, or an image).
 */
import { type ReactNode, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { StoredAnswer } from './answers.ts';
import { type JsonLine, jsonLines, parseJson, type Token } from './json.ts';
import { Cap, PIcon, StatusWord } from './parts.tsx';
import type { Change, Shot } from './run.ts';
import { msLabel, type Phase, phasesOf, sizeLabel, threadPlan } from './timing.ts';

/** "14:02" today, "yesterday, 18:02", or "Oct 16, 18:02". */
export function whenText(at: number, now = Date.now()): string {
  const d = new Date(at);
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const day = (x: Date) => `${x.getFullYear()}-${x.getMonth()}-${x.getDate()}`;
  if (day(d) === day(new Date(now))) return time;
  if (day(d) === day(new Date(now - 86_400_000))) return `yesterday, ${time}`;
  return `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${time}`;
}

/** The type of an answer, from its Content-Type header. */
export function contentType(a: StoredAnswer): string {
  const h = a.headers.find(([n]) => n.toLowerCase() === 'content-type');
  return (h?.[1].split(';')[0] ?? '').trim().toLowerCase();
}

/** The kind of a body for its caption: JSON, TEXT, PNG… */
export function bodyKind(a: StoredAnswer): string {
  const t = contentType(a);
  if (a.body !== undefined && (t.includes('json') || parseJson(a.body) !== null)) return 'JSON';
  if (t.startsWith('image/')) return (t.slice(6).split('+')[0] ?? 'image').toUpperCase();
  if (a.body !== undefined) return t.includes('html') ? 'HTML' : t.includes('xml') ? 'XML' : 'Text';
  return t ? t.toUpperCase() : 'Bytes';
}

/** The phases of an answer: out to the first byte, and the rest. */
export function phasesOfAnswer(a: StoredAnswer): { out: Phase[]; done: Phase; total: number } {
  return phasesOf(a.timings);
}

// ---- The thread of the time ----------------------------------------------------------------------

/**
 * The loop of the request page: out through the phases (to scale), a turn at
 * the host with the status, and back with the rest of the answer. "out": the
 * request is out, only the start and the host show.
 */
export function Loop({
  answer,
  host,
  width,
  state,
}: {
  answer: StoredAnswer | null;
  host: string;
  width: number;
  state: 'out' | 'back';
}) {
  const H = 92;
  const x0 = 7;
  const yT = 13;
  const yB = H - 13;
  const r = (yB - yT) / 2;
  const p = answer ? phasesOfAnswer(answer) : null;
  const out = p?.out ?? [];
  const W = Math.max(160, width);
  const plan = threadPlan(out, W, { x0 });
  const xs = plan.xs;
  const xE = (out.length > 0 ? xs[xs.length - 1] : x0 + W) as number;
  const turnX = xE + r + 18;
  const labels = plan.labels.map((x, i) => (i ? x : x + 8));
  return (
    <div className="pl-loop" style={{ height: H }} data-state={state}>
      <svg width={W + r + 12 + x0} height={H} aria-hidden>
        {state === 'out' || !answer ? (
          <path className="pl-wait-line" d={`M${x0 + 10} ${yT} L${xE} ${yT}`} />
        ) : (
          <>
            {out.map((ph, i) => (
              <path
                key={ph.key}
                className="pl-seg"
                data-i={i}
                pathLength={1}
                d={`M${xs[i]} ${yT} L${xs[i + 1]} ${yT}`}
              />
            ))}
            <path
              className="pl-turn"
              pathLength={1}
              d={`M${xE} ${yT} A ${r} ${r} 0 0 1 ${xE} ${yB}`}
            />
            <path className="pl-back" pathLength={1} d={`M${xE} ${yB} L${x0} ${yB}`} />
            {xs.slice(1, -1).map((x, i) => (
              <circle key={x} className="pl-knot" data-i={i} cx={x} cy={yT} r={3.6} />
            ))}
            {out.length > 0 ? <circle className="pl-knot is-end" cx={xE} cy={yT} r={3.6} /> : null}
            <circle className="pl-dot" cx={x0} cy={yB} r={4} />
          </>
        )}
        <circle className="pl-ring" cx={x0} cy={yT} r={5} />
      </svg>
      {answer && state === 'back'
        ? out.map((ph, i) => (
            <span
              key={ph.key}
              className="pl-lab"
              data-i={i}
              style={{ left: labels[i], top: yT + 11 }}
            >
              <i>{ph.name}</i>
              <b>{msLabel(ph.ms)}</b>
            </span>
          ))
        : null}
      {answer && state === 'back' && p ? (
        <span className="pl-lab is-back" style={{ left: x0 + 16, top: yB - 9 }}>
          <i>{p.done.name}</i>
          <b>{msLabel(p.done.ms)}</b>
        </span>
      ) : null}
      <span className="pl-loop-host" style={{ left: turnX, top: yT - 7 }}>
        <PIcon name="globe" size={11} />
        {host}
      </span>
      {answer && state === 'back' ? (
        <>
          <span className="pl-loop-arrive" style={{ left: turnX, top: H / 2 - 17 }}>
            <StatusWord status={answer.status} text={answer.statusText} size="lg" />
          </span>
          <span className="pl-loop-size" style={{ left: turnX, top: yB - 8 }}>
            {msLabel(answer.timings.total)} · {sizeLabel(answer.bytes)}
          </span>
        </>
      ) : null}
    </div>
  );
}

/** The time as one straight thread (the room): a knot at the end of each phase, the names under it. */
export function PassLine({ answer, width }: { answer: StoredAnswer; width: number }) {
  const p = phasesOfAnswer(answer);
  const all = [...p.out, p.done];
  const plan = threadPlan(all, Math.max(200, width), { x0: 6 });
  const xs = plan.xs;
  const end = xs[xs.length - 1] as number;
  const y = 8;
  return (
    <div className="pl-passline" style={{ width: end + 6 }}>
      <svg width={end + 6} height={16} aria-hidden>
        <path className="pl-seg" pathLength={1} d={`M6 ${y} L${end} ${y}`} />
        {xs.slice(1, -1).map((x, i) => (
          <circle key={x} className="pl-knot" data-i={i} cx={x} cy={y} r={3.4} />
        ))}
        <circle className="pl-ring" cx={6} cy={y} r={4.6} />
        <circle className="pl-dot" cx={end} cy={y} r={3.8} />
      </svg>
      {all.map((ph, i) => (
        <span
          key={ph.key}
          className={`pl-lab ${i === all.length - 1 ? 'is-end' : ''}`}
          data-i={i}
          style={{ left: plan.labels[i] }}
        >
          <i>{ph.name}</i>
          <b>{msLabel(ph.ms)}</b>
        </span>
      ))}
    </div>
  );
}

/** The parts of the hem of the sheet: a phase of the time, or a request of a set. */
export interface HemPart {
  key: string;
  name: string;
  ms: number;
  pick?: number;
  bad?: boolean;
  wait?: boolean;
}

/**
 * The hem of the sheet: the seam along its top edge is the thread. A ring
 * where it starts, a knot at the end of each part (or a numbered pick at the
 * start of each request of a set), a dot at the end.
 */
export function Hem({
  parts,
  width,
  picks = false,
  hold = null,
}: {
  parts: readonly HemPart[];
  width: number;
  picks?: boolean;
  hold?: string | null;
}) {
  const inset = 30;
  const y = 1;
  if (hold !== null || parts.length === 0) {
    return (
      <div className="pl-hem is-wait">
        <svg width={width} height={14} aria-hidden>
          <path className="pl-hem-seam" d={`M0 ${y} L${width} ${y}`} />
          {hold !== null ? (
            <path className="pl-wait-line" d={`M${inset} ${y} L${width - inset} ${y}`} />
          ) : null}
          <circle className="pl-ring" cx={inset} cy={y + 0.5} r={5} />
        </svg>
        {hold ? (
          <span className="pl-hem-hold" style={{ left: inset - 6 }}>
            <PIcon name="clock" size={11} />
            {hold}
          </span>
        ) : null}
      </div>
    );
  }
  const phases: Phase[] = parts.map((p) => ({ key: 'first', name: p.name, ms: p.ms }));
  const plan = threadPlan(phases, width - 2 * inset, { x0: inset, min: 14, gap: 16 });
  const xs = plan.xs;
  const end = xs[xs.length - 1] as number;
  const starts = picks ? xs.map((x) => x - 9) : xs.map((x, i) => (i ? x + 2 : x - 4));
  const lx = threadPlanLabels(starts, phases);
  return (
    <div className={`pl-hem ${picks ? 'is-set' : ''}`}>
      <svg width={width} height={14} aria-hidden>
        <path className="pl-hem-seam" d={`M0 ${y} L${width} ${y}`} />
        {parts.map((p, i) => (
          <path
            key={p.key}
            className={`pl-hem-seg ${p.bad ? 'is-bad' : ''}`}
            data-i={i}
            pathLength={1}
            d={`M${xs[i]} ${y} L${xs[i + 1]} ${y}`}
            style={p.wait ? { opacity: 0.25 } : undefined}
          />
        ))}
        {picks
          ? null
          : xs
              .slice(1, -1)
              .map((x, i) => (
                <circle key={x} className="pl-knot" data-i={i} cx={x} cy={y + 0.5} r={3.4} />
              ))}
        {picks ? null : <circle className="pl-ring" cx={xs[0]} cy={y + 0.5} r={5} />}
        <circle className="pl-dot" cx={end} cy={y + 0.5} r={4} />
      </svg>
      {picks
        ? parts.map((p, i) => (
            <span
              key={`${p.key}-pick`}
              className={`pl-hem-pick ${p.bad ? 'is-bad' : p.wait ? 'is-wait' : ''}`}
              data-i={i}
              style={{ left: xs[i] }}
            >
              {p.pick}
            </span>
          ))
        : null}
      {parts.map((p, i) => (
        <span key={`${p.key}-lab`} className="pl-lab" data-i={i} style={{ left: lx[i] }}>
          <i>{p.name}</i>
          <b>{p.wait ? '–' : msLabel(p.ms)}</b>
        </span>
      ))}
    </div>
  );
}

/** The labels of a hem, from the starts of its parts (no overlap). */
function threadPlanLabels(starts: readonly number[], phases: readonly Phase[]): number[] {
  const out: number[] = [];
  let right = -Infinity;
  const widths = phases.map((p) =>
    Math.max(p.name.length * 8.5 * 0.74, 7.5 * msLabel(p.ms).length),
  );
  phases.forEach((_, i) => {
    const x = Math.max(starts[i] as number, right + 16);
    out.push(x);
    right = x + (widths[i] as number);
  });
  // The last label ends at the end of the thread.
  const n = out.length - 1;
  const end = (starts[starts.length - 1] as number) + 9;
  if (n >= 0 && (out[n] as number) + (widths[n] as number) > end)
    out[n] = Math.max(
      end - (widths[n] as number),
      n > 0 ? (out[n - 1] as number) + (widths[n - 1] as number) + 16 : 0,
    );
  return out;
}

/** The hem of an answer: its phases, from the start to the end. */
export function hemParts(a: StoredAnswer): HemPart[] {
  const p = phasesOfAnswer(a);
  return [...p.out, p.done].map((x) => ({ key: x.key, name: x.name, ms: x.ms }));
}

// ---- The head of an answer -------------------------------------------------------------------------

/** "Same as the last answer, 14:02", or "What changed since the last run" with its legend. */
export function ChangeNote({ change }: { change: Change }) {
  if (change.kind === 'same')
    return (
      <span className="pl-same">
        <PIcon name="diff" size={12} />
        Same as the last answer, {whenText(change.at)}
      </span>
    );
  if (change.kind === 'json') {
    const c = change.marks.counts;
    return (
      <span className="pl-chg">
        {c.added ? (
          <>
            <i className="is-add" />
            {c.added} new
          </>
        ) : null}
        {c.changed ? (
          <>
            <i className="is-chg" />
            {c.changed} changed
          </>
        ) : null}
        {c.gone ? (
          <>
            <i className="is-gone" />
            {c.gone} gone
          </>
        ) : null}
      </span>
    );
  }
  if (change.kind === 'text')
    return (
      <span className="pl-same">
        <PIcon name="diff" size={12} />
        Not the same as the last answer, {whenText(change.at)}
      </span>
    );
  if (change.kind === 'big')
    return (
      <span className="pl-same" title="Pulse compares two answers part by part up to 512 KB">
        <PIcon name="diff" size={12} />
        Too large to compare with the last answer, {whenText(change.at)}
      </span>
    );
  return null;
}

/** The caption of an answer: "ANSWER · JSON · HEADERS 9 ›", or "WHAT CHANGED since the last run · yesterday, 18:02". */
export function AnswerCaption({
  answer,
  change,
  headersOpen,
  onHeaders,
}: {
  answer: StoredAnswer;
  change: Change;
  headersOpen: boolean;
  onHeaders(): void;
}) {
  if (change.kind === 'json')
    return (
      <Cap>
        <b>What changed</b> since the last run · {whenText(change.at)}
      </Cap>
    );
  return (
    <>
      <Cap>
        <b>Answer</b> · {bodyKind(answer)}
      </Cap>
      <Cap>
        <button
          type="button"
          onClick={onHeaders}
          aria-expanded={headersOpen}
          data-testid="pulse-headers"
        >
          Headers <b>{answer.headers.length}</b>
          <PIcon name={headersOpen ? 'down' : 'chev'} size={10} />
        </button>
      </Cap>
    </>
  );
}

export function HeadersList({ answer }: { answer: StoredAnswer }) {
  return (
    <dl className="pl-headers">
      {answer.headers.map(([n, v], i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: two headers can have one name
        <div key={i} style={{ display: 'contents' }}>
          <dt>{n}</dt>
          <dd title={v}>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

// ---- The body ------------------------------------------------------------------------------------

const TOKEN_CLASS: Record<Token['k'], string> = {
  key: 'pl-k',
  str: 'pl-s',
  num: 'pl-n',
  lit: 'pl-l',
  p: 'pl-p',
  fold: 'pl-fold',
  was: 'pl-was',
  now: 'pl-now',
  tag: 'pl-tag',
};

/** The lines of a JSON answer, with the carets of its folds and the marks of a change. */
export function JsonView({
  lines,
  onFold,
  max = 80,
}: {
  lines: readonly JsonLine[];
  onFold(id: string, open: boolean): void;
  max?: number;
}) {
  const [all, setAll] = useState(false);
  const shown = all ? lines : lines.slice(0, max);
  return (
    <div className="pl-json">
      {shown.map((l) => (
        <div key={l.id} className={`pl-ln ${l.mark ? `is-${l.mark}` : ''}`} data-line={l.id}>
          {l.mark === 'add' ? (
            <span className="pl-fg">+</span>
          ) : l.mark === 'chg' ? (
            <span className="pl-fg">~</span>
          ) : l.mark === 'gone' ? (
            <span className="pl-fg">−</span>
          ) : l.caret && l.fold ? (
            <button
              type="button"
              className="pl-fg"
              onClick={() => onFold(l.fold as string, l.caret === 'closed')}
              aria-label={l.caret === 'open' ? 'Fold' : 'Open'}
              aria-expanded={l.caret === 'open'}
            >
              <PIcon name={l.caret === 'open' ? 'down' : 'chev'} size={11} stroke={1.6} />
            </button>
          ) : (
            <span className="pl-fg" />
          )}
          <span className="pl-tx">
            {'  '.repeat(l.depth)}
            {l.tokens.map((t, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: the tokens of a line keep their order
              <span key={i} className={TOKEN_CLASS[t.k]}>
                {t.k === 'fold' ? fold(t.text) : t.text}
              </span>
            ))}
          </span>
        </div>
      ))}
      {!all && lines.length > max ? (
        <button type="button" className="pl-more pl-link" onClick={() => setAll(true)}>
          {lines.length - max} more lines · Show all
        </button>
      ) : null}
    </div>
  );
}

/** "{ 3 keys }" with its count in the ink. */
function fold(text: string): ReactNode {
  const m = /^([{[]) (\d+ \w+) ([}\]])$/.exec(text);
  if (!m) return text;
  return (
    <>
      {m[1]} <i>{m[2]}</i> {m[3]}
    </>
  );
}

/** The folds that a person chose in an answer. */
export function useFolds(): [Map<string, boolean>, (id: string, open: boolean) => void] {
  const [folds, setFolds] = useState<Map<string, boolean>>(() => new Map());
  return [folds, (id, open) => setFolds((m) => new Map(m).set(id, open))];
}

/** A larger image does not show: its data would stay in the page as a long data address. */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

/** The body of an answer: JSON (with what changed), text, an image, or bytes. */
export function AnswerBody({
  answer,
  change,
  compact = false,
  folds,
  onFold,
}: {
  answer: StoredAnswer;
  change: Change;
  compact?: boolean;
  folds: ReadonlyMap<string, boolean>;
  onFold(id: string, open: boolean): void;
}) {
  const root = useMemo(
    () => (answer.body !== undefined ? parseJson(answer.body) : null),
    [answer.body],
  );
  const lines = useMemo(
    () =>
      root
        ? jsonLines(root, { folds, compact, diff: change.kind === 'json' ? change.marks : null })
        : null,
    [root, folds, compact, change],
  );
  if (lines) return <JsonView lines={lines} onFold={onFold} />;
  if (answer.body !== undefined) {
    if (answer.body === '') return <p className="pl-more">No body.</p>;
    const text = answer.body.length > 40_000 ? `${answer.body.slice(0, 40_000)}\n…` : answer.body;
    return <pre className="pl-text-body">{text}</pre>;
  }
  const type = contentType(answer);
  if (
    answer.bodyBase64 !== undefined &&
    type.startsWith('image/') &&
    (answer.bodyBase64.length * 3) / 4 > MAX_IMAGE_BYTES
  )
    return (
      <p className="pl-more">
        Too large to show: {bodyKind(answer).toLowerCase()} · {sizeLabel(answer.bytes)}.
      </p>
    );
  if (answer.bodyBase64 !== undefined && type.startsWith('image/') && !answer.truncated)
    return (
      <div className="pl-image">
        <img
          src={`data:${type};base64,${answer.bodyBase64}`}
          alt={`The answer, as ${bodyKind(answer)}`}
        />
        <span className="pl-img-chip">
          <PIcon name="image" size={12} />
          {bodyKind(answer).toLowerCase()} · {sizeLabel(answer.bytes)}
        </span>
      </div>
    );
  if (answer.bodyBase64 === undefined && answer.bytes > 0)
    return (
      <p className="pl-more">
        This answer was larger than 2 MB: its body stays with the page that got it.
      </p>
    );
  return <p className="pl-more">{sizeLabel(answer.bytes)} of bytes that are not text.</p>;
}

/** The checks of an answer as a row of picks (the sheet and the room). */
export function ChecksRow({ shot, className = 'pl-ckrow' }: { shot: Shot; className?: string }) {
  if (shot.answer.checks.length === 0) return null;
  return (
    <div className={className}>
      {shot.answer.checks.map((c, i) => (
        <span key={c.line} className="pl-ck">
          <span className={`pl-pick ${c.ok === false ? 'is-bad' : c.ok === null ? 'is-ring' : ''}`}>
            {i + 1}
          </span>
          <CheckText text={c.text} />
          <CheckGot ok={c.ok} got={c.got} want={c.want} problem={c.problem} />
        </span>
      ))}
    </div>
  );
}

/** The text of a check, with its {{values}} as chips. */
export function CheckText({ text }: { text: string }) {
  return (
    <span>
      {text.split(/(\{\{\s*[A-Za-z_][\w.-]*\s*\}\})/).map((part, i) =>
        /^\{\{/.test(part) ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: the parts of a check keep their order
          <span key={i} className="pl-tok">
            {part}
          </span>
        ) : (
          part
        ),
      )}
    </span>
  );
}

function CheckGot({
  ok,
  got,
  want,
  problem,
}: {
  ok: boolean | null;
  got: string;
  want: string | null;
  problem: string | null;
}) {
  if (problem) return <span className="pl-got is-problem">{problem}</span>;
  if (ok)
    return (
      <span className="pl-got is-ok">
        <PIcon name="check" size={12} stroke={1.8} />
        {got}
      </span>
    );
  return (
    <span className="pl-got is-bad">
      <PIcon name="x" size={11} stroke={1.8} />
      got {got}
      {want ? <span className="pl-want">· wanted {want}</span> : null}
    </span>
  );
}

/**
 * A failed check tied to the value that it read: a red thread from its pick
 * to the line of the answer (the sheet and the room). The parts are found in
 * a root by their selectors; the thread draws itself once.
 */
export function FailTie({ tie }: { tie: string }) {
  const svg = useRef<SVGSVGElement | null>(null);
  const [g, setG] = useState<{ d: string; a: [number, number]; b: [number, number] } | null>(null);
  useLayoutEffect(() => {
    // The root is the parent of the thread (its own ref is set after this effect of its child).
    const el = svg.current?.parentElement;
    if (!el) return;
    const read = () => {
      const pick = el.querySelector('.pl-vfail .pl-pick');
      const line = el.querySelector(`.pl-ln[data-line="${CSS.escape(tie)}"]`);
      if (!pick || !line) {
        setG(null);
        return;
      }
      const R = el.getBoundingClientRect();
      const F = pick.getBoundingClientRect();
      const T = line.getBoundingClientRect();
      const x1 = F.left - R.left;
      const y1 = F.top + F.height / 2 - R.top;
      const xl = x1 - 14;
      const y2 = T.top + T.height / 2 - R.top;
      const x2 = T.left - R.left + 2;
      setG({
        d: tiePath(
          [
            [x1, y1],
            [xl, y1],
            [xl, y2],
            [x2, y2],
          ],
          9,
        ),
        a: [x1, y1],
        b: [x2, y2],
      });
    };
    read();
    const r = new ResizeObserver(read);
    r.observe(el);
    return () => r.disconnect();
  }, [tie]);
  return (
    <svg ref={svg} className="pl-fail-thread" aria-hidden>
      {g ? (
        <>
          <path className="pl-draw" pathLength={1} d={g.d} />
          <circle className="is-node" cx={g.a[0]} cy={g.a[1]} r={4} />
          <circle className="is-dot" cx={g.b[0]} cy={g.b[1]} r={3.5} />
        </>
      ) : null}
    </svg>
  );
}

/** A path through points with rounded corners. */
export function tiePath(pts: ReadonlyArray<readonly [number, number]>, r = 12): string {
  const first = pts[0];
  if (!first) return '';
  let d = `M${first[0]} ${first[1]}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const [x0, y0] = pts[i - 1] as readonly [number, number];
    const [x1, y1] = pts[i] as readonly [number, number];
    const [x2, y2] = pts[i + 1] as readonly [number, number];
    const l1 = Math.hypot(x1 - x0, y1 - y0) || 1;
    const l2 = Math.hypot(x2 - x1, y2 - y1) || 1;
    const rr = Math.min(r, l1 / 2, l2 / 2);
    d += ` L${x1 - ((x1 - x0) / l1) * rr} ${y1 - ((y1 - y0) / l1) * rr} Q${x1} ${y1} ${x1 + ((x2 - x1) / l2) * rr} ${y1 + ((y2 - y1) / l2) * rr}`;
  }
  const last = pts[pts.length - 1] as readonly [number, number];
  return `${d} L${last[0]} ${last[1]}`;
}
