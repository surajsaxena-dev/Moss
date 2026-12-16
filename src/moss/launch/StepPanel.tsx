/**
 * The panel of one step, with three tabs:
 *
 * - Plan: what the step does, the exact command and where it runs, the facts
 *   with their sources, and why the step is there.
 * - Run: a bar for each part of the last run, and its output.
 * - Logs: the runs of the step before.
 *
 * A fact whose source is a file of the repo opens that file in the code view,
 * at its line.
 */
import { openUrl } from '@engine';
import { Fragment, useEffect, useRef, useState } from 'react';
import { Beam, Orb, useSlide } from '../../ui/fx/index.ts';
import { Glyph } from '../../ui/icons.tsx';
import type { Level } from './contract.ts';
import {
  placeOf,
  type RunRecord,
  resolvePath,
  type StepView,
  sourceParts,
  when,
  whereOf,
} from './model.ts';
import { secs } from './phases.ts';
import { cannotRun, type StepTab } from './runs.ts';
import { Scroll } from './Scroll.tsx';
import { stateWords } from './Thread.tsx';

const DOT: Record<Level, string> = { ok: 'ok', bad: 'bad', note: 'note', dim: 'dim' };

const TABS: ReadonlyArray<{ id: StepTab; name: string }> = [
  { id: 'plan', name: 'Plan' },
  { id: 'run', name: 'Run' },
  { id: 'logs', name: 'Logs' },
];

/** The seconds that pass while something runs: the page ticks once a second. */
export function useNow(active: boolean, every = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), every);
    return () => window.clearInterval(t);
  }, [active, every]);
  return now;
}

function Source({
  source,
  files,
  onOpen,
}: {
  source: string;
  files: readonly string[];
  onOpen: (path: string, line: number | null) => void;
}) {
  // Each part of a source that is a file of the repo is a link; the others (a command) are text.
  const parts = sourceParts(source).map((part) => {
    const place = placeOf(part);
    const found = place ? resolvePath(files, place.path) : null;
    return { part, place, found };
  });
  return (
    <span className="lp-fact-src">
      {parts.map((p, i) => (
        <Fragment key={p.part}>
          {i > 0 ? ', ' : null}
          {p.found && p.place ? (
            <button
              type="button"
              className="lp-link"
              title={`Open ${p.found}${p.place.line ? ` at line ${p.place.line}` : ''}`}
              onClick={() => onOpen(p.found as string, p.place?.line ?? null)}
              data-testid="launch-fact-open"
            >
              {p.part}
            </button>
          ) : (
            p.part
          )}
        </Fragment>
      ))}
    </span>
  );
}

function PlanTab({
  v,
  files,
  onOpen,
}: {
  v: StepView;
  files: readonly string[];
  onOpen: (path: string, line: number | null) => void;
}) {
  const s = v.step;
  return (
    <div className="lp-plan">
      <p className="lp-does" data-testid="launch-does">
        {s.does}
      </p>
      {s.command ? (
        <div className="lp-cmd">
          <span className="lp-cap">Runs</span>
          <code data-testid="launch-command">{s.command}</code>
          <span className="lp-cap">in {whereOf(s)}</span>
        </div>
      ) : null}
      <ul className="lp-facts" aria-label="Facts">
        {s.facts.map((f) => (
          <li key={`${f.text}:${f.source}`} className="lp-fact">
            <span className={`lp-fdot is-${DOT[f.level]}`} aria-hidden />
            <span className="lp-fact-text">{f.text}</span>
            {f.source ? <Source source={f.source} files={files} onOpen={onOpen} /> : null}
          </li>
        ))}
      </ul>
      <details className="lp-why">
        <summary>Why this step</summary>
        <p>{s.why}</p>
      </details>
    </div>
  );
}

/** The marks of a part: done, failed. */
const MARK = { ok: '✓', bad: '✕' } as const;

function RunTab({
  v,
  run,
  now,
  onOpenUrl,
}: {
  v: StepView;
  run: RunRecord | null;
  now: number;
  onOpenUrl: (port: number) => void;
}) {
  const pre = useRef<HTMLDivElement | null>(null);
  const live = run?.state === 'running';
  // The output follows the end while the step runs.
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll when the text grows
  useEffect(() => {
    const el = pre.current;
    if (el && live) el.scrollTop = el.scrollHeight;
  }, [run?.tail, live]);

  if (!run)
    return (
      <div className="lp-run">
        <p className="lp-empty">Not run yet.</p>
      </div>
    );
  const total = Math.max(1, run.ms ?? now - run.at, ...run.parts.map((p) => p.to));
  return (
    <div className="lp-run" data-testid="launch-run-tab" data-run-state={run.state}>
      <ul className="lp-bars" aria-label="Parts of the run">
        {run.parts.length > 0 ? (
          run.parts.map((p) => (
            <li key={`${p.name}:${p.from}`} className="lp-bar">
              <span className={`lp-bar-mark is-${p.ok ? 'ok' : 'bad'}`} aria-hidden>
                {p.ok ? MARK.ok : MARK.bad}
              </span>
              <span className="lp-bar-name" title={p.name}>
                {p.name}
              </span>
              <span className="lp-bar-track">
                <span
                  className={`lp-bar-fill is-${p.ok ? 'ok' : 'bad'}`}
                  style={{
                    left: `${(p.from / total) * 100}%`,
                    width: `${Math.max(1.5, ((p.to - p.from) / total) * 100)}%`,
                  }}
                />
              </span>
              <span className="lp-bar-secs">{secs(p.to - p.from)}</span>
            </li>
          ))
        ) : (
          <li className="lp-bar">
            <span className="lp-bar-mark is-run" aria-hidden>
              <Orb activity="running" size={20} />
            </span>
            <span className="lp-bar-name">{live ? 'Running' : v.step.name}</span>
            <span className="lp-bar-track">
              <span className="lp-bar-fill is-live" />
            </span>
            <span className="lp-bar-secs">{secs(now - run.at)}</span>
          </li>
        )}
      </ul>
      {run.ports.length > 0 ? (
        <div className="lp-up" data-testid="launch-up">
          <span className="lp-fdot is-ok" aria-hidden />
          <span>Running on localhost:{run.ports[0]}</span>
          <button
            type="button"
            className="lp-btn"
            onClick={() => onOpenUrl(run.ports[0] as number)}
          >
            Open in the browser
          </button>
        </div>
      ) : null}
      <Scroll
        innerRef={pre}
        className="lp-out"
        label={`Output of step ${v.n}`}
        data-testid="launch-output"
      >
        {run.tail || (live ? 'Waiting for the first line…' : 'The step printed nothing.')}
      </Scroll>
    </div>
  );
}

function LogsTab({ runs, now }: { runs: readonly RunRecord[]; now: number }) {
  const [open, setOpen] = useState<string | null>(null);
  if (runs.length === 0)
    return (
      <div className="lp-logs">
        <p className="lp-empty">No run yet. The runs of this step stay here.</p>
      </div>
    );
  return (
    <ul className="lp-logs" aria-label="Runs of this step" data-testid="launch-logs">
      {runs.map((r) => {
        const good = r.state === 'pass';
        const word =
          r.state === 'pass'
            ? 'Passed'
            : r.state === 'running'
              ? 'Running'
              : r.state === 'stopped'
                ? 'Stopped'
                : 'Failed';
        return (
          <li key={r.id} className="lp-log">
            <button
              type="button"
              className="lp-log-row"
              aria-expanded={open === r.id}
              onClick={() => setOpen(open === r.id ? null : r.id)}
              data-testid="launch-log-row"
            >
              <span className="lp-log-n">Run {r.n}</span>
              <span className="lp-log-when">{when(now, r.at)}</span>
              <span className={`lp-pill is-${good ? 'ok' : r.state === 'stopped' ? 'dim' : 'bad'}`}>
                {word}
              </span>
              <span className="lp-log-time">{r.ms === null ? '' : secs(r.ms)}</span>
            </button>
            {open === r.id ? (
              <Scroll className="lp-out lp-log-out" label={`Output of run ${r.n}`}>
                {r.exit !== null ? `Exit code ${r.exit}\n` : ''}
                {r.tail || 'No output was kept.'}
              </Scroll>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

export function StepPanel({
  v,
  tab,
  onTab,
  runs,
  files,
  now,
  seqBusy,
  onRun,
  onStop,
  onOpenFile,
  onOpenCloud,
  onWriteShip,
}: {
  v: StepView;
  tab: StepTab;
  onTab: (t: StepTab) => void;
  /** The runs of this step, the newest first. */
  runs: readonly RunRecord[];
  files: readonly string[];
  now: number;
  /** A launch run goes on for the repo. */
  seqBusy: boolean;
  onRun: () => void;
  onStop: () => void;
  onOpenFile: (path: string, line: number | null) => void;
  onOpenCloud: () => void;
  onWriteShip: () => void;
}) {
  const running = v.run?.state === 'running';
  // The pill of the tabs slides to the tab that you pick.
  const slide = useSlide<HTMLDivElement>({
    selector: '[aria-selected="true"]',
    fill: 'var(--tw-panel-2)',
  });
  const refusal = cannotRun(v.step);
  const cloudStep = v.step.id === 'run' || v.n === 5;
  const shipStep = v.step.id === 'ship' || v.n === 6;
  const onKey = (e: React.KeyboardEvent) => {
    const i = TABS.findIndex((t) => t.id === tab);
    const to =
      e.key === 'ArrowRight'
        ? TABS[(i + 1) % TABS.length]
        : e.key === 'ArrowLeft'
          ? TABS[(i + TABS.length - 1) % TABS.length]
          : null;
    if (!to) return;
    e.preventDefault();
    onTab(to.id);
    window.setTimeout(() => document.getElementById(`lp-tab-${to.id}`)?.focus(), 0);
  };
  return (
    <section
      className="lp-panel"
      aria-label={`Step ${v.n}, ${v.step.name}`}
      data-testid="launch-panel"
      data-step={v.n}
      data-state={v.state}
    >
      {/* The light rides the card while its step runs. */}
      <Beam active={running} hue="gusto" size="md" radius={14} inset={1} />
      <div className="lp-panel-head">
        <h2 className="lp-panel-title">
          {v.n} · {v.step.name}
          <span className={`lp-chip is-${v.state}`} data-testid="launch-panel-state">
            {stateWords(v.state)}
          </span>
        </h2>
        <div
          ref={slide.ref}
          {...slide.props}
          className="lp-tabs"
          role="tablist"
          aria-label="View"
          onKeyDown={onKey}
        >
          {slide.layer}
          {TABS.map((t) => (
            <button
              key={t.id}
              id={`lp-tab-${t.id}`}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              aria-controls="lp-tabpanel"
              tabIndex={tab === t.id ? 0 : -1}
              className={`lp-tab ${tab === t.id ? 'is-on' : ''}`}
              onClick={() => onTab(t.id)}
              data-testid={`launch-tab-${t.id}`}
            >
              {t.name}
            </button>
          ))}
        </div>
        {cloudStep ? (
          <button
            type="button"
            className="lp-btn"
            onClick={onOpenCloud}
            data-testid="launch-open-cloud"
          >
            <Glyph name="container" size={14} />
            Local cloud
          </button>
        ) : null}
        {shipStep ? (
          <button
            type="button"
            className="lp-btn"
            onClick={onWriteShip}
            data-testid="launch-write-ship"
          >
            <Glyph name="file" size={14} />
            Write a script for a real cloud
          </button>
        ) : null}
        {running ? (
          <button
            type="button"
            className="lp-btn is-ring"
            onClick={onStop}
            data-testid="launch-stop"
          >
            <Glyph name="stop" size={14} />
            Stop
          </button>
        ) : (
          <button
            type="button"
            className="lp-btn is-ring"
            disabled={refusal !== null || seqBusy}
            title={refusal ?? (seqBusy ? 'A run goes on.' : undefined)}
            onClick={onRun}
            data-testid="launch-run-step"
          >
            <Glyph name="play" size={14} />
            Run this step
          </button>
        )}
      </div>
      <div
        id="lp-tabpanel"
        role="tabpanel"
        aria-labelledby={`lp-tab-${tab}`}
        className="lp-panel-body"
      >
        {tab === 'plan' ? <PlanTab v={v} files={files} onOpen={onOpenFile} /> : null}
        {tab === 'run' ? (
          <RunTab
            v={v}
            run={v.run}
            now={now}
            onOpenUrl={(port) => openUrl(`http://localhost:${port}`)}
          />
        ) : null}
        {tab === 'logs' ? <LogsTab runs={runs} now={now} /> : null}
      </div>
    </section>
  );
}
