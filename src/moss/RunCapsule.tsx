/**
 * The run capsule of Gusto, in the top bar: the run configuration (a main
 * class of the repo), Run and Debug, and the state of the last build and of
 * the tests.
 *
 * - The configurations are the main classes of the Java model of the repo
 *   (dev.java). The tasks of Gradle and Maven show in the menu; the Run app
 *   runs them.
 * - Run starts the main class with a watch, Debug starts it with the
 *   debugger, and Profile (in the menu) with a CPU profile. The kernel builds
 *   the class first: Gradle or Maven offline, or javac into the Rumi home.
 * - A run starts code of the repo, so it needs the consent "shell".
 * - The last choice stays for each repo, in this browser. It is also the
 *   program of the start area of Run and Debug, so Control-R and Control-D
 *   (the keys of IntelliJ IDEA, in debugkeys.ts) run it. A program that you
 *   choose there shows here too.
 */
import { openApp } from '@rumi/app-sdk';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { create } from 'zustand';
import { allowAccess, useAccess } from '../kernel/access.ts';
import { Glyph } from '../ui/icons.tsx';
import { toast } from '../ui/toast.ts';
import { type RunMode, useDebug, useDebugUi } from './debug.ts';
import { startProgram, targetKey } from './debugkeys.ts';
import { loadJava, useDev } from './devtools.ts';
import {
  buildTasks,
  javaLaneSummary,
  type RunConfig,
  runConfigs,
  secondsWords,
} from './gustomodel.ts';
import { type IdeDef, ideDef } from './ides.ts';
import { useCode } from './store.ts';

const KEY_CHOSEN = 'rumi.moss.gusto.config';

function readChosen(): Record<string, string> {
  try {
    const raw = localStorage.getItem(KEY_CHOSEN);
    const v = raw ? (JSON.parse(raw) as unknown) : null;
    return v && typeof v === 'object' ? (v as Record<string, string>) : {};
  } catch {
    return {};
  }
}

interface CapsuleStore {
  /** The configuration that you chose last, for each repo. */
  chosen: Record<string, string>;
  /** The time of the build of each Java run: from its start to its first "running" (ms). */
  builds: Record<string, number>;
  /** The menu of the configurations is open. */
  menu: boolean;
  /** The Java model could not load, for each repo. */
  failed: Record<string, boolean>;
}

export const useRunCapsule = create<CapsuleStore>(() => ({
  chosen: readChosen(),
  builds: {},
  menu: false,
  failed: {},
}));

/** The program of the start area of Run and Debug for a configuration ("java:<class>"). */
const programKey = (c: RunConfig) =>
  targetKey({ language: 'java', program: c.className, project: c.project });

/**
 * Choose the configuration of a repo. The choice stays in this browser, and
 * the start area of Run and Debug takes it, so Control-R runs it.
 */
export function chooseConfig(repoId: string, config: RunConfig): void {
  useRunCapsule.setState((s) => {
    const chosen = { ...s.chosen, [repoId]: config.id };
    try {
      localStorage.setItem(KEY_CHOSEN, JSON.stringify(chosen));
    } catch {
      // A private window: the choice stays for this page.
    }
    return { chosen };
  });
  useDebugUi.setState((s) => ({ program: { ...s.program, [repoId]: programKey(config) } }));
}

// The build time of a Java run: the kernel builds while the state is "building".
const sawBuild = new Set<string>();
useDebug.subscribe((s, before) => {
  if (s.runs === before.runs) return;
  for (const run of Object.values(s.runs)) {
    if (run.language !== 'java') continue;
    if (run.state === 'building' || run.state === 'starting') {
      sawBuild.add(run.id);
    } else if (
      (run.state === 'running' || run.state === 'paused') &&
      sawBuild.has(run.id) &&
      !(run.id in useRunCapsule.getState().builds)
    ) {
      const ms = Math.max(0, Date.now() - Date.parse(run.startedAt));
      useRunCapsule.setState((x) => ({ builds: { ...x.builds, [run.id]: ms } }));
    }
  }
});

const loadedAt = new Map<string, number>();

/** Read the Java model of a repo again when it is older than a moment (or not there). */
export function refreshJava(repoId: string, maxAge = 15_000): void {
  const at = loadedAt.get(repoId) ?? 0;
  if (Date.now() - at < maxAge) return;
  loadedAt.set(repoId, Date.now());
  void loadJava(repoId).then((projects) =>
    useRunCapsule.setState((s) => ({ failed: { ...s.failed, [repoId]: projects === null } })),
  );
}

/**
 * The chosen configuration: the program of the start area of Run and
 * Debug when it is a main class, else the choice of this browser, else the
 * first one.
 */
function pick(
  configs: readonly RunConfig[],
  program: string | undefined,
  stored: string | undefined,
): RunConfig | null {
  return (
    configs.find((c) => programKey(c) === program) ??
    configs.find((c) => c.id === stored) ??
    configs[0] ??
    null
  );
}

/** The configurations of a repo, and the one that you chose (or the first one). */
export function configsOf(
  repoId: string,
  projects = useDev.getState().java[repoId],
): { configs: RunConfig[]; chosen: RunConfig | null } {
  const configs = runConfigs(projects ?? []);
  const chosen = pick(
    configs,
    useDebugUi.getState().program[repoId],
    useRunCapsule.getState().chosen[repoId],
  );
  return { configs, chosen };
}

/**
 * Run a configuration: Run (a watch), Debug or Profile. A run needs the
 * consent "shell". The build uses the files on disk: a note tells about
 * Java files with changes that are not saved.
 */
export async function runConfig(
  repoId: string,
  config: RunConfig,
  mode: RunMode,
  def: IdeDef = ideDef(useCode.getState().ide),
): Promise<boolean> {
  if (useAccess.getState().repos[repoId]?.shell !== true) {
    toast('A run starts code of the repo. Allow terminals for this repo first.', {
      action: {
        label: 'Allow',
        run: () =>
          void allowAccess(repoId, 'shell').then((ok) => {
            if (ok) void runConfig(repoId, config, mode, def);
          }),
      },
    });
    return false;
  }
  chooseConfig(repoId, config);
  const dirty = useCode
    .getState()
    .tabs.filter((t) => t.repoId === repoId && t.dirty && /\.(java|kt)$/.test(t.path)).length;
  if (dirty > 0)
    toast(
      `${dirty} Java ${dirty === 1 ? 'file has' : 'files have'} changes that are not saved. The build uses the files on disk.`,
    );
  return startProgram(repoId, mode, def, {
    language: 'java',
    program: config.className,
    label: config.label,
    project: config.project,
  });
}

/** Run the chosen configuration of a repo (the commands). */
export async function runChosen(repoId: string, mode: RunMode, def?: IdeDef): Promise<void> {
  if (useDev.getState().java[repoId] === undefined) await loadJava(repoId);
  const { chosen } = configsOf(repoId);
  if (!chosen) {
    toast('Gusto found no main class in this repo.');
    return;
  }
  await runConfig(repoId, chosen, mode, def);
}

const MODE_WORDS: Record<RunMode, string> = {
  watch: 'Run',
  debug: 'Debug',
  profile: 'Profile',
};

/** The state of the last build of the Java run in front, or null. */
function useBuildState(
  repoId: string,
): { word: string; text: string; tone: 'ok' | 'err' | 'busy'; title: string } | null {
  const run = useDebug((s) => {
    const id = s.front[repoId];
    const r = id ? s.runs[id] : undefined;
    return r && r.language === 'java' ? r : null;
  });
  const ms = useRunCapsule((s) => (run ? s.builds[run.id] : undefined));
  if (!run) return null;
  const name = run.program.split('.').pop() ?? run.program;
  if (ms !== undefined)
    return {
      word: 'Build',
      text: secondsWords(ms),
      tone: 'ok',
      title: `The build of ${name} took ${secondsWords(ms)}.`,
    };
  if (run.state === 'building')
    return { word: '', text: 'Building…', tone: 'busy', title: `Building ${name}…` };
  if (run.state === 'starting')
    return { word: '', text: 'Starting…', tone: 'busy', title: `Starting ${name}…` };
  if (run.state === 'ended' && sawBuild.has(run.id))
    return {
      word: 'Build',
      text: 'failed',
      tone: 'err',
      title: run.message ?? `The build of ${name} stopped. The Debug panel shows the output.`,
    };
  return null;
}

/** The state of the Java tests of a repo: a run now, or the last result of each test. */
function useTestState(
  repoId: string,
): { word: string; text: string; failed: number; busy: boolean } | null {
  const frontId = useDev((s) => s.front[repoId] ?? null);
  const run = useDev((s) => (frontId ? s.runs[frontId] : undefined));
  const lanes = useDev((s) => s.lanes[repoId]);
  return useMemo(() => {
    const java = run && (run.runner === 'gradle' || run.runner === 'maven');
    if (java && run.state === 'running')
      return { word: '', text: 'Testing…', failed: 0, busy: true };
    const sum = javaLaneSummary(lanes ?? {});
    if (sum.total === 0) return null;
    return { word: 'Tests', text: String(sum.total), failed: sum.failed, busy: false };
  }, [run, lanes]);
}

/**
 * Fit the capsule into the top bar. Its room is the width of all its words
 * (measured once for each change of the words). In a narrow top bar it gets
 * less: then it hides the name of the build tool, next the small words of
 * its chips, and next the time of the build, before it cuts the name of the
 * configuration. A resize observer does this only when the room changes.
 */
function useFit(
  outer: React.RefObject<HTMLDivElement | null>,
  inner: React.RefObject<HTMLDivElement | null>,
  words: string,
): void {
  // biome-ignore lint/correctness/useExhaustiveDependencies: new words measure the capsule again
  useLayoutEffect(() => {
    const el = outer.current;
    const cap = inner.current;
    if (!el || !cap) return;
    let live = true;
    const fit = () => {
      el.classList.remove('is-tight', 'is-tighter', 'is-tightest', 'is-bare');
      const name = cap.querySelector<HTMLElement>('.gusto-config-name');
      const cut = () => !!name && name.scrollWidth > name.clientWidth + 1;
      for (const level of ['is-tight', 'is-tighter', 'is-tightest'])
        if (cut()) el.classList.add(level);
      // A name with room for a letter or two says nothing: the capsule keeps Run and Debug, and the
      // name stays in the tooltip and for VoiceOver.
      if (name && cut() && name.clientWidth < 48) el.classList.add('is-bare');
    };
    const measure = () => {
      el.classList.remove('is-tight', 'is-tighter', 'is-tightest', 'is-bare');
      // The width with all the words: no limit of the room while it measures.
      cap.style.width = 'max-content';
      cap.style.maxWidth = 'none';
      cap.style.flexShrink = '0';
      const full = cap.getBoundingClientRect().width;
      cap.style.width = '';
      cap.style.maxWidth = '';
      cap.style.flexShrink = '';
      el.style.flexBasis = `${Math.ceil(full) + 1}px`;
      fit();
    };
    measure();
    // The font of the words can come after the first measure.
    void document.fonts?.ready.then(() => {
      if (live) measure();
    });
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => {
      live = false;
      ro.disconnect();
    };
  }, [words]);
}

/** The run capsule: the configuration, Run, Debug, and the state of the build and the tests. */
export function RunCapsule({ repoId, def }: { repoId: string; def: IdeDef }) {
  const projects = useDev((s) => s.java[repoId]);
  const chosenId = useRunCapsule((s) => s.chosen[repoId]);
  const program = useDebugUi((s) => s.program[repoId]);
  const failed = useRunCapsule((s) => s.failed[repoId] === true);
  const menu = useRunCapsule((s) => s.menu);
  const starting = useDebug((s) => s.starting[repoId] === true);
  const build = useBuildState(repoId);
  const tests = useTestState(repoId);
  const box = useRef<HTMLDivElement | null>(null);
  const outer = useRef<HTMLDivElement | null>(null);
  const configs = useMemo(() => runConfigs(projects ?? []), [projects]);
  const tasks = useMemo(() => buildTasks(projects ?? []), [projects]);
  const chosen = pick(configs, program, chosenId);

  useEffect(() => {
    refreshJava(repoId, 60_000);
  }, [repoId]);

  // A choice of an earlier visit is the program of Run and Debug again, so Control-R runs it.
  useEffect(() => {
    const stored = configs.find((c) => c.id === chosenId);
    if (stored && !useDebugUi.getState().program[repoId])
      useDebugUi.setState((s) => ({ program: { ...s.program, [repoId]: programKey(stored) } }));
  }, [configs, chosenId, repoId]);

  const loading = projects === undefined && !failed;
  const name = chosen ? chosen.label : loading ? 'Reading the project…' : 'No main class';
  const run = (mode: RunMode) => {
    if (chosen) void runConfig(repoId, chosen, mode, def);
  };
  useFit(
    outer,
    box,
    [
      name,
      chosen?.build ?? '',
      build ? `${build.word} ${build.text}` : '',
      tests ? `${tests.word} ${tests.text} ${tests.failed}` : '',
    ].join('|'),
  );
  return (
    <div ref={outer} className="gusto-capsule-box">
      <div
        ref={box}
        className="gusto-capsule"
        role="toolbar"
        aria-label="Run configuration"
        data-testid="gusto-run-capsule"
      >
        <div className="gusto-config-box">
          <button
            type="button"
            className={`gusto-config ${chosen ? '' : 'is-empty'}`}
            aria-haspopup="menu"
            aria-expanded={menu}
            title={
              chosen
                ? `${chosen.className} · ${chosen.build}: choose the run configuration`
                : loading
                  ? 'Gusto reads the Java projects of the repo.'
                  : 'Gusto runs a class with "public static void main(String[] args)". Add one, then choose it here.'
            }
            onClick={() => {
              if (!menu) refreshJava(repoId);
              useRunCapsule.setState({ menu: !menu });
            }}
            data-testid="gusto-config"
          >
            <span className="gusto-config-mark" aria-hidden />
            <span className="gusto-config-name">{name}</span>
            {chosen ? <span className="gusto-config-build">{chosen.build}</span> : null}
            <Glyph name="chevron-down" size={11} />
          </button>
          {menu ? (
            <ConfigMenu
              repoId={repoId}
              configs={configs}
              chosen={chosen}
              tasks={tasks}
              loading={loading}
              anchor={box}
              onRun={(c, mode) => void runConfig(repoId, c, mode, def)}
            />
          ) : null}
        </div>
        <button
          type="button"
          className="gusto-run"
          disabled={!chosen || starting}
          aria-label={chosen ? `Run ${chosen.label} (Control-R)` : 'Run: no main class'}
          title={chosen ? `Run ${chosen.label} (⌃R)` : 'No main class to run'}
          onClick={() => run('watch')}
          data-testid="gusto-run"
        >
          <Glyph name="play" size={12} />
        </button>
        <button
          type="button"
          className="gusto-debug"
          disabled={!chosen || starting}
          aria-label={chosen ? `Debug ${chosen.label} (Control-D)` : 'Debug: no main class'}
          title={chosen ? `Debug ${chosen.label} (⌃D)` : 'No main class to debug'}
          onClick={() => run('debug')}
          data-testid="gusto-debug"
        >
          <Glyph name="bug" size={14} />
        </button>
        {build || tests ? <span className="gusto-capsule-sep" aria-hidden /> : null}
        {build ? (
          <span
            className={`gusto-state is-build is-${build.tone}`}
            title={build.title}
            data-testid="gusto-build"
          >
            <i aria-hidden />
            {build.word ? <span className="gusto-state-word">{build.word} </span> : null}
            {build.text}
          </span>
        ) : null}
        {tests ? (
          <button
            type="button"
            className={`gusto-state ${tests.busy ? 'is-busy' : tests.failed ? 'is-err' : 'is-ok'}`}
            title="Show the Tests panel (⌘4)"
            aria-label={`${tests.word} ${tests.text}${tests.failed ? `, ${tests.failed} failed` : ''}: show the Tests panel`}
            onClick={() => useCode.setState({ panel: true, panelTab: 'tests' })}
            data-testid="gusto-tests"
          >
            <i aria-hidden />
            {tests.word ? <span className="gusto-state-word">{tests.word} </span> : null}
            {tests.text}
            {tests.busy ? null : tests.failed ? (
              <span className="gusto-state-fail"> · {tests.failed} ✕</span>
            ) : (
              <span className="gusto-state-pass"> ✓</span>
            )}
          </button>
        ) : null}
      </div>
    </div>
  );
}

/** The menu of the configurations: the main classes, Run, Debug and Profile, and the tasks of the build. */
function ConfigMenu({
  repoId,
  configs,
  chosen,
  tasks,
  loading,
  anchor,
  onRun,
}: {
  repoId: string;
  configs: RunConfig[];
  chosen: RunConfig | null;
  tasks: Array<{ id: string; label: string; project: string }>;
  loading: boolean;
  anchor: React.RefObject<HTMLDivElement | null>;
  onRun(config: RunConfig, mode: RunMode): void;
}) {
  const list = useRef<HTMLDivElement | null>(null);
  const [ready, setReady] = useState(false);
  const close = (focus = true) => {
    useRunCapsule.setState({ menu: false });
    if (focus)
      anchor.current
        ?.querySelector<HTMLElement>('[data-testid="gusto-config"]')
        ?.focus({ preventScroll: true });
  };

  // The chosen row takes the focus; a click outside closes the menu.
  useEffect(() => {
    const items = list.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]');
    const on = list.current?.querySelector<HTMLElement>('[aria-checked="true"]');
    (on ?? items?.[0])?.focus({ preventScroll: true });
    setReady(true);
    const down = (e: PointerEvent) => {
      if (!anchor.current?.contains(e.target as Node)) useRunCapsule.setState({ menu: false });
    };
    document.addEventListener('pointerdown', down, true);
    return () => document.removeEventListener('pointerdown', down, true);
  }, [anchor]);

  const onKey = (e: React.KeyboardEvent) => {
    const items = [...(list.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const next = e.key === 'ArrowDown' ? at + 1 : at - 1;
      items[(next + items.length) % items.length]?.focus({ preventScroll: true });
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      (e.key === 'Home' ? items[0] : items.at(-1))?.focus({ preventScroll: true });
    } else if (e.key === 'Tab') {
      close(false);
    }
  };

  const act = (fn: () => void) => () => {
    close();
    fn();
  };

  return (
    <div
      ref={list}
      className={`gusto-menu ${ready ? 'is-ready' : ''}`}
      role="menu"
      aria-label="Run configurations"
      tabIndex={-1}
      onKeyDown={onKey}
      data-testid="gusto-config-menu"
    >
      <p className="gusto-menu-head">Main classes</p>
      {configs.length === 0 ? (
        <p className="gusto-menu-note">
          {loading
            ? 'Gusto reads the Java projects of the repo…'
            : 'No main class. Gusto runs a class with "public static void main(String[] args)".'}
        </p>
      ) : (
        configs.map((c) => (
          <button
            key={c.id}
            type="button"
            role="menuitemradio"
            aria-checked={c.id === chosen?.id}
            className="gusto-menu-item is-config"
            onClick={act(() => chooseConfig(repoId, c))}
            title={`${c.file}:${c.line}`}
            data-testid={`gusto-config-${c.label}`}
          >
            <span className="gusto-menu-check" aria-hidden>
              {c.id === chosen?.id ? <Glyph name="check" size={12} /> : null}
            </span>
            <span className="gusto-menu-name">{c.label}</span>
            <span className="gusto-menu-detail">
              {c.pkg || 'default package'} · {c.build}
            </span>
          </button>
        ))
      )}
      {chosen ? (
        <>
          <hr className="gusto-menu-sep" />
          {(['watch', 'debug', 'profile'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              role="menuitem"
              className="gusto-menu-item"
              onClick={act(() => onRun(chosen, mode))}
              data-testid={`gusto-menu-${mode}`}
            >
              <span className="gusto-menu-check" aria-hidden>
                <Glyph
                  name={mode === 'watch' ? 'play' : mode === 'debug' ? 'bug' : 'flame'}
                  size={12}
                />
              </span>
              <span className="gusto-menu-name">
                {MODE_WORDS[mode]} {chosen.label}
              </span>
              {mode === 'profile' ? null : (
                <kbd className="rumi-moss-kbd">{mode === 'watch' ? '⌃R' : '⌃D'}</kbd>
              )}
            </button>
          ))}
        </>
      ) : null}
      {tasks.length > 0 ? (
        <>
          <hr className="gusto-menu-sep" />
          <p className="gusto-menu-head">Tasks of the build · in the Run app</p>
          {tasks.map((t) => (
            <button
              key={t.id}
              type="button"
              role="menuitem"
              className="gusto-menu-item is-task"
              onClick={act(() => openApp('run', { repoId }))}
              title="The Run app runs the tasks of the build"
            >
              <span className="gusto-menu-check" aria-hidden />
              <span className="gusto-menu-name">{t.label}</span>
              {t.project ? <span className="gusto-menu-detail">{t.project}</span> : null}
            </button>
          ))}
        </>
      ) : null}
    </div>
  );
}
