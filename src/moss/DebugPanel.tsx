/**
 * The panel view "Debug" (and the pane "Debug" of Atman):
 *
 * - The river of pauses: a calm line with one point for each pause of the
 *   run in front. A click on a point shows that pause again. Option-click
 *   on a second point shows the two pauses side by side, with each value
 *   that changed. An error or a deadlock has the error color.
 * - The output of the run, with links to the places in the code. While the
 *   program runs, a line sends text to its standard input.
 * - The notes of the watch: a blocked event loop, and threads that wait for
 *   each other (a deadlock).
 * - A run with a profile shows its output, or its flame view.
 *
 * The newest point flows in once. Nothing moves in a loop.
 */

import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { reducedMotion } from '../motion/spring.ts';
import { Orb } from '../ui/fx/index.ts';
import { Glyph } from '../ui/icons.tsx';
import { toast } from '../ui/toast.ts';
import { CrashText } from './CrashText.tsx';
import {
  baseName,
  changedValues,
  comparePauses,
  type Deadlock,
  type DebugInfo,
  deadlockText,
  echoInput,
  findDeadlocks,
  isProblem,
  keyedBy,
  msText,
  type PageFrame,
  type PauseRecord,
  pauseLabel,
  pauseName,
  placeText,
  runName,
  type Stall,
  sendInput,
  showPause,
  stateWords,
  useDebug,
  useDebugUi,
} from './debug.ts';
import { showDebugSide } from './debugkeys.ts';
import { openFile } from './docs.ts';
import { FlamePanel } from './Flame.tsx';
import { ideDef } from './ides.ts';
import { useCode } from './store.ts';

const NO_PAUSES: PauseRecord[] = [];
const NO_STALLS: Stall[] = [];
const NO_DEADLOCKS: Deadlock[] = [];
/** The part of the output that the panel shows (the store keeps more). */
const SHOWN_OUTPUT = 120_000;

/** The space between two points of the river, and the place of the first one. */
const STEP = 86;
const FIRST = 52;
const RIVER_H = 76;
const BASE_Y = 25;

/** The height of the line at a place: a calm wave, so the river does not look like a ruler. */
const waveY = (x: number) => BASE_Y + 3.2 * Math.sin(x / 64);

/** The x of each point of a river of `n` pauses, and the x of its live end. */
export function riverXs(n: number): { xs: number[]; end: number } {
  const xs = Array.from({ length: n }, (_, i) => FIRST + i * STEP);
  return { xs, end: (xs.at(-1) ?? FIRST - STEP) + STEP };
}

export function DebugPanel({ repoId }: { repoId: string }) {
  const id = useDebug((s) => s.front[repoId] ?? null);
  const run = useDebug((s) => (id ? s.runs[id] : undefined));
  const view = useDebugUi((s) => s.panelView);
  const ide = useCode((s) => s.ide);

  if (!run) {
    return (
      <div className="rumi-debug-panel is-empty" data-testid="debug-panel">
        <div className="rumi-debug-empty">
          <Glyph name="bug" size={22} />
          <p>No run yet. Start one in Run and Debug: each pause of the run shows here.</p>
          <button
            type="button"
            className="rumi-moss-button"
            onClick={() => showDebugSide(ideDef(ide))}
          >
            Show Run and Debug
          </button>
        </div>
      </div>
    );
  }

  const profile = run.mode === 'profile';
  return (
    <div className="rumi-debug-panel" data-testid="debug-panel">
      {profile ? (
        <div className="rumi-debug-panel-head">
          <Glyph name="flame" size={14} />
          <b className="truncate">{runName(run)}</b>
          <span className="rumi-debug-quiet-inline truncate">{stateWords(run, null)}</span>
          <span className="flex-1" />
          <div className="rumi-seg" role="tablist" aria-label="What the panel shows">
            <button
              type="button"
              role="tab"
              aria-selected={view === 'output'}
              onClick={() => useDebugUi.setState({ panelView: 'output' })}
              data-testid="debug-view-output"
            >
              Output
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === 'flame'}
              onClick={() => useDebugUi.setState({ panelView: 'flame' })}
              data-testid="debug-view-flame"
            >
              Flame
            </button>
          </div>
        </div>
      ) : null}
      {profile && view === 'flame' ? (
        <FlamePanel repoId={repoId} />
      ) : (
        <PanelBody run={run} repoId={repoId} profile={profile} />
      )}
    </div>
  );
}

function PanelBody({ run, repoId, profile }: { run: DebugInfo; repoId: string; profile: boolean }) {
  const pair = useDebug((s) => s.compare[run.id] ?? null);
  const stalls = useDebug((s) => s.stalls[run.id]) ?? NO_STALLS;
  const deadlocks = useDebug((s) => s.deadlocks[run.id]) ?? NO_DEADLOCKS;
  const pauses = useDebug((s) => s.pauses[run.id]) ?? NO_PAUSES;
  const watched = run.mode === 'watch' || stalls.length > 0 || deadlocks.length > 0;
  const side = pair ? 'compare' : watched && !profile ? 'notes' : null;
  return (
    <div className={`rumi-debug-panel-grid ${side ? 'has-side' : ''}`}>
      <div className="rumi-debug-panel-left">
        {profile ? null : <PauseRiver run={run} repoId={repoId} pauses={pauses} />}
        <RunOutput run={run} repoId={repoId} />
      </div>
      {side === 'compare' && pair ? <Compare run={run} pair={pair} pauses={pauses} /> : null}
      {side === 'notes' ? (
        <Notes run={run} repoId={repoId} stalls={stalls} deadlocks={deadlocks} pauses={pauses} />
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// The river of pauses

function PauseRiver({
  run,
  repoId,
  pauses,
}: {
  run: DebugInfo;
  repoId: string;
  pauses: PauseRecord[];
}) {
  const shown = useDebug((s) => s.shown[run.id] ?? null);
  const pair = useDebug((s) => s.compare[run.id] ?? null);
  const box = useRef<HTMLDivElement | null>(null);
  const count = useRef(pauses.length);
  const [fresh, setFresh] = useState<number | null>(null);
  const [width, setWidth] = useState(600);
  const { xs, end } = riverXs(pauses.length);
  const last = pauses.at(-1) ?? null;
  const live = run.state !== 'ended';
  const total = Math.max(width, end + 96);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    setWidth(el.clientWidth);
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // A new pause flows in once, and the river follows it when you are at its end.
  useEffect(() => {
    const n = pauses.length;
    const before = count.current;
    count.current = n;
    if (n <= before) return;
    const el = box.current;
    if (el && el.scrollWidth - el.scrollLeft - el.clientWidth < 200)
      el.scrollTo({ left: el.scrollWidth, behavior: reducedMotion() ? 'auto' : 'smooth' });
    if (reducedMotion()) return;
    const seq = pauses.at(-1)?.seq ?? null;
    setFresh(seq);
    const t = window.setTimeout(() => setFresh(null), 700);
    return () => window.clearTimeout(t);
  }, [pauses]);

  const lastX = xs.at(-1) ?? FIRST;
  /** The line through the points, and its tail from the last point to the end. */
  const [path, tail] = useMemo(() => {
    const line = (from: number, to: number) => {
      let d = '';
      for (let x = from; x < to; x += 8) d += `${d ? 'L' : 'M'}${x} ${waveY(x).toFixed(1)} `;
      return `${d}${d ? 'L' : 'M'}${to} ${waveY(to).toFixed(1)}`;
    };
    return [line(12, lastX), line(lastX, end)];
  }, [lastX, end]);

  const shownSeq = shown ?? (run.state === 'paused' ? (last?.seq ?? null) : null);

  const pick = (p: PauseRecord, alt: boolean) => {
    if (alt) {
      const base = shownSeq ?? last?.seq ?? null;
      if (base === null || base === p.seq) return;
      const pairNow: [number, number] = base < p.seq ? [base, p.seq] : [p.seq, base];
      comparePauses(run.id, pairNow);
      return;
    }
    comparePauses(run.id, null);
    const isLive = p.seq === last?.seq && run.state === 'paused';
    showPause(run.id, isLive ? null : p.seq);
    if (p.file) void openFile(repoId, p.file, p.line);
  };

  const move = (step: number) => {
    if (pauses.length === 0) return;
    const i = shownSeq === null ? pauses.length : pauses.findIndex((p) => p.seq === shownSeq);
    const next = pauses[Math.min(pauses.length - 1, Math.max(0, i + step))];
    if (next) pick(next, false);
  };

  const a = pair ? xs[pauses.findIndex((p) => p.seq === pair[0])] : undefined;
  const b = pair ? xs[pauses.findIndex((p) => p.seq === pair[1])] : undefined;

  return (
    <section
      className="rumi-debug-river"
      aria-label="The pauses of the run"
      data-testid="debug-river"
    >
      <div className="rumi-debug-river-head">
        <Glyph name="river" size={14} />
        <b>Pauses</b>
        <span className="rumi-debug-river-hint truncate">
          each pause keeps its stack and its values · click one to see it again ·{' '}
          <kbd className="rumi-moss-kbd">⌥</kbd> click a second one to compare
        </span>
        <span className="flex-1" />
        {shown !== null || pair ? (
          <button
            type="button"
            className="rumi-moss-link"
            onClick={() => {
              comparePauses(run.id, null);
              showPause(run.id, null);
            }}
            data-testid="debug-river-now"
          >
            Back to now
          </button>
        ) : null}
      </div>
      {pauses.length === 0 ? (
        <p className="rumi-debug-quiet is-river">
          {run.mode === 'debug'
            ? 'No pause yet. Each pause at a breakpoint, a step or an error shows here.'
            : 'This run has no breakpoints. A pause for a deadlock shows here.'}
        </p>
      ) : (
        <div
          ref={box}
          className="rumi-debug-river-body"
          role="listbox"
          aria-label="Pauses, the oldest first"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
              e.preventDefault();
              move(e.key === 'ArrowLeft' ? -1 : 1);
            } else if (e.key === 'Escape' && (shown !== null || pair)) {
              e.preventDefault();
              comparePauses(run.id, null);
              showPause(run.id, null);
            }
          }}
        >
          <svg width={total} height={RIVER_H} viewBox={`0 0 ${total} ${RIVER_H}`} aria-hidden>
            <path d={path} className="rumi-debug-river-line" />
            {run.state === 'paused' ? null : (
              <path d={tail} className={`rumi-debug-river-tail ${live ? 'is-live' : ''}`} />
            )}
            {a !== undefined && b !== undefined ? (
              <path
                d={`M${a} ${BASE_Y - 13} L${a} ${BASE_Y - 19} L${b} ${BASE_Y - 19} L${b} ${BASE_Y - 13}`}
                className="rumi-debug-river-bracket"
              />
            ) : null}
          </svg>
          {pauses.map((p, i) => {
            const x = xs[i] as number;
            const on = p.seq === shownSeq;
            const cmp = pair ? pair.includes(p.seq) : false;
            const name = pauseName(run.id, p.seq);
            const label = pauseLabel(p);
            return (
              <button
                key={p.seq}
                type="button"
                role="option"
                aria-selected={on}
                className={`rumi-debug-point ${isProblem(p) ? 'is-err' : `is-${p.reason}`} ${on ? 'is-on' : ''} ${cmp ? 'is-cmp' : ''} ${fresh === p.seq ? 'is-fresh' : ''}`}
                style={{ transform: `translate(${x}px, ${waveY(x)}px)` }}
                onClick={(e) => pick(p, e.altKey)}
                title={`${name} · ${label}${p.file ? ` · ${placeText(p.file, p.line)}` : ''}${p.text ? ` · ${p.text}` : ''}`}
                aria-label={`Pause ${name}: ${label}${p.file ? ` in ${baseName(p.file)}` : ''}`}
                data-testid={`debug-pause-${i + 1}`}
              >
                <i className="rumi-debug-point-mark" />
                <span className="rumi-debug-point-label">
                  <b className="rumi-debug-point-line">{label}</b>
                  <small className="rumi-debug-point-name">{name}</small>
                </span>
              </button>
            );
          })}
          {run.state === 'paused' ? null : (
            <span
              className={`rumi-debug-river-now ${live ? 'is-live' : ''}`}
              style={{ transform: `translate(${end}px, ${waveY(end)}px)` }}
              aria-hidden
            >
              <i className="rumi-debug-end-mark" />
              <span className="rumi-debug-point-label">
                <b className="rumi-debug-end-line">{live ? 'now' : 'end'}</b>
                <small className="rumi-debug-point-name">
                  {live ? run.state : run.exitCode === null ? 'stopped' : `exit ${run.exitCode}`}
                </small>
              </span>
            </span>
          )}
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Two pauses side by side

/** Where a pause is: "demo.js:29", with "error" or "deadlock" first for a problem. */
function placeOfPause(p: PauseRecord): string {
  const place = p.file ? placeText(p.file, p.line) : pauseLabel(p);
  return isProblem(p) ? `${pauseLabel(p)} · ${place}` : place;
}

function Compare({
  run,
  pair,
  pauses,
}: {
  run: DebugInfo;
  pair: [number, number];
  pauses: PauseRecord[];
}) {
  const a = pauses.find((p) => p.seq === pair[0]);
  const b = pauses.find((p) => p.seq === pair[1]);
  const rows = useMemo(() => (a && b ? changedValues(a, b) : []), [a, b]);
  if (!a || !b) return null;
  return (
    <section
      className="rumi-debug-compare"
      aria-label="Two pauses side by side"
      data-testid="debug-compare"
    >
      <header className="rumi-debug-compare-head">
        <b>{pauseName(run.id, a.seq)}</b>
        <Glyph name="chevron-right" size={11} />
        <b>{pauseName(run.id, b.seq)}</b>
        <span className="rumi-debug-quiet-inline truncate">two pauses side by side</span>
        <span className="flex-1" />
        <button
          type="button"
          className="rumi-moss-icon"
          aria-label="Close the comparison"
          onClick={() => comparePauses(run.id, null)}
        >
          <Glyph name="close" size={11} />
        </button>
      </header>
      <p className="rumi-debug-compare-places">
        {placeOfPause(a)} › {placeOfPause(b)}
      </p>
      {rows.length === 0 ? (
        <p className="rumi-debug-quiet">No value changed between these pauses.</p>
      ) : (
        <table className="rumi-debug-compare-table">
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Before</th>
              <th scope="col">After</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([name, before, after]) => (
              <tr key={name}>
                <td className="rumi-debug-var-name">{name}</td>
                <td>
                  {before === null ? (
                    <span className="rumi-debug-quiet-inline">not set</span>
                  ) : (
                    <s className="rumi-debug-before" title={before}>
                      {before}
                    </s>
                  )}
                </td>
                <td>
                  {after === null ? (
                    <span className="rumi-debug-quiet-inline">not set</span>
                  ) : (
                    <mark className="rumi-debug-after" title={after}>
                      {after}
                    </mark>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// The output and the input

/** The output of a run, with links to the places in the code, and a line for its standard input. */
export function RunOutput({ run, repoId }: { run: DebugInfo; repoId: string }) {
  const text = useDebug((s) => s.output[run.id] ?? '');
  const deferred = useDeferredValue(text);
  const box = useRef<HTMLDivElement | null>(null);
  const stick = useRef(true);
  const [line, setLine] = useState('');
  const canInput = run.state !== 'ended' && run.state !== 'building' && run.mode !== 'profile';

  // Only the last part shows; it starts at the start of a line.
  const shown = useMemo(() => {
    if (deferred.length <= SHOWN_OUTPUT) return deferred;
    const cut = deferred.slice(-SHOWN_OUTPUT);
    const nl = cut.indexOf('\n');
    return nl >= 0 ? cut.slice(nl + 1) : cut;
  }, [deferred]);

  // The output follows its end, unless you scrolled up to read.
  // biome-ignore lint/correctness/useExhaustiveDependencies: each new text scrolls to the end
  useLayoutEffect(() => {
    const el = box.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [shown]);

  const send = () => {
    if (!canInput) return;
    echoInput(run.id, line);
    void sendInput(run.id, line);
    setLine('');
  };

  return (
    <div className="rumi-debug-out">
      <div
        ref={box}
        className="rumi-debug-output"
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
        role="log"
        aria-label="The output of the run"
        data-testid="debug-output"
      >
        {shown ? (
          <pre>
            <CrashText repoId={repoId} text={shown} />
          </pre>
        ) : (
          <p className="rumi-debug-quiet">
            {run.state === 'ended'
              ? 'The run wrote no output.'
              : 'The output of the program shows here.'}
          </p>
        )}
      </div>
      {/* The debugger of an extension has no way for it: such a program asks in a terminal. */}
      <form
        hidden={run.language === 'extension'}
        className={`rumi-debug-inputline ${canInput ? '' : 'is-off'}`}
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <span aria-hidden>›</span>
        <input
          className="rumi-debug-input"
          value={line}
          onChange={(e) => setLine(e.target.value)}
          placeholder={
            canInput
              ? 'A line for the standard input of the program, then Return'
              : 'The program does not run now'
          }
          aria-label="A line for the standard input of the program"
          disabled={!canInput}
          spellCheck={false}
          data-testid="debug-input"
        />
      </form>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The notes of the watch

function FrameLinks({
  repoId,
  frames,
  language,
}: {
  repoId: string;
  frames: PageFrame[];
  language: DebugInfo['language'];
}) {
  const list = frames.filter((f) => !f.internal).slice(0, 4);
  const shown = list.length > 0 ? list : frames.slice(0, 2);
  const keyed = keyedBy(shown, (f) => `${f.name}@${f.file ?? ''}:${f.line}`);
  return (
    <span className="rumi-debug-note-frames">
      {keyed.map(({ item: f, key }, i) => (
        <span key={key}>
          {i > 0 ? <span aria-hidden> › </span> : null}
          {f.file ? (
            <button
              type="button"
              className="rumi-debug-link"
              onClick={() => void openFile(repoId, f.file as string, f.line)}
              title={`${f.file}:${f.line}`}
            >
              {f.name} ({placeText(f.file, f.line, language)})
            </button>
          ) : (
            <span className="rumi-debug-quiet-inline">
              {f.name} ({placeText(null, 0, language)})
            </span>
          )}
        </span>
      ))}
    </span>
  );
}

function DeadlockCard({ repoId, d }: { repoId: string; d: Deadlock }) {
  const names = new Map(d.cycle.map((l) => [l.threadId, l.thread]));
  return (
    <li className="rumi-debug-note-card is-err" data-testid="debug-deadlock">
      <p className="rumi-debug-note-title">
        <Glyph name="problems" size={13} /> Threads wait for each other (a deadlock)
      </p>
      <ol className="rumi-debug-cycle" aria-label={deadlockText(d)}>
        {d.cycle.map((l) => (
          <li key={`${l.threadId}:${l.waitsFor}`}>
            <b>{l.thread}</b> waits for <code>{l.waitsFor}</code>
            {l.file ? (
              <>
                {' '}
                <button
                  type="button"
                  className="rumi-debug-link"
                  onClick={() => void openFile(repoId, l.file as string, l.line)}
                  title={`${l.file}:${l.line}`}
                >
                  {placeText(l.file, l.line)}
                </button>
              </>
            ) : null}
            <span className="rumi-debug-cycle-held">
              {' '}
              → held by <b>{names.get(l.heldBy) ?? `thread ${l.heldBy}`}</b>
            </span>
          </li>
        ))}
      </ol>
    </li>
  );
}

function Notes({
  run,
  repoId,
  stalls,
  deadlocks,
  pauses,
}: {
  run: DebugInfo;
  repoId: string;
  stalls: Stall[];
  deadlocks: Deadlock[];
  pauses: PauseRecord[];
}) {
  const [looking, setLooking] = useState(false);
  const live = run.state !== 'ended' && run.state !== 'building' && run.mode !== 'profile';
  const all = useMemo(() => {
    const seen = new Set<string>();
    const out: Deadlock[] = [];
    for (const d of [...deadlocks, ...pauses.flatMap((p) => (p.deadlock ? [p.deadlock] : []))]) {
      const key = deadlockText(d);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(d);
    }
    return out.reverse();
  }, [deadlocks, pauses]);
  const loop = run.language === 'node' ? 'The event loop' : 'The main thread';
  return (
    <section
      className="rumi-debug-notes"
      aria-label="The notes of the watch"
      data-testid="debug-notes"
    >
      <header className="rumi-debug-compare-head">
        <Glyph name="pulse" size={13} />
        <b>Watch</b>
        <span className="flex-1" />
        {live ? (
          <button
            type="button"
            className="rumi-moss-button rumi-debug-small-button"
            disabled={looking}
            onClick={async () => {
              setLooking(true);
              try {
                const found = await findDeadlocks(run.id);
                if (found.length === 0)
                  toast('Moss found no threads that wait for each other now.');
              } finally {
                setLooking(false);
              }
            }}
            data-testid="debug-find-deadlocks"
          >
            {looking ? <Orb activity="reading" size={20} /> : null}
            {looking ? 'Looking…' : 'Look for deadlocks now'}
          </button>
        ) : null}
      </header>
      {all.length === 0 && stalls.length === 0 ? (
        <p className="rumi-debug-quiet">
          No problem so far. A blocked event loop or main thread, and threads that wait for each
          other, show here.
        </p>
      ) : (
        <ul className="rumi-debug-note-list">
          {all.map((d) => (
            <DeadlockCard key={deadlockText(d)} repoId={repoId} d={d} />
          ))}
          {[...stalls].reverse().map((st) => (
            <li
              key={`${st.at}:${st.threadId}`}
              className="rumi-debug-note-card is-warn"
              data-testid="debug-stall"
            >
              <p className="rumi-debug-note-title">
                <Glyph name="clock" size={13} /> {loop} did not answer for {msText(st.ms)}
              </p>
              {st.frames.length > 0 ? (
                <p className="rumi-debug-note-at">
                  at <FrameLinks repoId={repoId} frames={st.frames} language={run.language} />
                </p>
              ) : null}
              <p className="rumi-debug-note-time">
                {new Date(st.at).toLocaleTimeString([], {
                  hour: '2-digit',
                  minute: '2-digit',
                  second: '2-digit',
                })}
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
