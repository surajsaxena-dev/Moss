/**
 * The views of Atman that all looks share:
 *
 * - Values as a list, or as cards with a small preview of
 *   each value (a line, bars, a small table, a date). A dot marks a value
 *   that the last run changed. Space, Enter or a double-click opens a value
 *   as a large view.
 * - A picked run of the river shows the values as they were after it.
 * - The console as its log, or as a stack of run cards: the newest run in
 *   front with its output, the older runs behind it.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { Wait } from '../ui/fx/index.ts';
import { Glyph } from '../ui/icons.tsx';
import {
  ConsoleInput,
  ConsoleLog,
  DetailBody,
  InputRequest,
  numbersOf,
  readVariable,
  typeTone,
  type VarDetail,
  VariableList,
} from './atman.tsx';
import { useDialogFocus } from './focus.ts';
import {
  type Session,
  useJupyter,
  type VarPreview,
  type VarRow,
  watchPreviews,
  watchVariables,
} from './jupyter.ts';
import { OutputRepo, OutputView } from './Outputs.tsx';
import { MadeFrom, useChangedNames, useRuns, VarSnapshot } from './River.tsx';
import { pickRun, useRiver } from './runs.ts';

/** A line of numbers as an SVG path, for a preview. */
function Spark({
  values,
  w,
  h,
  area = true,
}: {
  values: number[];
  w: number;
  h: number;
  area?: boolean;
}) {
  if (values.length < 2) return null;
  const neg = values.some((v) => v < 0);
  if (neg) {
    const mx = Math.max(...values.map(Math.abs)) || 1;
    const bw = Math.max(2, (w - (values.length - 1) * 2) / values.length);
    const z = h / 2;
    return (
      <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden>
        <line x1={0} x2={w} y1={z} y2={z} className="rumi-spark-axis" />
        {values.map((v, i) => {
          const bh = Math.max(1, (Math.abs(v) / mx) * (h / 2 - 2));
          return (
            <rect
              // biome-ignore lint/suspicious/noArrayIndexKey: the bars keep their order
              key={i}
              x={i * (bw + 2)}
              y={v >= 0 ? z - bh : z}
              width={bw}
              height={bh}
              rx={1.5}
              className={v >= 0 ? 'rumi-spark-up' : 'rumi-spark-down'}
            />
          );
        })}
      </svg>
    );
  }
  const mn = Math.min(...values);
  const mx = Math.max(...values);
  const pts = values.map((v, i) => [
    (i / (values.length - 1)) * w,
    h - 3 - ((v - mn) / (mx - mn || 1)) * (h - 6),
  ]);
  const d = pts
    .map((p, i) => `${i ? 'L' : 'M'}${(p[0] as number).toFixed(1)} ${(p[1] as number).toFixed(1)}`)
    .join(' ');
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden>
      {area ? <path d={`${d} L${w} ${h} L0 ${h}Z`} className="rumi-spark-area" /> : null}
      <path d={d} className="rumi-spark-line" />
    </svg>
  );
}

function Preview({ p, row }: { p: VarPreview | null | undefined; row: VarRow }) {
  if (p?.kind === 'nums') return <Spark values={p.values} w={196} h={34} />;
  if (p?.kind === 'table') {
    return (
      <table className="rumi-card-table">
        <thead>
          <tr>
            {p.columns.slice(0, 4).map((c) => (
              <th key={c}>{c}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {p.rows.slice(0, 2).map((r, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the rows keep their order
            <tr key={i}>
              {r.slice(0, 4).map((c, j) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: the cells keep their order
                <td key={j}>{c}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    );
  }
  const text = p?.kind === 'text' ? p.text : row.value;
  // A short single value (a number, a date, a short text) shows large; a list or an array does not.
  const big = text.length < 22 && !/[[\]{}(]/.test(text) && typeTone(row.type) !== 'series';
  return <p className={`rumi-card-text ${big ? 'is-big' : ''}`}>{text}</p>;
}

/** The variables as cards, each with a small preview of its value. */
export function VarCards({
  session,
  onOpen,
  selected,
  onSelect,
}: {
  session: Session;
  onOpen(name: string): void;
  selected: string | null;
  onSelect(name: string): void;
}) {
  const rows = useJupyter((s) => s.variables[session.id]);
  const changed = useChangedNames(session);
  useEffect(() => {
    watchVariables(session.id, true);
    watchPreviews(session.id, true);
    return () => {
      watchPreviews(session.id, false);
      watchVariables(session.id, false);
    };
  }, [session.id]);
  if (!session.variables) {
    return (
      <p className="rumi-moss-note">The cards need a Python kernel (Python with ipykernel).</p>
    );
  }
  if (rows === null || rows === undefined)
    return (
      <p className="rumi-moss-note">
        <Wait activity="reading">Reading the variables…</Wait>
      </p>
    );
  if (rows.length === 0) return <p className="rumi-moss-note">No variable yet.</p>;
  return (
    <div className="rumi-cards" data-testid="atman-variables" role="listbox" aria-label="Variables">
      {rows.map((v) => (
        <div
          key={v.name}
          role="option"
          tabIndex={0}
          aria-selected={selected === v.name}
          className={`rumi-card ${selected === v.name ? 'is-selected' : ''}`}
          onClick={() => onSelect(v.name)}
          onDoubleClick={() => onOpen(v.name)}
          onKeyDown={(e) => {
            if (e.key === ' ' || e.key === 'Enter') {
              e.preventDefault();
              onOpen(v.name);
            }
          }}
          data-testid={`atman-card-${v.name}`}
        >
          <div className="rumi-card-head">
            <b>{v.name}</b>
            {changed.has(v.name) ? (
              <span className="rumi-card-changed" title="The last run changed it" />
            ) : null}
            <span className={`rumi-type-chip is-${typeTone(v.type)}`}>{v.type}</span>
            <span className="rumi-card-size">{v.size}</span>
          </div>
          <div className="rumi-card-body">
            <Preview p={v.preview} row={v} />
          </div>
        </div>
      ))}
    </div>
  );
}

/** The facts of a list of numbers: the mean, the lowest and the highest value. */
function facts(nums: number[]) {
  const sum = nums.reduce((a, b) => a + b, 0);
  const fmt = (n: number) =>
    Math.abs(n) >= 1000 ? Math.round(n).toLocaleString() : Number(n.toPrecision(4)).toString();
  return [
    ['Mean', fmt(sum / nums.length)],
    ['Lowest', fmt(Math.min(...nums))],
    ['Highest', fmt(Math.max(...nums))],
    ['Values', String(nums.length)],
  ] as const;
}

/** A value as a large view: a chart and facts for a list of numbers, then the table. */
export function VarLarge({
  session,
  name,
  onClose,
}: {
  session: Session;
  name: string;
  onClose(): void;
}) {
  const [detail, setDetail] = useState<VarDetail | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  useDialogFocus(box);
  useEffect(() => {
    let live = true;
    void readVariable(session, name).then((d) => live && setDetail(d));
    return () => {
      live = false;
    };
  }, [session, name]);
  const nums = detail ? numbersOf(detail) : null;
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a click outside the view closes it
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes it too
    <div className="rumi-dialog-back is-slab" onClick={onClose}>
      <div
        ref={box}
        tabIndex={-1}
        className="rumi-var-large"
        role="dialog"
        aria-modal="true"
        aria-label={`The value of ${name}`}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onClose();
        }}
        data-testid="atman-variable"
      >
        <div className="rumi-var-large-head">
          <Glyph name="variable" size={16} />
          <b>{name}</b>
          {detail ? (
            <span className={`rumi-type-chip is-${typeTone(detail.type ?? '')}`}>
              {detail.type}
            </span>
          ) : null}
          <span className="rumi-moss-note">{detail?.size}</span>
          <span className="flex-1" />
          <button type="button" className="rumi-moss-icon" aria-label="Close" onClick={onClose}>
            <Glyph name="close" size={14} />
          </button>
        </div>
        {!detail ? (
          <p className="rumi-moss-note">
            <Wait activity="reading">Reading the value…</Wait>
          </p>
        ) : null}
        {detail && nums ? (
          <div className="rumi-var-large-chart">
            <Spark values={nums} w={560} h={180} />
            <div className="rumi-facts">
              {facts(nums).map(([k, v]) => (
                <span key={k}>
                  <small>{k}</small>
                  {v}
                </span>
              ))}
            </div>
          </div>
        ) : null}
        {detail ? <DetailBody detail={detail} /> : null}
      </div>
    </div>
  );
}

/** Values of a look: a list or cards; a picked run shows its values. */
export function VariablesPane({
  session,
  view,
  madeFrom = 'auto',
}: {
  session: Session;
  view: 'list' | 'cards';
  /** "side": always show Made from next to the values; "auto": when a value is selected. */
  madeFrom?: 'side' | 'auto' | 'off';
}) {
  const picked = useRiver((s) => s.picked[session.id] ?? null);
  const [selected, setSelected] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const showMade = madeFrom === 'side' || (madeFrom === 'auto' && selected !== null);
  return (
    <div className={`rumi-vars-pane ${showMade ? 'has-made' : ''}`}>
      <div className="rumi-vars-main">
        {picked ? (
          <VarSnapshot session={session} selected={selected} onSelect={setSelected} />
        ) : view === 'cards' ? (
          <VarCards session={session} onOpen={setOpen} selected={selected} onSelect={setSelected} />
        ) : (
          <VariableList
            session={session}
            onOpen={setOpen}
            selected={selected}
            onSelect={(n) => setSelected((s) => (s === n ? null : n))}
          />
        )}
      </div>
      {showMade ? <MadeFrom session={session} name={selected} /> : null}
      {open ? <VarLarge session={session} name={open} onClose={() => setOpen(null)} /> : null}
    </div>
  );
}

/** The console as a stack of run cards: the newest in front, the older behind it. */
export function RunStack({ session, theme }: { session: Session; theme: string }) {
  const cells = useJupyter((s) => s.cells[session.id]);
  const input = useJupyter((s) => s.input[session.id]);
  const runs = useRuns(session);
  const picked = useRiver((s) => s.picked[session.id] ?? null);
  const [front, setFront] = useState<string | null>(null);
  const list = (cells ?? []).filter((c) => c.code.trim() !== '' || c.outputs.length > 0);
  const shown = list.find((c) => c.msgId === (front ?? picked)) ?? list.at(-1) ?? null;
  const earlier = useMemo(
    () =>
      list
        .filter((c) => c.msgId !== shown?.msgId)
        .slice(-4)
        .reverse(),
    [list, shown?.msgId],
  );
  const run = runs.find((r) => r.msgId === shown?.msgId);
  return (
    <div className="rumi-stack" data-testid="atman-console">
      {earlier.length ? (
        <div className="rumi-stack-earlier">
          <span>
            {list.length - 1} earlier {list.length - 1 === 1 ? 'run' : 'runs'}
          </span>
          {earlier.map((c) => {
            const r = runs.find((x) => x.msgId === c.msgId);
            return (
              <button
                key={c.msgId}
                type="button"
                className="rumi-stack-chip"
                onClick={() => {
                  setFront(c.msgId);
                  pickRun(session.id, c.msgId);
                }}
              >
                <span className="rumi-out-prompt is-in">In [{c.count ?? ' '}]</span>
                {r?.title ?? ''}
              </button>
            );
          })}
        </div>
      ) : null}
      <div className="rumi-stack-cards">
        {earlier.length > 1 ? <span className="rumi-stack-edge is-2" aria-hidden /> : null}
        {earlier.length > 0 ? <span className="rumi-stack-edge is-1" aria-hidden /> : null}
        {shown ? (
          <div
            key={shown.msgId}
            className={`rumi-stack-front is-${shown.status}`}
            data-testid="console-cell"
          >
            <div className="rumi-stack-front-head">
              <span className="rumi-out-prompt is-in">In [{shown.count ?? ' '}]</span>
              <span className="truncate">{run?.title ?? shown.code.split('\n')[0]}</span>
              <span className="rumi-stack-time">
                {run?.startedAt && run.endedAt
                  ? `${((run.endedAt - run.startedAt) / 1000).toFixed(2)} s`
                  : shown.status === 'running'
                    ? 'running'
                    : ''}
              </span>
              {front ? (
                <button
                  type="button"
                  className="rumi-moss-link"
                  onClick={() => {
                    setFront(null);
                    pickRun(session.id, null);
                  }}
                >
                  Newest
                </button>
              ) : null}
            </div>
            <div className="rumi-stack-out">
              {shown.outputs.length === 0 ? (
                <p className="rumi-moss-note">
                  {shown.status === 'running' ? (
                    <Wait activity="running">Running…</Wait>
                  ) : (
                    'No output.'
                  )}
                </p>
              ) : (
                shown.outputs.map((o, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: the outputs of a cell keep their order
                  <OutputView key={i} out={o} />
                ))
              )}
            </div>
          </div>
        ) : (
          <p className="rumi-moss-note">Run a cell: its card comes here.</p>
        )}
      </div>
      {input ? (
        <InputRequest session={session} prompt={input.prompt} password={input.password} />
      ) : (
        <ConsoleInput session={session} theme={theme} />
      )}
    </div>
  );
}

/** The console of a look: its log or its stack. */
export function ConsoleView({
  session,
  theme,
  view,
}: {
  session: Session;
  theme: string;
  view: 'log' | 'stack';
}) {
  const picked = useRiver((s) => s.picked[session.id] ?? null);
  // The places of the code of the repo in the streams and the tracebacks are crash links.
  return (
    <OutputRepo value={session.repoId}>
      {view === 'stack' ? (
        <RunStack session={session} theme={theme} />
      ) : (
        <ConsoleLog session={session} theme={theme} marked={picked} />
      )}
    </OutputRepo>
  );
}
