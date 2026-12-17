/**
 * The side view "Run and Debug" (and the pane "Debugger" of Atman).
 *
 * - With no live run: the start area. Choose the program: the file in front,
 *   a configuration of launch.json (it runs with the debugger of an extension),
 *   or a program that Moss found in the repo. Choose the mode: Debug, Watch
 *   or Profile. Then start. A run needs the consent "shell".
 * - At a pause: the call stack and the values of the frame that you chose.
 *   Then the watch, the breakpoints of the repo, the threads and the pause
 *   on errors. The view marks a value that changed since the pause before.
 * - An earlier pause of the river shows its own stack and values (from its
 *   record), not the values of now.
 * - The earlier runs of the repo: bring one to the front, or forget it.
 */

import { type ReactNode, useEffect, useId, useMemo, useState } from 'react';
import { useAccess } from '../kernel/access.ts';
import { Orb, Wait } from '../ui/fx/index.ts';
import { Glyph, type GlyphName } from '../ui/icons.tsx';
import { NeedsConsent } from './bar/Needs.tsx';
import {
  addWatch,
  type BreakpointResult,
  baseName,
  breakpointText,
  changedSince,
  chooseFrame,
  clearBreakpoints,
  control,
  type DebugInfo,
  type DebugLanguage,
  type DebugScope,
  type DebugTarget,
  type DebugVariable,
  debugLanguageOf,
  type ExceptionMode,
  foldFrames,
  forgetRun,
  keyedBy,
  loadScopes,
  loadTargets,
  loadThreads,
  loadVariables,
  mergeScopeValues,
  openScopes,
  type PageFrame,
  type PauseRecord,
  pauseName,
  placeText,
  type RunMode,
  removeBreakpoint,
  removeWatch,
  runName,
  runsOfRepo,
  type SourceBreakpoint,
  setExceptions,
  setFront,
  setStartMode,
  stateWords,
  type ThreadState,
  useDebug,
  useDebugUi,
  valueKind,
} from './debug.ts';
import { FRONT_FILE, fileTarget, keyLabel, startProgram, targetKey } from './debugkeys.ts';
import { openFile } from './docs.ts';
import { openStore } from './extensions/store.ts';
import type { IdeDef } from './ides.ts';
import { languageInfoOf } from './langtable.ts';
import {
  configFor,
  LAUNCH_FILE,
  type LaunchConfig,
  launchTarget,
  loadLaunch,
  makeLaunch,
  useLaunch,
} from './launchjson.ts';
import { themeOf, useMoss } from './moss.ts';
import { useCode } from './store.ts';
import { themeDef } from './themes.ts';

const NO_PAUSES: PauseRecord[] = [];
const NO_FRAMES: PageFrame[] = [];
const NO_TARGETS: DebugTarget[] = [];
const NO_CONFIGS: LaunchConfig[] = [];
const NO_TEXTS: string[] = [];

const LANGUAGE_GROUPS: Array<[DebugLanguage, string]> = [
  ['node', 'Node entry files'],
  ['python', 'Python main blocks'],
  ['go', 'Go main packages'],
  ['java', 'Java main classes'],
];

const MODES: Array<[RunMode, string, string]> = [
  [
    'debug',
    'Debug',
    'Breakpoints, steps and values. Each pause stays on the river of the Debug panel.',
  ],
  [
    'watch',
    'Watch',
    'No breakpoints. Moss watches for a blocked event loop and for threads that wait for each other.',
  ],
  ['profile', 'Profile', 'No breakpoints. Moss takes a CPU profile of the run for the flame view.'],
];

const MISSING_TOOL: Partial<Record<DebugLanguage, string>> = {
  python: 'Python needs Python 3 on this computer. Moss installs nothing.',
  go: 'To debug Go, this computer needs Go and Delve (dlv). Moss installs nothing.',
  java: 'Java needs a JDK on this computer. Moss installs nothing.',
};

const EXCEPTIONS: Array<[ExceptionMode, string, string]> = [
  ['none', 'None', 'Errors do not pause the program.'],
  ['uncaught', 'Uncaught', 'The program pauses at an error that your code does not catch.'],
  ['all', 'All errors', 'The program pauses at each error in the code of the repo.'],
];

/** The state of a run in one word, for the head of the view. */
const RUN_STATE_WORDS: Record<DebugInfo['state'], string> = {
  building: 'building',
  starting: 'starting',
  running: 'running',
  paused: 'paused',
  ended: 'ended',
};

const THREAD_WORDS: Record<ThreadState, string> = {
  running: 'running',
  paused: 'paused',
  waiting: 'waiting',
  blocked: 'blocked',
  ended: 'ended',
};

/** The colors of the code for the values: the syntax colors of the theme of the IDE. */
function useCodeColors(ide: string): React.CSSProperties {
  const theme = useMoss((s) => themeOf(ide, s));
  return useMemo(() => {
    const x = themeDef(theme).editor.syntax;
    return {
      '--dbg-str': x.string,
      '--dbg-num': x.number,
      '--dbg-lit': x.literal,
      '--dbg-fn': x.fn,
      '--dbg-type': x.type,
    } as React.CSSProperties;
  }, [theme]);
}

/** A section of the view: a quiet title in capitals, and its body. A click on the title closes it. */
function Section({
  title,
  glyph,
  open,
  onToggle,
  tools,
  testId,
  children,
}: {
  title: string;
  glyph: GlyphName;
  open: boolean;
  onToggle(): void;
  tools?: ReactNode;
  testId: string;
  children: ReactNode;
}) {
  return (
    <section className="rumi-debug-sec" aria-label={title} data-testid={testId}>
      <div className="rumi-debug-sec-head">
        <button
          type="button"
          className="rumi-debug-sec-title"
          aria-expanded={open}
          onClick={onToggle}
        >
          <Glyph name={glyph} size={12} />
          <span>{title}</span>
          <span className={`rumi-debug-chevron ${open ? 'is-open' : ''}`} aria-hidden />
        </button>
        {tools ? <span className="rumi-debug-sec-tools">{tools}</span> : null}
      </div>
      {open ? <div className="rumi-debug-sec-body">{children}</div> : null}
    </section>
  );
}

export function DebugSide({ repoId, def }: { repoId: string; def: IdeDef }) {
  const id = useDebug((s) => s.front[repoId] ?? null);
  const run = useDebug((s) => (id ? s.runs[id] : undefined));
  const pauses = useDebug((s) => (id ? s.pauses[id] : undefined)) ?? NO_PAUSES;
  const shown = useDebug((s) => (id ? (s.shown[id] ?? null) : null));
  const colors = useCodeColors(def.id);
  const [closed, setClosed] = useState<Record<string, boolean>>({});
  const toggle = (k: string) => () => setClosed((c) => ({ ...c, [k]: !c[k] }));
  const open = (k: string) => !closed[k];

  const live = !!run && run.state !== 'ended';
  const last = pauses.at(-1) ?? null;
  const earlier = shown !== null && shown !== last?.seq;
  const current = shown !== null ? (pauses.find((p) => p.seq === shown) ?? null) : last;
  const livePause = run?.state === 'paused' && !earlier;
  const top = useDebug((s) => (id ? (s.topValues[id] ?? null) : null));
  const changed = useMemo(
    () => (current ? changedSince(pauses, current.seq, top) : new Map<string, string>()),
    [pauses, current, top],
  );

  return (
    <div className="rumi-debug-side" style={colors} data-testid="debug-side">
      {live && run ? <RunHead run={run} /> : <StartArea repoId={repoId} def={def} />}
      {run && (live || shown !== null) ? (
        <>
          <Section
            title="Call stack"
            glyph="stack"
            open={open('stack')}
            onToggle={toggle('stack')}
            testId="debug-stack"
            tools={
              earlier && current ? (
                <span className="rumi-debug-tag">pause {pauseName(run.id, current.seq)}</span>
              ) : null
            }
          >
            <CallStack
              key={earlier || !live ? `pause:${current?.seq ?? 0}` : 'live'}
              repoId={repoId}
              run={run}
              record={current}
              livePause={livePause}
              stale={live && !livePause && !earlier}
            />
          </Section>
          {earlier || !live ? (
            <RecordValues
              record={current}
              changed={changed}
              open={open('values')}
              onToggle={toggle('values')}
            />
          ) : (
            <LiveValues
              run={run}
              seq={last?.seq ?? 0}
              topId={last?.frames[0]?.id ?? null}
              changed={changed}
              stale={!livePause}
              open={open('values')}
              onToggle={toggle('values')}
            />
          )}
        </>
      ) : null}
      <WatchSection
        repoId={repoId}
        runId={live ? (id ?? null) : null}
        livePause={livePause}
        earlier={earlier}
        open={open('watch')}
        onToggle={toggle('watch')}
      />
      <BreakpointsSection
        repoId={repoId}
        def={def}
        open={open('breakpoints')}
        onToggle={toggle('breakpoints')}
      />
      {live && run ? (
        <ThreadsSection
          run={run}
          record={livePause ? last : null}
          open={open('threads')}
          onToggle={toggle('threads')}
        />
      ) : null}
      <ExceptionsSection open={open('errors')} onToggle={toggle('errors')} />
      <RunsSection repoId={repoId} open={open('runs')} onToggle={toggle('runs')} />
    </div>
  );
}

/** The run in front, in one line: its program, its mode and its state. */
function RunHead({ run }: { run: DebugInfo }) {
  const mode = MODES.find(([m]) => m === run.mode)?.[1] ?? run.mode;
  return (
    <div className="rumi-debug-runhead" data-testid="debug-runhead">
      <span className={`rumi-debug-state-dot is-${run.state}`} aria-hidden />
      <b className="truncate" title={run.program}>
        {runName(run)}
      </b>
      {/* The debugger of an extension has only this one. */}
      {run.language === 'extension' ? null : <span className="rumi-debug-tag">{mode}</span>}
      <span className="rumi-debug-runhead-state truncate">{RUN_STATE_WORDS[run.state]}</span>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The start area

function StartArea({ repoId, def }: { repoId: string; def: IdeDef }) {
  const shell = useAccess((s) => s.repos[repoId]?.shell);
  const info = useDebug((s) => s.targets[repoId]);
  const launch = useLaunch((s) => s.repos[repoId]);
  const starting = useDebug((s) => s.starting[repoId] === true);
  const wanted = useDebugUi((s) => s.mode[repoId] ?? 'debug');
  const chosen = useDebugUi((s) => s.program[repoId] ?? null);
  const tab = useCode((s) => {
    const t = s.tabs.find((x) => x.id === s.groupActive[s.focus]);
    return t && t.repoId === repoId && !t.binary ? t : null;
  });
  const [loading, setLoading] = useState(false);
  const modeLabel = useId();

  useEffect(() => {
    if (info) return;
    let live = true;
    setLoading(true);
    void loadTargets(repoId).finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [repoId, info]);

  useEffect(() => {
    void loadLaunch(repoId);
  }, [repoId]);

  const targets = info?.targets ?? NO_TARGETS;
  const configs = launch?.configs ?? NO_CONFIGS;
  const front = useMemo(() => (tab ? fileTarget(tab.path, targets) : null), [tab, targets]);
  const ready = configs.filter((c) => !c.why).map(launchTarget);
  const all = [...ready, ...targets];
  const config = tab ? configFor(tab.path, launch) : null;
  const first = config ? launchTarget(config) : all[0];
  const valid = (k: string | null) =>
    k === FRONT_FILE ? front !== null : k !== null && all.some((t) => targetKey(t) === k);
  const value = valid(chosen)
    ? (chosen as string)
    : front
      ? FRONT_FILE
      : first
        ? targetKey(first)
        : '';
  const target = value === FRONT_FILE ? front : (all.find((t) => targetKey(t) === value) ?? null);
  // The debugger of an extension has breakpoints and steps. The watch and the profile are Moss's own.
  const extension = target?.language === 'extension';
  const mode = extension ? 'debug' : wanted;
  const languages = new Set<DebugLanguage>(targets.map((t) => t.language));
  const frontLanguage = tab ? debugLanguageOf(tab.path) : null;
  if (frontLanguage) languages.add(frontLanguage);
  const missing = info
    ? (['python', 'go', 'java'] as const).filter((l) => languages.has(l) && !info.tools[l])
    : [];
  const blocked = target ? missing.includes(target.language as 'python' | 'go' | 'java') : false;
  const keys =
    mode === 'debug'
      ? (keyLabel(def.keymap, 'start') ?? keyLabel(def.keymap, 'debug'))
      : mode === 'watch'
        ? keyLabel(def.keymap, 'run-watch')
        : null;
  const label =
    mode === 'debug'
      ? 'Start Debugging'
      : mode === 'watch'
        ? 'Run with the Watch'
        : 'Run with a Profile';

  return (
    <section className="rumi-debug-start" aria-label="Start a run" data-testid="debug-start-area">
      <label className="rumi-debug-field">
        <span>Program</span>
        <select
          className="rumi-moss-select"
          value={value}
          onChange={(e) =>
            useDebugUi.setState((s) => ({ program: { ...s.program, [repoId]: e.target.value } }))
          }
          disabled={!front && all.length === 0}
          data-testid="debug-program"
        >
          {front && tab ? (
            <option value={FRONT_FILE}>The file in front: {baseName(tab.path)}</option>
          ) : null}
          {configs.length > 0 ? (
            <optgroup label="From launch.json">
              {configs.map((c, i) => (
                <option
                  // Two configurations can have one name: the first one starts.
                  // biome-ignore lint/suspicious/noArrayIndexKey: the name alone is not a key
                  key={`${c.name}:${i}`}
                  value={targetKey(launchTarget(c))}
                  disabled={c.why !== null}
                >
                  {c.name}
                </option>
              ))}
            </optgroup>
          ) : null}
          {LANGUAGE_GROUPS.map(([lang, title]) => {
            const list = targets.filter((t) => t.language === lang);
            if (list.length === 0) return null;
            return (
              <optgroup key={lang} label={title}>
                {list.map((t) => (
                  <option key={targetKey(t)} value={targetKey(t)}>
                    {lang === 'java'
                      ? `${t.program}${t.project ? ` · ${t.project}` : ''}`
                      : t.program}
                  </option>
                ))}
              </optgroup>
            );
          })}
          {!front && all.length === 0 ? (
            <option value="">{loading ? 'Moss looks for programs…' : 'No program found'}</option>
          ) : null}
        </select>
      </label>
      <LaunchLine repoId={repoId} tabPath={tab?.path ?? null} />
      <div className="rumi-debug-field">
        <span id={modeLabel}>Mode</span>
        <div className="rumi-debug-seg" role="radiogroup" aria-labelledby={modeLabel}>
          {MODES.map(([m, name]) => (
            <label key={m} data-testid={`debug-mode-${m}`}>
              <input
                type="radio"
                className="sr-only"
                name={`${modeLabel}-mode`}
                value={m}
                checked={mode === m}
                disabled={extension && m !== 'debug'}
                onChange={() => setStartMode(repoId, m)}
              />
              <span>{name}</span>
            </label>
          ))}
        </div>
      </div>
      <p className="rumi-debug-quiet">{MODES.find(([m]) => m === mode)?.[2]}</p>
      {missing.map((l) => (
        <p key={l} className="rumi-debug-note" data-testid={`debug-missing-${l}`}>
          <Glyph name="problems" size={12} />
          {MISSING_TOOL[l]}
        </p>
      ))}
      {!front && all.length === 0 && !loading ? (
        <p className="rumi-debug-quiet">
          Open a file of Node, Python, Go or Java to run it. Moss also finds entry files, main
          blocks, main packages and main classes in the repo. For another language, an extension
          brings its debugger.{' '}
          <button type="button" className="rumi-moss-link" onClick={findDebugger}>
            Find a debugger
          </button>
        </p>
      ) : null}
      {shell === false ? (
        <div className="rumi-debug-consent">
          <NeedsConsent
            repoId={repoId}
            scope="shell"
            why="A run starts your code."
            note="A run starts your code as you, in the folder of the repo. Allow terminals for this repo to run it."
          />
          <p className="rumi-debug-quiet">A run starts your code as you. Allow terminals first.</p>
        </div>
      ) : null}
      <button
        type="button"
        className="rumi-moss-button is-primary rumi-debug-go"
        disabled={!target || shell !== true || starting || blocked}
        onClick={() => target && void startProgram(repoId, mode, def, target)}
        data-testid="debug-start"
      >
        <Glyph
          name={mode === 'profile' ? 'flame' : mode === 'watch' ? 'pulse' : 'play'}
          size={13}
        />
        {starting ? <Orb activity="running" size={20} /> : null}
        {starting ? 'Starting…' : label}
        {keys && !starting ? <kbd className="rumi-moss-kbd">{keys}</kbd> : null}
      </button>
    </section>
  );
}

const findDebugger = () => openStore({ place: { at: 'kind', kind: 'debug' } });

/** launch.json under the program: open it, make it, or read why a part of it cannot start. */
function LaunchLine({ repoId, tabPath }: { repoId: string; tabPath: string | null }) {
  const launch = useLaunch((s) => s.repos[repoId]);
  const [making, setMaking] = useState(false);
  if (!launch) return null;
  const { file, error, configs, debuggers } = launch;
  if (!file && !error && debuggers.length === 0) return null;
  if (!file && !error) {
    // The debugger for the file in front, or each one when none fits.
    const language = tabPath ? languageInfoOf(tabPath)?.languageId : null;
    const fits = debuggers.filter((d) => language && d.languages.includes(language));
    return (
      <p className="rumi-debug-launch" data-testid="debug-launch">
        {(fits.length ? fits : debuggers).slice(0, 3).map((d) => (
          <button
            key={d.type}
            type="button"
            className="rumi-moss-link"
            disabled={making}
            title={`Make ${LAUNCH_FILE} with the debugger of ${d.ext}`}
            onClick={() => {
              setMaking(true);
              void makeLaunch(repoId, d).finally(() => setMaking(false));
            }}
            data-testid={`debug-make-launch-${d.type}`}
          >
            Set up {d.label}
          </button>
        ))}
      </p>
    );
  }
  // Each reason once, with the names that it is for.
  const why = new Map<string, string[]>();
  for (const c of configs) if (c.why) why.set(c.why, [...(why.get(c.why) ?? []), c.name]);
  const missing = configs.some((c) => c.why && !c.own && c.type !== 'compound');
  return (
    <div className="rumi-debug-launch" data-testid="debug-launch">
      {error ? (
        <p className="rumi-debug-note" role="alert">
          <Glyph name="problems" size={12} />
          {error}
        </p>
      ) : null}
      {[...why].slice(0, 3).map(([reason, names]) => (
        <p key={reason} className="rumi-debug-quiet">
          <b>{names.join(', ')}</b>: {reason}
        </p>
      ))}
      <p>
        <button
          type="button"
          className="rumi-moss-link"
          onClick={() => void openFile(repoId, LAUNCH_FILE)}
          data-testid="debug-open-launch"
        >
          Open launch.json
        </button>
        {missing ? (
          <button type="button" className="rumi-moss-link" onClick={findDebugger}>
            Find a debugger
          </button>
        ) : null}
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The call stack

function CallStack({
  repoId,
  run,
  record,
  livePause,
  stale,
}: {
  repoId: string;
  run: DebugInfo;
  record: PauseRecord | null;
  livePause: boolean;
  stale: boolean;
}) {
  const stack = useDebug((s) => s.stack[run.id]) ?? NO_FRAMES;
  const chosenLive = useDebug((s) => s.frame[run.id] ?? null);
  const [chosenOld, setChosenOld] = useState<number | null>(null);
  const [unfolded, setUnfolded] = useState<Set<number>>(() => new Set());
  const frames = livePause && stack.length > 0 ? stack : (record?.frames ?? NO_FRAMES);
  const items = useMemo(() => foldFrames(frames), [frames]);
  const chosen = livePause ? chosenLive : (chosenOld ?? frames[0]?.id ?? null);

  if (!record && frames.length === 0) {
    return (
      <p className="rumi-debug-quiet">
        {run.state === 'running'
          ? 'The program runs. Its stack shows at a pause.'
          : 'The stack shows at a pause.'}
      </p>
    );
  }

  const pick = (f: PageFrame) => {
    if (livePause) chooseFrame(run.id, f.id);
    else setChosenOld(f.id);
    if (f.file) void openFile(repoId, f.file, f.line);
  };

  const row = (f: PageFrame, i: number) => (
    <li key={`${f.id}:${i}`}>
      <button
        type="button"
        className={`rumi-debug-frame ${f.id === chosen ? 'is-on' : ''} ${f.internal ? 'is-internal' : ''}`}
        aria-current={f.id === chosen ? 'true' : undefined}
        onClick={() => pick(f)}
        title={f.file ? `${f.file}:${f.line}` : 'A place outside the repo'}
        data-testid={`debug-frame-${i}`}
      >
        <span className="rumi-debug-frame-name">{f.name}</span>
        <span className="rumi-debug-frame-place">{placeText(f.file, f.line, run.language)}</span>
      </button>
    </li>
  );

  return (
    <ol
      className={`rumi-debug-frames ${stale ? 'is-stale' : ''}`}
      aria-label="Frames, the top first"
    >
      {items.map((it) =>
        it.kind === 'frame' ? (
          row(it.frame, it.index)
        ) : unfolded.has(it.index) ? (
          it.frames.map((f, k) => row(f, it.index + k))
        ) : (
          <li key={`fold:${it.index}`}>
            <button
              type="button"
              className="rumi-debug-fold"
              onClick={() => setUnfolded((u) => new Set(u).add(it.index))}
              aria-label={`Show ${it.frames.length} frames of the runtime`}
            >
              {it.frames.length} frames of the runtime
            </button>
          </li>
        ),
      )}
    </ol>
  );
}

// ---------------------------------------------------------------------------
// The values

/** One value; a value with children opens on a click, and reads them then. */
function VarRow({
  runId,
  v,
  depth,
  changed,
  canOpen,
}: {
  runId: string;
  v: DebugVariable;
  depth: number;
  changed: Map<string, string> | null;
  canOpen: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [kids, setKids] = useState<DebugVariable[] | null>(null);
  const expandable = canOpen && v.ref > 0;

  useEffect(() => {
    if (!open || !expandable) return;
    let live = true;
    void loadVariables(runId, v.ref).then((list) => {
      if (live) setKids(list);
    });
    return () => {
      live = false;
    };
  }, [open, expandable, runId, v.ref]);

  const before = changed?.get(v.name);
  const kind = valueKind(v.value, v.type);
  const body = (
    <>
      {expandable ? (
        <span className={`rumi-moss-twisty ${open ? 'is-open' : ''}`} aria-hidden />
      ) : (
        <span className="rumi-debug-twisty-space" aria-hidden />
      )}
      <span className="rumi-debug-var-name">{v.name}</span>
      <span
        className={`rumi-debug-val is-${kind} ${before !== undefined ? 'is-changed' : ''}`}
        title={before !== undefined ? `${v.value}\nBefore: ${before}` : v.value}
      >
        {v.value}
      </span>
    </>
  );
  return (
    <li>
      {expandable ? (
        <button
          type="button"
          className="rumi-debug-var"
          style={{ paddingLeft: 8 + depth * 14 }}
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
        >
          {body}
        </button>
      ) : (
        <div className="rumi-debug-var" style={{ paddingLeft: 8 + depth * 14 }}>
          {body}
        </div>
      )}
      {open && kids ? (
        <ul aria-label={`The children of ${v.name}`}>
          {kids.length === 0 ? (
            <li className="rumi-debug-quiet is-row" style={{ paddingLeft: 30 + depth * 14 }}>
              No children.
            </li>
          ) : (
            kids.map((k) => (
              <VarRow
                key={k.name}
                runId={runId}
                v={k}
                depth={depth + 1}
                changed={null}
                canOpen={canOpen}
              />
            ))
          )}
        </ul>
      ) : null}
    </li>
  );
}

/** A scope that is not open at first (closures, globals): it opens on a click and reads its values then. */
function ScopeRows({ runId, scope }: { runId: string; scope: DebugScope }) {
  const [open, setOpen] = useState(false);
  const [vars, setVars] = useState<DebugVariable[] | null>(null);

  useEffect(() => {
    if (!open) return;
    let live = true;
    void loadVariables(runId, scope.ref).then((list) => {
      if (live) setVars(list);
    });
    return () => {
      live = false;
    };
  }, [open, runId, scope.ref]);

  return (
    <li>
      <button
        type="button"
        className="rumi-debug-var is-scope"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <span className={`rumi-moss-twisty ${open ? 'is-open' : ''}`} aria-hidden />
        <span className="rumi-debug-var-name">{scope.name}</span>
        {scope.expensive && !open ? <span className="rumi-debug-quiet-inline">large</span> : null}
      </button>
      {open ? (
        <ul aria-label={scope.name}>
          {vars === null ? (
            <li className="rumi-debug-quiet is-row">Moss reads the values…</li>
          ) : vars.length === 0 ? (
            <li className="rumi-debug-quiet is-row">No values.</li>
          ) : (
            vars.map((v) => (
              <VarRow key={v.name} runId={runId} v={v} depth={1} changed={null} canOpen />
            ))
          )}
        </ul>
      ) : null}
    </li>
  );
}

/** The values of a frame: the scopes of its function in one list, and the other scopes closed. */
interface FrameValues {
  scopes: DebugScope[];
  open: DebugScope[];
  values: DebugVariable[];
}

/**
 * The values of the frame that you chose, at the live pause. The blocks and
 * the locals of its function show in one list. The closures and the globals
 * follow, closed. The values stay while the program steps, so nothing jumps.
 */
function LiveValues({
  run,
  seq,
  topId,
  changed,
  stale,
  open,
  onToggle,
}: {
  run: DebugInfo;
  seq: number;
  topId: number | null;
  changed: Map<string, string>;
  stale: boolean;
  open: boolean;
  onToggle(): void;
}) {
  const frameId = useDebug((s) => s.frame[run.id] ?? null);
  const ready = useDebug((s) => (s.stack[run.id]?.length ?? 0) > 0);
  const [frame, setFrame] = useState<FrameValues | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: each new pause reads the values again
  useEffect(() => {
    if (!ready || frameId === null || run.state !== 'paused') return;
    let live = true;
    void (async () => {
      const scopes = await loadScopes(run.id, frameId);
      const inner = openScopes(scopes);
      const lists = await Promise.all(inner.map((sc) => loadVariables(run.id, sc.ref)));
      // The values of a frame that is not current now do not show.
      if (live && useDebug.getState().frame[run.id] === frameId)
        setFrame({ scopes, open: inner, values: mergeScopeValues(lists) });
    })();
    return () => {
      live = false;
    };
  }, [ready, frameId, run.id, run.state, seq]);

  const rest = useMemo(
    () =>
      keyedBy(
        (frame?.scopes ?? []).filter((sc) => !frame?.open.includes(sc)),
        (sc) => sc.name,
      ),
    [frame],
  );
  const name = frame?.open.at(-1)?.name;
  return (
    <Section
      title={name ? `Values · ${name}` : 'Values'}
      glyph="variable"
      open={open}
      onToggle={onToggle}
      testId="debug-values"
    >
      {frame === null ? (
        <p className="rumi-debug-quiet">
          {run.state === 'paused' ? (
            <Wait activity="reading">Moss reads the values…</Wait>
          ) : (
            'The values show at a pause.'
          )}
        </p>
      ) : (
        <ul className={`rumi-debug-vars ${stale ? 'is-stale' : ''}`} aria-label="Values">
          {frame.values.length === 0 ? (
            <li className="rumi-debug-quiet is-row">This frame has no values of its own.</li>
          ) : (
            frame.values.map((v) => (
              <VarRow
                key={v.name}
                runId={run.id}
                v={v}
                depth={0}
                changed={frameId === topId ? changed : null}
                canOpen
              />
            ))
          )}
          {rest.map(({ item: sc, key }) => (
            <ScopeRows key={key} runId={run.id} scope={sc} />
          ))}
        </ul>
      )}
    </Section>
  );
}

/** The values of an earlier pause, from its record: the values of its top frame. */
function RecordValues({
  record,
  changed,
  open,
  onToggle,
}: {
  record: PauseRecord | null;
  changed: Map<string, string>;
  open: boolean;
  onToggle(): void;
}) {
  return (
    <Section
      title="Values · at this pause"
      glyph="variable"
      open={open}
      onToggle={onToggle}
      testId="debug-values"
    >
      {!record || record.values.length === 0 ? (
        <p className="rumi-debug-quiet">This pause kept no values.</p>
      ) : (
        <ul className="rumi-debug-vars" aria-label="Values">
          {record.values.map((v) => (
            <VarRow key={v.name} runId="" v={v} depth={0} changed={changed} canOpen={false} />
          ))}
        </ul>
      )}
    </Section>
  );
}

// ---------------------------------------------------------------------------
// The watch

function WatchSection({
  repoId,
  runId,
  livePause,
  earlier,
  open,
  onToggle,
}: {
  repoId: string;
  runId: string | null;
  livePause: boolean;
  earlier: boolean;
  open: boolean;
  onToggle(): void;
}) {
  const list = useDebug((s) => s.watch[repoId]) ?? NO_TEXTS;
  const values = useDebug((s) => (runId ? s.watchValues[runId] : undefined));
  const [text, setText] = useState('');
  return (
    <Section title="Watch" glyph="seek" open={open} onToggle={onToggle} testId="debug-watch">
      <ul className="rumi-debug-watch" aria-label="Watch expressions">
        {list.map((expr) => {
          const v = livePause ? values?.find((w) => w.expression === expr) : undefined;
          return (
            <li key={expr} className="rumi-debug-watch-row">
              <span className="rumi-debug-var-name" title={expr}>
                {expr}
              </span>
              {v?.error ? (
                <span className="rumi-debug-watch-error" title={v.error}>
                  {v.error}
                </span>
              ) : v?.value !== undefined && v.value !== null ? (
                <span className={`rumi-debug-val is-${valueKind(v.value, v.type)}`} title={v.value}>
                  {v.value}
                </span>
              ) : (
                <span className="rumi-debug-quiet-inline">—</span>
              )}
              <button
                type="button"
                className="rumi-debug-remove"
                aria-label={`Remove ${expr} from the watch`}
                onClick={() => removeWatch(repoId, expr)}
              >
                <Glyph name="close" size={10} />
              </button>
            </li>
          );
        })}
      </ul>
      <input
        className="rumi-moss-input rumi-debug-watch-input"
        placeholder="Add an expression, then press Return"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && text.trim()) {
            e.preventDefault();
            addWatch(repoId, text);
            setText('');
          }
        }}
        aria-label="Add an expression to the watch"
        spellCheck={false}
        data-testid="debug-watch-input"
      />
      {list.length > 0 && !livePause ? (
        <p className="rumi-debug-quiet">
          {earlier
            ? 'The watch shows the values of the live pause.'
            : 'The values show at a pause.'}
        </p>
      ) : null}
    </Section>
  );
}

// ---------------------------------------------------------------------------
// The breakpoints

function BreakpointMark({ b, answer }: { b: SourceBreakpoint; answer: BreakpointResult | null }) {
  const kind = b.logMessage ? 'log' : b.condition ? 'cond' : 'plain';
  return (
    <span
      className={`rumi-debug-bp is-${kind} ${answer && !answer.verified ? 'is-hollow' : ''}`}
      aria-hidden
    />
  );
}

function BreakpointsSection({
  repoId,
  def,
  open,
  onToggle,
}: {
  repoId: string;
  def: IdeDef;
  open: boolean;
  onToggle(): void;
}) {
  const all = useDebug((s) => s.breakpoints[repoId]);
  const answers = useDebug((s) => s.verified[repoId]);
  const live = useDebug((s) =>
    Object.values(s.runs).some(
      (r) =>
        r.repoId === repoId && r.mode === 'debug' && r.state !== 'ended' && r.state !== 'building',
    ),
  );
  const rows = useMemo(
    () =>
      Object.entries(all ?? {})
        .sort(([a], [b]) => a.localeCompare(b))
        .flatMap(([path, list]) => list.map((b) => ({ path, b }))),
    [all],
  );
  const toggleKey = keyLabel(def.keymap, 'toggle-breakpoint');
  return (
    <Section
      title="Breakpoints"
      glyph="breakpoint"
      open={open}
      onToggle={onToggle}
      testId="debug-breakpoints"
      tools={
        rows.length > 0 ? (
          <button
            type="button"
            className="rumi-moss-icon rumi-debug-tool"
            aria-label="Remove all breakpoints of the repo"
            title="Remove all breakpoints"
            onClick={() => clearBreakpoints(repoId)}
            data-testid="debug-breakpoints-clear"
          >
            <Glyph name="trash" size={12} />
          </button>
        ) : null
      }
    >
      {rows.length === 0 ? (
        <p className="rumi-debug-quiet">
          No breakpoints. Click left of a line number{toggleKey ? `, or press ${toggleKey}` : ''}.
        </p>
      ) : (
        <ul className="rumi-debug-bps">
          {rows.map(({ path, b }) => {
            const answer = live ? (answers?.[path]?.find((r) => r.line === b.line) ?? null) : null;
            return (
              <li key={`${path}:${b.line}`} className="rumi-debug-bprow">
                <button
                  type="button"
                  className="rumi-debug-bpmain"
                  onClick={() => void openFile(repoId, path, b.line)}
                  title={
                    answer && !answer.verified
                      ? `${path}:${b.line}. The debugger did not bind it${answer.message ? `: ${answer.message}` : '.'}`
                      : `${path}:${b.line}`
                  }
                  data-testid={`debug-bp-${path}:${b.line}`}
                >
                  <BreakpointMark b={b} answer={answer} />
                  <span className="rumi-debug-bpplace">
                    {baseName(path)}:{b.line}
                  </span>
                  <span className="rumi-debug-bptext">{breakpointText(b)}</span>
                </button>
                <button
                  type="button"
                  className="rumi-debug-remove"
                  aria-label={`Remove the breakpoint at ${path}:${b.line}`}
                  onClick={() => removeBreakpoint(repoId, path, b.line)}
                >
                  <Glyph name="close" size={10} />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}

// ---------------------------------------------------------------------------
// The threads, the pause on errors and the runs

function ThreadsSection({
  run,
  record,
  open,
  onToggle,
}: {
  run: DebugInfo;
  record: PauseRecord | null;
  open: boolean;
  onToggle(): void;
}) {
  const threads = useDebug((s) => s.threads[run.id]);
  const live = run.state !== 'ended' && run.mode !== 'profile' && run.state !== 'building';

  useEffect(() => {
    if (live && threads === undefined) void loadThreads(run.id);
  }, [live, run.id, threads]);

  return (
    <Section
      title="Threads"
      glyph="flow"
      open={open}
      onToggle={onToggle}
      testId="debug-threads"
      tools={
        live ? (
          <button
            type="button"
            className="rumi-moss-icon rumi-debug-tool"
            aria-label="Read the threads again"
            title="Read the threads again"
            onClick={() => void loadThreads(run.id)}
          >
            <Glyph name="refresh" size={12} />
          </button>
        ) : null
      }
    >
      {!threads || threads.length === 0 ? (
        <p className="rumi-debug-quiet">
          {live ? (
            <Wait activity="reading">Moss reads the threads…</Wait>
          ) : (
            'The threads show while the program runs.'
          )}
        </p>
      ) : (
        <ul className="rumi-debug-threads">
          {threads.map((t) => {
            const here =
              t.state === 'paused' && record && record.threadId === t.id && record.file
                ? `paused · ${placeText(record.file, record.line, run.language)}`
                : `${THREAD_WORDS[t.state]}${t.detail ? ` · ${t.detail}` : ''}`;
            return (
              <li key={t.id} className="rumi-debug-thread">
                <span className={`rumi-debug-state-dot is-${t.state}`} aria-hidden />
                <span className="rumi-debug-thread-name">{t.name}</span>
                <span className="rumi-debug-thread-detail" title={here}>
                  {here}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {run.state === 'running' && run.mode !== 'profile' ? (
        <button
          type="button"
          className="rumi-moss-link rumi-debug-pause-link"
          onClick={() => void control(run.id, 'pause')}
        >
          <Glyph name="pause" size={11} /> Pause the program
        </button>
      ) : null}
    </Section>
  );
}

function ExceptionsSection({ open, onToggle }: { open: boolean; onToggle(): void }) {
  const mode = useDebug((s) => s.exceptions);
  const name = useId();
  return (
    <Section
      title="Pause on errors"
      glyph="problems"
      open={open}
      onToggle={onToggle}
      testId="debug-exceptions"
    >
      <div className="rumi-debug-pills" role="radiogroup" aria-label="Pause on errors">
        {EXCEPTIONS.map(([m, label, help]) => (
          <label key={m} title={help} data-testid={`debug-exceptions-${m}`}>
            <input
              type="radio"
              className="sr-only"
              name={name}
              value={m}
              checked={mode === m}
              onChange={() => void setExceptions(m)}
            />
            {mode === m ? (
              <span className="rumi-debug-check" aria-hidden>
                <Glyph name="check" size={11} />
              </span>
            ) : null}
            <span>{label}</span>
          </label>
        ))}
      </div>
    </Section>
  );
}

const ago = (iso: string) => {
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
};

function RunsSection({
  repoId,
  open,
  onToggle,
}: {
  repoId: string;
  open: boolean;
  onToggle(): void;
}) {
  const runs = useDebug((s) => s.runs);
  const front = useDebug((s) => s.front[repoId] ?? null);
  const list = useMemo(() => runsOfRepo(runs, repoId), [runs, repoId]);
  if (list.length === 0) return null;
  return (
    <Section title="Runs" glyph="history" open={open} onToggle={onToggle} testId="debug-runs">
      <ul className="rumi-debug-runs">
        {list.map((r, i) => (
          <li key={r.id} className={`rumi-debug-runrow ${r.id === front ? 'is-front' : ''}`}>
            <button
              type="button"
              className="rumi-debug-runmain"
              aria-current={r.id === front ? 'true' : undefined}
              onClick={() => setFront(repoId, r.id)}
              title={`${r.program}: ${stateWords(r, null)}`}
              data-testid={`debug-run-${i}`}
            >
              <span className={`rumi-debug-state-dot is-${r.state}`} aria-hidden />
              <span className="rumi-debug-runname">{runName(r)}</span>
              <span className="rumi-debug-tag">{MODES.find(([m]) => m === r.mode)?.[1]}</span>
              <span className="rumi-debug-runwhen">
                {r.state === 'ended' ? ago(r.endedAt ?? r.startedAt) : r.state}
              </span>
            </button>
            <button
              type="button"
              className="rumi-debug-remove"
              aria-label={
                r.state === 'ended'
                  ? `Forget the run of ${r.program}`
                  : `Stop and forget the run of ${r.program}`
              }
              title={r.state === 'ended' ? 'Forget this run' : 'Stop and forget this run'}
              onClick={() => void forgetRun(r.id)}
            >
              <Glyph name="close" size={10} />
            </button>
          </li>
        ))}
      </ul>
    </Section>
  );
}
