/**
 * The debug capsule: the state of the run in front of the repo and its
 * controls, in the top bar of each look.
 *
 * - It shows while the repo has a run in front, and for a few seconds after
 *   the run ends; then it fades away.
 * - The words say what the run does ("Paused at a breakpoint · server.ts:14").
 *   A click on them shows the Debug panel.
 * - The controls: Continue or Pause, Step over, Step into, Step out, Restart
 *   and Stop. A hint under a control names it and its key in the IDE.
 * - A new pause brings its run to the front, opens its file at its line and
 *   shows the view of the debugger. Each IDE window listens once.
 */

import { useEffect, useState } from 'react';
import { Orb } from '../ui/fx/index.ts';
import { Glyph, type GlyphName } from '../ui/icons.tsx';
import {
  control,
  type DebugInfo,
  isProblem,
  onPause,
  type PauseRecord,
  pauseName,
  placeText,
  restartRun,
  setFront,
  showPause,
  stateWords,
  stopRun,
  useDebug,
} from './debug.ts';
import { type DebugAction, keyLabel, showDebugPanel, showDebugSide } from './debugkeys.ts';
import { openFile } from './docs.ts';
import type { IdeDef } from './ides.ts';

/** How long the capsule stays after the end of a run. */
const LINGER_MS = 4000;
const NO_PAUSES: PauseRecord[] = [];

interface Control {
  testId: string;
  action: DebugAction;
  label: string;
  glyph: GlyphName;
  enabled: boolean;
  run(): void;
  tone?: 'go' | 'stop';
}

/** The tone of the dot: the state of the run in one color. */
function toneOf(run: DebugInfo, pause: PauseRecord | null, earlier: boolean): string {
  if (earlier) return 'earlier';
  switch (run.state) {
    case 'paused':
      return pause && isProblem(pause) ? 'err' : 'warn';
    case 'running':
      return 'ok';
    case 'ended':
      return run.exitCode === 0 || run.exitCode === null ? 'off' : 'err';
    default:
      return 'info';
  }
}

export function DebugCapsule({ repoId, def }: { repoId: string; def: IdeDef }) {
  const id = useDebug((s) => s.front[repoId] ?? null);
  const run = useDebug((s) => (id ? s.runs[id] : undefined));
  const pauses = useDebug((s) => (id ? s.pauses[id] : undefined)) ?? NO_PAUSES;
  const shown = useDebug((s) => (id ? (s.shown[id] ?? null) : null));
  const [hint, setHint] = useState<{ text: string; keys: string | null; x: number } | null>(null);
  const [, setTick] = useState(0);

  // A new pause: its run comes to the front, its file opens at its line, and the debugger shows.
  useEffect(
    () =>
      onPause((r, p) => {
        if (r.repoId !== repoId) return;
        setFront(repoId, r.id);
        if (p.file) void openFile(repoId, p.file, p.line);
        showDebugSide(def);
      }),
    [repoId, def],
  );

  const endedAt = run?.state === 'ended' ? Date.parse(run.endedAt ?? '') || Date.now() : null;
  // After the end, the capsule stays a few seconds; a timer then takes it away.
  useEffect(() => {
    if (endedAt === null) return;
    const left = endedAt + LINGER_MS - Date.now();
    if (left <= 0) return;
    const t = window.setTimeout(() => setTick((n) => n + 1), left + 40);
    return () => window.clearTimeout(t);
  }, [endedAt]);

  if (!run || !id) return null;
  const elapsed = endedAt === null ? 0 : Date.now() - endedAt;
  if (endedAt !== null && elapsed >= LINGER_MS) return null;

  const last = pauses.at(-1) ?? null;
  const earlier = shown !== null && shown !== last?.seq;
  const pause = shown !== null ? (pauses.find((p) => p.seq === shown) ?? null) : last;
  const words =
    earlier && pause
      ? `Earlier pause ${pauseName(id, pause.seq)} · ${placeText(pause.file, pause.line, run.language)}`
      : stateWords(run, run.state === 'paused' ? last : null);
  const tone = toneOf(run, pause, earlier);
  const paused = run.state === 'paused';
  const canPause = run.state === 'running' && run.mode !== 'profile';
  const live = run.state !== 'ended';

  const controls: Control[] = [
    paused || !canPause
      ? {
          testId: 'debug-continue',
          action: 'continue',
          label: 'Continue',
          glyph: 'play',
          enabled: paused,
          run: () => void control(id, 'continue'),
          tone: 'go',
        }
      : {
          testId: 'debug-continue',
          action: 'pause',
          label: 'Pause',
          glyph: 'pause',
          enabled: true,
          run: () => void control(id, 'pause'),
        },
    {
      testId: 'debug-step-over',
      action: 'step-over',
      label: 'Step over',
      glyph: 'step-over',
      enabled: paused,
      run: () => void control(id, 'next'),
    },
    {
      testId: 'debug-step-into',
      action: 'step-into',
      label: 'Step into',
      glyph: 'step-into',
      enabled: paused,
      run: () => void control(id, 'stepIn'),
    },
    {
      testId: 'debug-step-out',
      action: 'step-out',
      label: 'Step out',
      glyph: 'step-out',
      enabled: paused,
      run: () => void control(id, 'stepOut'),
    },
    {
      testId: 'debug-restart',
      action: 'restart',
      label: live ? 'Restart' : 'Run again',
      glyph: 'refresh',
      enabled: true,
      run: () => void restartRun(id),
    },
    {
      testId: 'debug-stop',
      action: 'stop',
      label: 'Stop',
      glyph: 'stop',
      enabled: live,
      run: () => void stopRun(id),
      tone: 'stop',
    },
  ];

  const showHint = (c: Control, el: HTMLElement) =>
    setHint({
      text: c.label,
      keys: keyLabel(def.keymap, c.action),
      x: el.offsetLeft + el.offsetWidth / 2,
    });

  return (
    <div
      className={`rumi-debug-capsule is-${tone} ${endedAt !== null ? 'is-ending' : ''} ${earlier ? 'has-now' : ''}`}
      data-testid="moss-debug-capsule"
      data-state={run.state}
      style={endedAt !== null ? { animationDelay: `-${elapsed}ms` } : undefined}
    >
      <button
        type="button"
        className="rumi-debug-words"
        onClick={() => showDebugPanel(def)}
        title={`${words}. Show the Debug panel.`}
        data-testid="debug-words"
      >
        {run.state === 'building' || run.state === 'starting' ? (
          <Orb activity="running" size={20} />
        ) : (
          <span className="rumi-debug-dot" aria-hidden />
        )}
        <span className="rumi-debug-text">{words}</span>
      </button>
      {earlier ? (
        <button
          type="button"
          className="rumi-debug-now"
          onClick={() => showPause(id, null)}
          title="Show the pause of now"
          data-testid="debug-now"
        >
          Now
        </button>
      ) : null}
      <span className="rumi-debug-sep" aria-hidden />
      <div
        className="rumi-debug-controls"
        role="toolbar"
        aria-label="Debug controls"
        onPointerLeave={() => setHint(null)}
      >
        {controls.map((c) => {
          const keys = keyLabel(def.keymap, c.action);
          return (
            <button
              key={c.testId}
              type="button"
              className={`rumi-debug-control ${c.tone ? `is-${c.tone}` : ''}`}
              aria-label={keys ? `${c.label} (${keys})` : c.label}
              disabled={!c.enabled}
              onClick={c.run}
              onPointerEnter={(e) => showHint(c, e.currentTarget)}
              onPointerLeave={() => setHint(null)}
              onFocus={(e) => showHint(c, e.currentTarget)}
              onBlur={() => setHint(null)}
              data-testid={c.testId}
            >
              <Glyph name={c.glyph} size={15} />
            </button>
          );
        })}
      </div>
      {hint ? (
        <span className="rumi-debug-hint" role="tooltip" style={{ left: hint.x }}>
          {hint.text}
          {hint.keys ? <kbd className="rumi-moss-kbd">{hint.keys}</kbd> : null}
        </span>
      ) : null}
    </div>
  );
}
