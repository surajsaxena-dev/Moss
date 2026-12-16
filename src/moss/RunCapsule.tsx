/**
 * The run configurations of Gusto, behind "Run settings" in the bottom bar: the run configuration
 * (a main class of the repo), Run, Debug and Profile, and the tasks of the build.
 *
 * - The configurations are the main classes of the Java model of the repo
 *   (dev.java). The tasks of Gradle and Maven show in the menu; they run in the
 *   terminal.
 * - Run starts the main class with a watch, Debug starts it with the
 *   debugger, and Profile (in the menu) with a CPU profile. The kernel builds
 *   the class first: Gradle or Maven offline, or javac into the Rumi home.
 * - A run starts code of the repo, so it needs the consent "shell".
 * - The last choice stays for each repo, in this browser. It is also the
 *   program of the start area of Run and Debug, so Control-R and Control-D
 *   (the keys of IntelliJ IDEA, in debugkeys.ts) run it. A program that you
 *   choose there shows here too.
 */

import { openApp } from '@engine';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { create } from 'zustand';
import { allowAccess, useAccess } from '../kernel/access.ts';
import { Wait } from '../ui/fx/index.ts';
import { Glyph } from '../ui/icons.tsx';
import { toast } from '../ui/toast.ts';
import { Pop } from './bar/Pop.tsx';
import { type RunMode, useDebug, useDebugUi } from './debug.ts';
import { startProgram, targetKey } from './debugkeys.ts';
import { loadJava, useDev } from './devtools.ts';
import { buildTasks, type RunConfig, runConfigs } from './gustomodel.ts';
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

/**
 * Run settings: the menu of the run configurations, over its icon in the bottom bar (Gusto). It
 * also keeps what the capsule kept: the Java model of the repo is read when Gusto shows, and the
 * configuration that you chose last is the program of Run and Debug, so Control-R runs it.
 */
export function RunSettings({ repoId }: { repoId: string | null }) {
  const projects = useDev((s) => (repoId ? s.java[repoId] : undefined));
  const chosenId = useRunCapsule((s) => (repoId ? s.chosen[repoId] : undefined));
  const program = useDebugUi((s) => (repoId ? s.program[repoId] : undefined));
  const failed = useRunCapsule((s) => (repoId ? s.failed[repoId] === true : false));
  const menu = useRunCapsule((s) => s.menu);
  const configs = useMemo(() => runConfigs(projects ?? []), [projects]);
  const tasks = useMemo(() => buildTasks(projects ?? []), [projects]);
  const chosen = pick(configs, program, chosenId);
  const anchor = useRef<HTMLElement | null>(null);
  const close = useCallback(() => useRunCapsule.setState({ menu: false }), []);

  useEffect(() => {
    if (repoId) refreshJava(repoId, 60_000);
  }, [repoId]);

  // A choice of an earlier visit is the program of Run and Debug again, so Control-R runs it.
  useEffect(() => {
    if (!repoId) return;
    const stored = configs.find((c) => c.id === chosenId);
    if (stored && !useDebugUi.getState().program[repoId])
      useDebugUi.setState((s) => ({ program: { ...s.program, [repoId]: programKey(stored) } }));
  }, [configs, chosenId, repoId]);

  // The menu hangs from the icon of Run settings in the bar.
  anchor.current = document.querySelector<HTMLElement>('[data-bar="runsettings"]');
  if (!repoId) return null;
  return (
    <Pop
      anchor={anchor}
      open={menu}
      onClose={close}
      above
      align="start"
      label="Run settings"
      className="moss-run-pop"
      focus={false}
      testId="gusto-run-pop"
    >
      <ConfigMenu
        repoId={repoId}
        configs={configs}
        chosen={chosen}
        tasks={tasks}
        loading={projects === undefined && !failed}
        anchor={anchor}
        onRun={(c, mode) => void runConfig(repoId, c, mode)}
      />
    </Pop>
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
  anchor: React.RefObject<HTMLElement | null>;
  onRun(config: RunConfig, mode: RunMode): void;
}) {
  const list = useRef<HTMLDivElement | null>(null);
  const [ready, setReady] = useState(false);
  const close = (focus = true) => {
    useRunCapsule.setState({ menu: false });
    if (focus) anchor.current?.focus({ preventScroll: true });
  };

  // The chosen row takes the focus; a click outside closes the menu.
  useEffect(() => {
    const items = list.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]');
    const on = list.current?.querySelector<HTMLElement>('[aria-checked="true"]');
    (on ?? items?.[0])?.focus({ preventScroll: true });
    setReady(true);
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!anchor.current?.contains(t) && !list.current?.contains(t))
        useRunCapsule.setState({ menu: false });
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
          {loading ? (
            <Wait activity="reading">Gusto reads the Java projects of the repo…</Wait>
          ) : (
            'No main class. Gusto runs a class with "public static void main(String[] args)".'
          )}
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
          <p className="gusto-menu-head">Tasks of the build · in the terminal</p>
          {tasks.map((t) => (
            <button
              key={t.id}
              type="button"
              role="menuitem"
              className="gusto-menu-item is-task"
              onClick={act(() => openApp('terminal', { repoId }))}
              title="The tasks of the build run in the terminal"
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
