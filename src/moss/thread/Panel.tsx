/**
 * The panel at the foot of the editor in Threadwork.
 *
 * - Soul: "J PANEL": its views (Terminal, Problems, Output, Tests, Debug and
 *   Profile) as a segmented control; ⌘J shows or hides it.
 * - Gusto: "4 RUN · <program>": the output of the run of the run
 *   configuration, with links to the places of its stack traces, and Stop.
 *   The other views are in the segmented control; ⌘4 shows the tests, ⌘6
 *   the problems, ⌥F12 the terminal.
 * - The body is the view of the panel of the other looks (PanelBody), so
 *   the views keep their keys and their test ids.
 */
import type { ITheme } from '@xterm/xterm';
import type { RepoAccess } from '../../kernel/access.ts';
import { Glyph, type GlyphName } from '../../ui/icons.tsx';
import { DebugPanel, RunOutput } from '../DebugPanel.tsx';
import { restartRun, stopRun, useDebug, useDebugUi } from '../debug.ts';
import { useDev } from '../devtools.ts';
import type { IdeDef } from '../ides.ts';
import { configsOf, runConfig, useRunCapsule } from '../RunCapsule.tsx';
import { PANEL_TABS, PanelBody, useProblemCount } from '../soul.tsx';
import { type PanelTab, useCode } from '../store.ts';
import { gustoPanelCaption, programName } from './codemodel.ts';
import { InfoButton } from './Info.tsx';
import { Key, onTabKeys } from './parts.tsx';

/** The order of the views in Gusto: the run first. */
const GUSTO_ORDER: readonly PanelTab[] = [
  'debug',
  'tests',
  'terminal',
  'problems',
  'output',
  'profile',
];

/** The views of the panel as a segmented control. */
function ViewSwitch({ java }: { java: boolean }) {
  const tab = useCode((s) => s.panelTab);
  const problems = useProblemCount();
  const tabs = java
    ? GUSTO_ORDER.map((id) => PANEL_TABS.find(([t]) => t === id) as (typeof PANEL_TABS)[number])
    : PANEL_TABS;
  return (
    <div className="tw-seg" role="tablist" aria-label="Panel views" onKeyDown={onTabKeys}>
      {tabs.map(([id, title, glyph]) => {
        // In Gusto the Debug view is the run of the configuration, with its pauses when it debugs.
        const name = java && id === 'debug' ? 'Run' : title;
        const icon: GlyphName = java && id === 'debug' ? 'play' : glyph;
        return (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            tabIndex={tab === id ? 0 : -1}
            aria-label={id === 'problems' && problems > 0 ? `${name} (${problems})` : name}
            title={name}
            onClick={() => useCode.setState({ panelTab: id })}
            data-testid={`code-panel-${id}`}
          >
            <Glyph name={icon} size={12} />
            <span className="tw-seg-label">{name}</span>
            {id === 'problems' && problems > 0 ? (
              <span className="tw-seg-count">{problems}</span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

/** The run of the program in front of the repo in Gusto, or the way to start one. */
function RunView({ repoId, def }: { repoId: string; def: IdeDef }) {
  const id = useDebug((s) => s.front[repoId] ?? null);
  const run = useDebug((s) => (id ? s.runs[id] : undefined));
  const pauses = useDebug((s) => (id ? (s.pauses[id]?.length ?? 0) : 0));
  const projects = useDev((s) => s.java[repoId]);
  const failed = useRunCapsule((s) => s.failed[repoId] === true);
  // The chosen configuration: a new choice shows here at once.
  useRunCapsule((s) => s.chosen[repoId]);
  useDebugUi((s) => s.program[repoId]);
  if (run && (run.mode !== 'watch' || pauses > 0)) return <DebugPanel repoId={repoId} />;
  if (run) return <RunOutput run={run} repoId={repoId} />;
  const { chosen } = configsOf(repoId, projects);
  return (
    <div className="tw-run-empty">
      <p className="tw-calm-line">
        {chosen
          ? `Run ${chosen.label} (⌃R): its output shows here, with links to the places of its errors.`
          : projects === undefined && !failed
            ? 'Gusto reads the Java projects of the repo…'
            : 'Gusto runs a class with a main method, "public static void main(String[] args)". This repo has none yet.'}
      </p>
      {chosen ? (
        <button
          type="button"
          className="tw-btn is-small"
          onClick={() => void runConfig(repoId, chosen, 'watch', def)}
        >
          <Glyph name="play" size={11} /> Run {chosen.label}
        </button>
      ) : null}
    </div>
  );
}

/** Stop the run in front, or start it again when it ended. */
function RunTools({ repoId }: { repoId: string }) {
  const id = useDebug((s) => s.front[repoId] ?? null);
  const state = useDebug((s) => (id ? s.runs[id]?.state : undefined));
  if (!id || !state) return null;
  const live = state !== 'ended';
  return (
    <button
      type="button"
      className="tw-btn is-small"
      onClick={() => void (live ? stopRun(id) : restartRun(id))}
      title={live ? 'Stop the run (⌘F2)' : 'Run it again'}
    >
      <Glyph name={live ? 'stop' : 'refresh'} size={11} /> {live ? 'Stop' : 'Run again'}
    </button>
  );
}

/** The name of the program of the run in front, or of the chosen configuration. */
function useProgram(repoId: string): string | null {
  const id = useDebug((s) => s.front[repoId] ?? null);
  const program = useDebug((s) => (id ? (s.runs[id]?.program ?? null) : null));
  const projects = useDev((s) => s.java[repoId]);
  useRunCapsule((s) => s.chosen[repoId]);
  useDebugUi((s) => s.program[repoId]);
  if (program) return programName(program);
  return configsOf(repoId, projects).chosen?.label ?? null;
}

/** The panel at the foot of the editor. */
export function BottomPanel({
  def,
  repoId,
  access,
  colors,
}: {
  def: IdeDef;
  repoId: string;
  access: RepoAccess | undefined;
  colors: ITheme;
}) {
  const tab = useCode((s) => s.panelTab);
  const java = def.flavor === 'java';
  const program = useProgram(repoId);
  const caption = java ? gustoPanelCaption(tab, program) : null;
  // A run in front: its pauses and its output, or its flame view, take more room.
  const run = useDebug((s) => s.front[repoId] ?? null);
  const tall = (tab === 'debug' || tab === 'profile') && run !== null;
  return (
    <section
      className={`tw-panel tw-bottom is-${tab} ${tall ? 'is-tall' : ''}`}
      aria-label="Panel"
      data-testid="code-panel"
    >
      <header className="tw-panel-head">
        {caption ? (
          <>
            {caption.key ? <Key>{caption.key}</Key> : null}
            <span className="tw-cap">
              <b>{caption.title}</b>
              {caption.meta ? <span className="tw-cap-meta"> · {caption.meta}</span> : null}
            </span>
            <span className="tw-panel-tools">
              <ViewSwitch java />
              {tab === 'debug' ? <RunTools repoId={repoId} /> : null}
              {tab === 'tests' ? <InfoButton tool="lanes" /> : null}
              <HideButton java />
            </span>
          </>
        ) : (
          <>
            <Key>J</Key>
            <ViewSwitch java={false} />
            <span className="tw-panel-tools">
              {tab === 'tests' ? <InfoButton tool="lanes" /> : null}
              <HideButton java={false} />
            </span>
          </>
        )}
      </header>
      <div className="tw-panel-body">
        {java && tab === 'debug' ? (
          <RunView repoId={repoId} def={def} />
        ) : (
          <PanelBody repoId={repoId} access={access} colors={colors} />
        )}
      </div>
    </section>
  );
}

function HideButton({ java }: { java: boolean }) {
  return (
    <button
      type="button"
      className="tw-icon-btn"
      aria-label={java ? 'Hide the panel' : 'Hide the panel (Command-J)'}
      title={java ? 'Hide the panel' : 'Hide the panel (⌘J)'}
      onClick={() => useCode.setState({ panel: false })}
    >
      <Glyph name="chevron-down" size={13} />
    </button>
  );
}
