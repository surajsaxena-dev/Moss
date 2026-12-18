/**
 * The console under the steps of the launch path, with five tabs:
 *
 * - Plan: what the step in front does, the exact command and where it runs, the facts with their
 *   sources, why the step is there, and the assistant's actions for it.
 * - Output: a bar for each part of the last run of the step, and its output.
 * - Logs: the runs of the step before.
 * - Docker: what the local cloud runs, and what Docker said last.
 * - Preview: the app that Run locally started, in a sandboxed frame, at the port it reported.
 *
 * A fact whose source is a file of the repo opens that file in the code view, at its line. The
 * console grows from its top edge (drag it, or the arrow keys) and folds to its tabs.
 */
import { openUrl } from '@engine';
import { Fragment, useEffect, useRef, useState } from 'react';
import { Beam, Orb, useSlide } from '../../ui/fx/index.ts';
import { Glyph } from '../../ui/icons.tsx';
import { actOnStep, askAboutStep, type StepAsk } from './actions.ts';
import { type ActId, actsFor } from './acts.ts';
import {
  cardState,
  DEPLOY_STEPS,
  frontOf,
  hasComposeFile,
  providerDef,
  statusOf,
  useCloud,
} from './cloud.ts';
import type { Level } from './contract.ts';
import {
  placeOf,
  type RunRecord,
  resolvePath,
  type StepView,
  sourceParts,
  stateWords,
  when,
  whereOf,
} from './model.ts';
import { secs } from './phases.ts';
import { cannotRun, type StepTab } from './runs.ts';
import { Scroll } from './Scroll.tsx';

const DOT: Record<Level, string> = { ok: 'ok', bad: 'bad', note: 'note', dim: 'dim' };

const TABS: ReadonlyArray<{ id: StepTab; name: string }> = [
  { id: 'plan', name: 'Plan' },
  { id: 'run', name: 'Output' },
  { id: 'logs', name: 'Logs' },
  { id: 'docker', name: 'Docker' },
  { id: 'preview', name: 'Preview' },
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

/** The assistant's actions for the step in front: each one opens the pane with the step attached. */
function AssistRow({ v, ask }: { v: StepView; ask: StepAsk }) {
  const [busy, setBusy] = useState<ActId | null>(null);
  const acts = actsFor(v).filter((a) => a.id !== 'cloud');
  const act = (id: ActId, from: Element) => {
    setBusy(id);
    void actOnStep(ask, id, from).finally(() => setBusy(null));
  };
  return (
    // biome-ignore lint/a11y/useSemanticElements: a row of buttons, not a set of form fields
    <div className="lp-assist" role="group" aria-label={`The assistant for step ${v.n}`}>
      <span className="lp-assist-mark" aria-hidden>
        <Glyph name="sparkle" size={13} />
      </span>
      <span className="lp-assist-label">Assistant</span>
      {acts.map((a) => (
        <button
          key={a.id}
          type="button"
          className={`lp-btn${a.primary ? ' is-soft' : ''}`}
          disabled={busy !== null}
          onClick={(e) => act(a.id, e.currentTarget)}
          data-testid={`launch-act-${a.id}`}
        >
          {busy === a.id ? <Orb activity="thinking" size={20} /> : null}
          {a.name}
        </button>
      ))}
      <button
        type="button"
        className="lp-btn"
        onClick={(e) => askAboutStep(ask, e.currentTarget)}
        data-testid="launch-ask"
      >
        Ask about this step
      </button>
    </div>
  );
}

const MARK_WORDS = { todo: 'to do', doing: 'now', done: 'done', wait: 'waits', fail: 'failed' };

/** What the local cloud runs in Docker, and what Docker said last. */
function DockerTab({ repoId, onOpenCloud }: { repoId: string; onOpenCloud: () => void }) {
  const entry = useCloud((s) => s.byRepo[repoId]);
  const run = useCloud((s) => s.deploy[repoId] ?? null);
  const front = useCloud((s) => s.front[repoId]) ?? frontOf(repoId);
  const def = providerDef(front);
  const state = cardState(statusOf(entry, front), entry?.busy[front]);
  const ps = entry?.ps ?? [];
  const compose = hasComposeFile(repoId);
  return (
    <div className="lp-docker" data-testid="launch-docker">
      <div className="lp-docker-head">
        <span className={`lp-fdot is-${state === 'Running' ? 'ok' : 'dim'}`} aria-hidden />
        <span>
          {def.emulator} on port {def.port}: <b>{state.toLowerCase()}</b>
        </span>
        <button type="button" className="lp-btn" onClick={onOpenCloud}>
          <Glyph name="container" size={14} />
          Open the local cloud
        </button>
      </div>
      {run ? (
        <ol className="lp-docker-steps" aria-label="The last deploy">
          {DEPLOY_STEPS.map((d) => (
            <li key={d.id} className={`is-${run.marks[d.id]}`}>
              <b>{d.name}</b>
              <span>{MARK_WORDS[run.marks[d.id]]}</span>
            </li>
          ))}
        </ol>
      ) : null}
      {ps.length > 0 ? (
        <ul className="lp-docker-ps" aria-label="Containers">
          {ps.map((c) => (
            <li key={c.name}>
              <span className={`lp-fdot is-${c.state === 'running' ? 'ok' : 'dim'}`} aria-hidden />
              <code>{c.name}</code>
              <span>{c.state}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="lp-empty">
          {compose
            ? 'Docker runs nothing for compose.local.yml now.'
            : 'No local cloud yet. Deploy it from the local cloud under Run locally.'}
        </p>
      )}
      {run?.note ? <p className="lp-ai-note">{run.note}</p> : null}
      {entry?.log ? (
        <Scroll className="lp-out" label="What Docker said">
          {entry.log}
        </Scroll>
      ) : null}
    </div>
  );
}

/** True when a port of this computer is the page of Moss itself, which a frame must never load. */
function isMossItself(port: number): boolean {
  const here = globalThis.location;
  if (!here) return false;
  const local = here.hostname === 'localhost' || here.hostname === '127.0.0.1';
  return local && Number(here.port) === port;
}

/**
 * The app that Run locally started, at the port it reported, in a sandboxed frame: it runs its
 * scripts but cannot move Moss to another page or open windows. Moss loads no other address.
 */
function PreviewTab({
  port,
  onOpenUrl,
}: {
  port: number | null;
  onOpenUrl: (port: number) => void;
}) {
  const [key, setKey] = useState(0);
  if (port === null || isMossItself(port))
    return (
      <div className="lp-preview is-empty" data-testid="launch-preview">
        <Glyph name="look" size={20} />
        <p className="lp-empty">
          Run locally starts the app. When it listens on a port, its page shows here.
        </p>
      </div>
    );
  const url = `http://localhost:${port}`;
  return (
    <div className="lp-preview" data-testid="launch-preview">
      <div className="lp-preview-bar">
        <span className="lp-fdot is-ok" aria-hidden />
        <code className="lp-preview-url">localhost:{port}</code>
        <button
          type="button"
          className="lp-btn"
          onClick={() => setKey((k) => k + 1)}
          aria-label="Reload the preview"
          title="Reload"
        >
          <Glyph name="refresh" size={14} />
        </button>
        <button type="button" className="lp-btn" onClick={() => onOpenUrl(port)}>
          Open in the browser
        </button>
      </div>
      <iframe
        key={key}
        className="lp-preview-frame"
        title={`The app on localhost:${port}`}
        src={url}
        sandbox="allow-scripts allow-forms allow-same-origin"
        referrerPolicy="no-referrer"
        data-testid="launch-preview-frame"
      />
    </div>
  );
}

// ---- the height of the console ------------------------------------------------------------------------

const SIZE_KEY = 'moss.launch.console.v1';
const MIN_H = 150;
/** The steps keep at least this much of the stage. */
const KEEP_STEPS = 200;

/** The height you gave the console (null: Moss sizes it to the window), and whether it is folded. */
interface Size {
  h: number | null;
  folded: boolean;
}

function readSize(): Size {
  try {
    const raw = globalThis.localStorage?.getItem(SIZE_KEY);
    const v = raw ? (JSON.parse(raw) as { h?: unknown; folded?: unknown }) : {};
    return {
      h: typeof v.h === 'number' && v.h >= MIN_H ? v.h : null,
      folded: v.folded === true,
    };
  } catch {
    return { h: null, folded: false };
  }
}

function writeSize(v: Size): void {
  try {
    globalThis.localStorage?.setItem(SIZE_KEY, JSON.stringify(v));
  } catch {
    // The size only resets at the next start.
  }
}

/** The height of the stage that holds the steps and the console, live. */
function useStageHeight(box: React.RefObject<HTMLElement | null>): number {
  const [h, setH] = useState(0);
  useEffect(() => {
    const stage = box.current?.parentElement;
    if (!stage) return;
    setH(stage.clientHeight);
    const ro = new ResizeObserver(() => setH(stage.clientHeight));
    ro.observe(stage);
    return () => ro.disconnect();
  }, [box]);
  return h;
}

export function StepConsole({
  v,
  tab,
  onTab,
  runs,
  files,
  now,
  seqBusy,
  ask,
  previewPort,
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
  ask: StepAsk;
  /** The port that Run locally reported while the app runs. */
  previewPort: number | null;
  onRun: () => void;
  onStop: () => void;
  onOpenFile: (path: string, line: number | null) => void;
  onOpenCloud: () => void;
  onWriteShip: () => void;
}) {
  const box = useRef<HTMLElement | null>(null);
  const [size, setSize] = useState(readSize);
  useEffect(() => writeSize(size), [size]);
  const stageH = useStageHeight(box);
  // A third of the stage until you size it yourself; never so tall that the steps go.
  const maxH = Math.max(MIN_H, (stageH || 800) - KEEP_STEPS);
  const auto = Math.round(Math.min(280, Math.max(MIN_H, (stageH || 760) * 0.34)));
  const height = Math.min(size.h ?? auto, maxH);
  const running = v.run?.state === 'running';
  // The pill of the tabs slides to the tab that you pick.
  const slide = useSlide<HTMLDivElement>({
    selector: '[aria-selected="true"]',
    fill: 'var(--tw-panel-2)',
  });
  const refusal = cannotRun(v.step);
  const cloudStep = v.step.id === 'run' || v.n === 5;
  const shipStep = v.step.id === 'ship' || v.n === 6;
  const stepTab = tab === 'plan' || tab === 'run' || tab === 'logs';

  const setH = (h: number) =>
    setSize({ h: Math.round(Math.min(maxH, Math.max(MIN_H, h))), folded: false });
  const pick = (t: StepTab) => {
    onTab(t);
    if (size.folded) setSize((s) => ({ ...s, folded: false }));
  };

  const drag = useRef<{ id: number; y: number; h: number } | null>(null);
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
    pick(to.id);
    window.setTimeout(() => document.getElementById(`lp-tab-${to.id}`)?.focus(), 0);
  };
  return (
    <section
      ref={box}
      className={`lp-console${size.folded ? ' is-folded' : ''}`}
      style={size.folded ? undefined : { height }}
      aria-label={`Console: step ${v.n}, ${v.step.name}`}
      data-testid="launch-panel"
      data-step={v.n}
      data-state={v.state}
    >
      {size.folded ? null : (
        // biome-ignore lint/a11y/useSemanticElements: a splitter that moves with the pointer and the keys; <hr> takes neither
        <div
          className="lp-console-grip"
          role="separator"
          aria-orientation="horizontal"
          aria-label="Height of the console"
          aria-valuenow={height}
          aria-valuemin={MIN_H}
          aria-valuemax={maxH}
          tabIndex={0}
          onPointerDown={(e) => {
            drag.current = { id: e.pointerId, y: e.clientY, h: height };
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerMove={(e) => {
            const d = drag.current;
            if (d && d.id === e.pointerId) setH(d.h + d.y - e.clientY);
          }}
          onPointerUp={() => {
            drag.current = null;
          }}
          onKeyDown={(e) => {
            const step = e.shiftKey ? 80 : 24;
            if (e.key === 'ArrowUp') setH(height + step);
            else if (e.key === 'ArrowDown') setH(height - step);
            else return;
            e.preventDefault();
          }}
        />
      )}
      {/* The light rides the console while its step runs. */}
      <Beam active={running && stepTab} hue="gusto" size="md" radius={14} inset={1} />
      <div className="lp-console-head">
        <div
          ref={slide.ref}
          {...slide.props}
          className="lp-tabs"
          role="tablist"
          aria-label="Console"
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
              onClick={() => pick(t.id)}
              data-testid={`launch-tab-${t.id}`}
            >
              {t.name}
              {t.id === 'preview' && previewPort !== null ? (
                <>
                  <i className="lp-tab-live" aria-hidden />
                  <span className="lp-sr">, the app runs</span>
                </>
              ) : null}
            </button>
          ))}
        </div>
        <h2 className="lp-panel-title">
          <span className="lp-panel-n">{v.n}</span>
          <span className="lp-panel-name">{v.step.name}</span>
          <span className={`lp-chip is-${v.state}`} data-testid="launch-panel-state">
            {stateWords(v.state)}
          </span>
        </h2>
        <div className="lp-console-acts">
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
          <button
            type="button"
            className="lp-btn is-icon"
            aria-label={size.folded ? 'Open the console' : 'Fold the console'}
            aria-expanded={!size.folded}
            title={size.folded ? 'Open the console' : 'Fold the console'}
            onClick={() => setSize((s) => ({ ...s, folded: !s.folded }))}
            data-testid="launch-console-fold"
          >
            <Glyph name={size.folded ? 'chevron-up' : 'chevron-down'} size={14} />
          </button>
        </div>
      </div>
      {size.folded ? null : (
        <div
          id="lp-tabpanel"
          role="tabpanel"
          aria-labelledby={`lp-tab-${tab}`}
          className="lp-panel-body"
        >
          {tab === 'plan' ? (
            <>
              <AssistRow v={v} ask={ask} />
              <PlanTab v={v} files={files} onOpen={onOpenFile} />
            </>
          ) : null}
          {tab === 'run' ? (
            <RunTab
              v={v}
              run={v.run}
              now={now}
              onOpenUrl={(port) => openUrl(`http://localhost:${port}`)}
            />
          ) : null}
          {tab === 'logs' ? <LogsTab runs={runs} now={now} /> : null}
          {tab === 'docker' ? <DockerTab repoId={ask.repoId} onOpenCloud={onOpenCloud} /> : null}
          {tab === 'preview' ? (
            <PreviewTab
              port={previewPort}
              onOpenUrl={(port) => openUrl(`http://localhost:${port}`)}
            />
          ) : null}
        </div>
      )}
    </section>
  );
}
