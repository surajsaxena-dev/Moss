/**
 * Gusto: the room of its launch path.
 *
 * Gusto opens to six steps from a fresh clone to a running app: Read, Prepare,
 * Build, Test, Run locally and Ship. Each step shows its state and runs on its
 * own; the assistant stands beside it. The code view of Gusto (Blueprint,
 * Reach, the run configurations, the test lanes, the debugger, Find Anything)
 * is the other view of the same room: `useGustoView`.
 */
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { useAccess } from '../../kernel/access.ts';
import { Metal, Orb } from '../../ui/fx/index.ts';
import { Glyph } from '../../ui/icons.tsx';
import { type LayoutProps, SideView, useSidePane } from '../chrome.tsx';
import { openFile } from '../docs.ts';
import { useDialogFocus } from '../focus.ts';
import { useSheetKeys } from '../Guard.tsx';
import { Docking } from '../layout/index.ts';
import { filesOf } from '../Palette.tsx';
import { CodeGrid } from '../thread/Code.tsx';
import { SideFrame } from '../thread/parts.tsx';
import { TwFrame } from '../thread/Window.tsx';
import {
  actOnCloud,
  actOnStep,
  askCloud,
  askStep,
  review,
  type StepAsk,
  whereOfStep,
  writeShipScript,
} from './actions.ts';
import { type ActId, actsFor, introFor } from './acts.ts';
import { CloudRoom } from './Cloud.tsx';
import { useCodeFollow } from './follow.ts';
import { HelperCard } from './Helper.tsx';
import { useHelper } from './helper.ts';
import {
  ago,
  deriveSteps,
  firstOpen,
  lastRunAt,
  links,
  passed,
  runLabel,
  stripOf,
} from './model.ts';
import { PreviewSheet } from './Preview.tsx';
import { loadPlan, planFollowsFiles, usePlan } from './plan.ts';
import {
  focusStep,
  loadRuns,
  runFrom,
  runOne,
  busy as runsBusy,
  showTab,
  startOver,
  stopRuns,
  useLaunchUi,
  useRuns,
} from './runs.ts';
import { StepPanel, useNow } from './StepPanel.tsx';
import { ViewSwitch } from './Switch.tsx';
import { StepThread } from './Thread.tsx';
import { useGustoView } from './view.ts';

const NONE: never[] = [];

/** The files of a repo, to find the files that a step names. */
function useRepoFiles(repoId: string): string[] {
  const [files, setFiles] = useState<string[]>(NONE);
  useEffect(() => {
    let live = true;
    filesOf(repoId).then(
      (p) => live && setFiles(p),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [repoId]);
  return files;
}

/** Open a file of the repo in the code view, at its line. */
function openInCode(repoId: string, path: string, line: number | null): void {
  useGustoView.getState().setView('code');
  void openFile(repoId, path, line ?? undefined);
}

function StartOverSheet({ onNo, onYes }: { onNo: () => void; onYes: () => void }) {
  const box = useRef<HTMLDivElement | null>(null);
  const stay = useRef<HTMLButtonElement | null>(null);
  useDialogFocus(box, stay);
  useSheetKeys(box);
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a click outside the sheet closes it
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes it too
    <div className="rumi-dialog-back rumi-sheet-back" onClick={onNo}>
      <div
        ref={box}
        tabIndex={-1}
        className="rumi-sheet lp-sheet is-small"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="lp-over-title"
        aria-describedby="lp-over-text"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            onNo();
          }
        }}
        data-testid="launch-over-sheet"
      >
        <header className="rumi-sheet-head">
          <div className="min-w-0 flex-1">
            <h2 id="lp-over-title" className="rumi-sheet-title">
              Start over?
            </h2>
            <p id="lp-over-text" className="rumi-sheet-sub">
              Moss forgets the runs and the logs of this repo and reads the repo again. Your files
              stay as they are.
            </p>
          </div>
        </header>
        <footer className="rumi-sheet-foot">
          <button ref={stay} type="button" className="lp-btn" onClick={onNo}>
            Cancel
          </button>
          <button
            type="button"
            className="lp-btn is-primary"
            onClick={onYes}
            data-testid="launch-over-yes"
          >
            Start over
          </button>
        </footer>
      </div>
    </div>
  );
}

function Skeleton({
  error,
  old,
  onRetry,
}: {
  error: string | null;
  old: boolean;
  onRetry: () => void;
}) {
  if (!error)
    return (
      <div className="lp-wait" aria-busy="true" data-testid="launch-loading">
        <Orb activity="reading" size={20} />
        <p>
          Moss reads the repo: its languages, how it builds, where it starts and what it talks to.
        </p>
      </div>
    );
  return (
    <div className="lp-problem" role="alert" data-testid="launch-error">
      <p>{error}</p>
      <div className="lp-row">
        {old ? null : (
          <button type="button" className="lp-btn" onClick={onRetry}>
            Try again
          </button>
        )}
        <button
          type="button"
          className="lp-btn"
          onClick={() => useGustoView.getState().setView('code')}
        >
          Open the code
        </button>
      </div>
    </div>
  );
}

function PathRoom({ repoId, repoName }: { repoId: string; repoName: string }) {
  const entry = usePlan((s) => s.byRepo[repoId]);
  const runs = useRuns((s) => s.runs[repoId]) ?? NONE;
  const seq = useRuns((s) => s.seq[repoId] ?? null);
  const shell = useAccess((s) => s.repos[repoId]?.shell === true);
  const write = useAccess((s) => s.repos[repoId]?.write === true);
  const picked = useLaunchUi((s) => s.sel[repoId]);
  const tab = useLaunchUi((s) => s.tab[repoId]) ?? 'plan';
  const files = useRepoFiles(repoId);
  const helper = useHelper();
  const [over, setOver] = useState(false);
  const [thinking, setThinking] = useState<string | null>(null);
  const plan = entry?.plan ?? null;
  const views = useMemo(
    () => (plan ? deriveSteps(plan.steps, runs, { shell, write }) : []),
    [plan, runs, shell, write],
  );
  const running = views.some((v) => v.state === 'running') || seq !== null;
  const now = useNow(true, running ? 1000 : 20_000);
  const open = firstOpen(views);
  const sel = Math.min(views.length, Math.max(1, picked ?? open?.n ?? 1));
  const cur = views[sel - 1];
  const label = runLabel(views);
  const strip = stripOf(views, runs);
  const last = lastRunAt(runs);
  const ask: StepAsk = {
    repoId,
    repoName,
    views,
    n: sel,
    files,
    ready: helper.kind === 'ready',
  };
  const stepRuns = useMemo(
    () => runs.filter((r) => r.stepId === cur?.step.id),
    [runs, cur?.step.id],
  );

  const act = async (id: ActId) => {
    setThinking(id);
    try {
      await actOnStep(ask, id);
    } finally {
      setThinking(null);
    }
  };

  return (
    <div className="lp-path" data-testid="launch-path">
      <div className="lp-scroll">
        <div className="lp-head">
          <div className="lp-head-text">
            <h1 className="lp-h1" data-testid="launch-title">
              Launch {repoName}
            </h1>
            <p className="lp-lead">
              Six steps from a fresh clone to a running app. Each step says what it does and runs on
              its own. The assistant stands next to every step.
            </p>
          </div>
          <div className="lp-counts">
            <span className="lp-count" data-testid="launch-count-pass">
              <span>Steps that pass</span>
              <b>
                {passed(views)} of {views.length || 6}
              </b>
            </span>
            <span className="lp-count" data-testid="launch-count-last">
              <span>Last run</span>
              <b>{last === null ? 'None yet' : ago(now, last)}</b>
            </span>
          </div>
          <div className="lp-head-acts">
            <ViewSwitch />
            <button
              type="button"
              className="lp-btn"
              onClick={() => useGustoView.getState().openCloud()}
              data-testid="launch-local-cloud"
            >
              <Glyph name="container" size={14} />
              Local cloud
            </button>
            <button
              type="button"
              className="lp-btn"
              disabled={!plan}
              onClick={() => setOver(true)}
              data-testid="launch-start-over"
            >
              Start over
            </button>
            {seq ? (
              <button
                type="button"
                className="lp-btn is-primary"
                onClick={() => stopRuns(repoId)}
                data-testid="launch-stop-all"
              >
                <Glyph name="stop" size={14} />
                Stop
              </button>
            ) : (
              <Metal surface="var(--hue-fill)" ink="var(--hue-ink)">
                <button
                  type="button"
                  className="lp-btn is-primary"
                  disabled={!plan}
                  onClick={() => void runFrom(repoId, label.from)}
                  data-testid="launch-run-from"
                >
                  {label.label}
                </button>
              </Metal>
            )}
          </div>
        </div>

        {!plan ? (
          <Skeleton
            error={entry?.phase === 'error' ? entry.error : null}
            old={entry?.old === true}
            onRetry={() => void loadPlan(repoId)}
          />
        ) : (
          <>
            <StepThread
              views={views}
              links={links(views)}
              sel={sel}
              onPick={(n) => focusStep(repoId, n, 'plan')}
            />
            {cur ? (
              <div className="lp-work">
                <StepPanel
                  v={cur}
                  tab={tab}
                  onTab={(t) => showTab(repoId, t)}
                  runs={stepRuns}
                  files={files}
                  now={now}
                  seqBusy={seq !== null}
                  onRun={() => void runOne(repoId, sel)}
                  onStop={() => stopRuns(repoId, cur.step.id)}
                  onOpenFile={(p, l) => openInCode(repoId, p, l)}
                  onOpenCloud={() => useGustoView.getState().openCloud()}
                  onWriteShip={() => void writeShipScript(repoId)}
                />
                <HelperCard
                  repoId={repoId}
                  where={whereOfStep(cur)}
                  title={`Assistant · step ${cur.n}`}
                  intro={introFor(cur)}
                  actions={actsFor(cur)}
                  busy={thinking}
                  onAct={(a) => void act(a.id as ActId)}
                  onAsk={(q) => void askStep(ask, q)}
                  onReview={(f) => review(repoId, 'assistant', f)}
                />
              </div>
            ) : null}
          </>
        )}
      </div>

      <section className="lp-strip" aria-label="The last run" data-testid="launch-strip">
        {strip ? (
          <>
            <b className="lp-strip-n">Run {strip.n}</b>
            <span className="lp-strip-text" data-testid="launch-strip-text">
              {strip.text}
            </span>
            <span className="lp-strip-bar" aria-hidden>
              {strip.segments.map((s, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: one segment for each step
                <i key={i} className={`is-${s}`} />
              ))}
            </span>
            <button
              type="button"
              className="lp-btn"
              onClick={() => focusStep(repoId, strip.open, 'logs')}
              data-testid="launch-open-log"
            >
              Open the log
            </button>
          </>
        ) : (
          <span className="lp-strip-text" data-testid="launch-strip-text">
            No run yet. Run all steps to see the whole path here.
          </span>
        )}
      </section>
      {over ? (
        <StartOverSheet
          onNo={() => setOver(false)}
          onYes={() => {
            setOver(false);
            void startOver(repoId);
          }}
        />
      ) : null}
    </div>
  );
}

/** Step 5 of the plan, for the local cloud (its number and name). */
function cloudStep(repoId: string): { n: number; name: string } {
  const steps = usePlan.getState().byRepo[repoId]?.plan?.steps ?? [];
  const i = steps.findIndex((s) => s.id === 'run');
  return i >= 0
    ? { n: i + 1, name: steps[i]?.name ?? 'Run locally' }
    : { n: 5, name: 'Run locally' };
}

function LaunchBody({ repoId, repoName }: { repoId: string; repoName: string }) {
  const cloud = useGustoView((s) => s.cloud);
  const helper = useHelper();
  const files = useRepoFiles(repoId);
  const entry = usePlan((s) => s.byRepo[repoId]);
  const runs = useRuns((s) => s.runs[repoId]) ?? NONE;
  const shell = useAccess((s) => s.repos[repoId]?.shell === true);
  const write = useAccess((s) => s.repos[repoId]?.write === true);
  const [thinking, setThinking] = useState<string | null>(null);

  useEffect(() => {
    loadRuns(repoId);
    void loadPlan(repoId, usePlan.getState().byRepo[repoId]?.plan != null);
  }, [repoId]);
  // The plan follows the files of the repo, and waits while a step runs.
  useEffect(() => planFollowsFiles((id) => runsBusy(id)), []);
  // A reconnection reads the plan again.
  useEffect(() => {
    const t = window.setInterval(() => {
      const e = usePlan.getState().byRepo[repoId];
      if (e?.phase === 'error' && !e.old) void loadPlan(repoId);
    }, 5000);
    return () => window.clearInterval(t);
  }, [repoId]);

  const plan = entry?.plan ?? null;
  const views = useMemo(
    () => (plan ? deriveSteps(plan.steps, runs, { shell, write }) : []),
    [plan, runs, shell, write],
  );
  const where = cloudStep(repoId);
  const ask: StepAsk = {
    repoId,
    repoName,
    views,
    n: where.n,
    files,
    ready: helper.kind === 'ready',
  };
  return (
    <div className="lp" data-testid="launch-room">
      {cloud ? (
        <div className="lp-scroll">
          <CloudRoom
            repoId={repoId}
            stepNumber={where.n}
            stepName={where.name}
            busy={thinking}
            onAct={(id, c) => {
              setThinking(id);
              void actOnCloud(ask, id, c).finally(() => setThinking(null));
            }}
            onAsk={(q) => void askCloud(ask, q)}
            onReview={(f) => review(repoId, 'cloud', f)}
            onOpenStep={() => {
              focusStep(repoId, where.n, 'plan');
              useGustoView.getState().setView('launch');
            }}
          />
        </div>
      ) : (
        <PathRoom repoId={repoId} repoName={repoName} />
      )}
      <PreviewSheet />
    </div>
  );
}

/** The launch path in the frame of Threadwork, with the side view and the assistant at their places. */
function LaunchFrame({ def, repoId, access, islands }: LayoutProps) {
  const grid = useRef<HTMLDivElement | null>(null);
  const repoName = islands.find((i) => i.repoId === repoId)?.name ?? 'repo';
  const side = useSidePane(
    <SideFrame>
      <SideView def={def} repoId={repoId} islands={islands} access={access} />
    </SideFrame>,
  );
  return (
    <Docking ide={def.id} panes={{ side }}>
      <TwFrame
        hue="gusto"
        testId="moss-gusto"
        className="tw-code lp-frame"
        bodyClassName="tw-code-body"
      >
        <CodeGrid ide={def.id} grid={grid}>
          <LaunchBody repoId={repoId} repoName={repoName} />
        </CodeGrid>
      </TwFrame>
    </Docking>
  );
}

/**
 * Where Moss mounts Gusto: the launch path, or the code view that `code` holds
 * (the workbench of Gusto, unchanged).
 */
export function GustoRoom({ code, ...room }: LayoutProps & { code: ReactNode }) {
  const view = useGustoView((s) => s.view);
  useCodeFollow(view === 'launch');
  if (view === 'code')
    return (
      <>
        {code}
        <ViewSwitch floating />
      </>
    );
  return <LaunchFrame {...room} />;
}
