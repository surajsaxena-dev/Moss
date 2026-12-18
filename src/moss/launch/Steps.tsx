/**
 * The steps of the launch path: six cards in the order of the path, read left to right, that
 * wrap to the width of the room (six in a row, three, two or one). A short line joins each step to
 * the next one in a row and says the state of the way there: solid after a step that passed, red
 * after a failure, light moving into a step that runs, dashed while it waits. Under them, the
 * local cloud that Run locally uses.
 *
 * Each card says its state in words next to its color, runs on its own, and asks the assistant:
 * its main action and Ask open the assistant pane with the step attached. A badge on the card
 * follows the last question of the step (answering, waiting for you, changes to review).
 */
import { type KeyboardEvent, useRef, useState } from 'react';
import { Beam, Orb } from '../../ui/fx/index.ts';
import { Glyph } from '../../ui/icons.tsx';
import { bubbleFrom } from '../ai/bubble.ts';
import { actOnStep, askAboutStep, review, type StepAsk, whereOfStep } from './actions.ts';
import { type ActId, actsFor } from './acts.ts';
import { cardState, frontOf, providerDef, statusOf, useCloud } from './cloud.ts';
import { answerOf, askedKey, openLaunchInPanel, useAskedOf, useWhere } from './helper.ts';
import { ago, type StepView, stateWords, type Wire, wireOf } from './model.ts';
import { secs } from './phases.ts';
import { cannotRun } from './runs.ts';

const WIRE_WORDS: Record<Wire, string> = {
  pass: 'passed',
  run: 'running',
  fail: 'blocked',
  wait: 'waiting',
};

// ---- the badge of the assistant on a node -------------------------------------------------------------

function AssistBadge({ repoId, where }: { repoId: string; where: string }) {
  const list = useAskedOf(askedKey(repoId, where));
  const last = list[list.length - 1];
  if (!last) return null;
  return <AssistBadgeOf repoId={repoId} asked={last} />;
}

function AssistBadgeOf({
  repoId,
  asked,
}: {
  repoId: string;
  asked: NonNullable<ReturnType<typeof useAskedOf>[number]>;
}) {
  const { turn, queued } = useWhere(asked);
  const a = answerOf(turn);
  // A reply with file blocks (an assistant with no file tools) is reviewed in the preview sheet.
  const blocks = a && !a.running ? a.files : [];
  const [tone, words] = asked.problem
    ? (['bad', 'Assistant could not answer'] as const)
    : queued
      ? (['wait', 'Assistant · in line'] as const)
      : !a
        ? (['run', 'Assistant · starting'] as const)
        : a.waiting
          ? (['need', 'Assistant waits for you'] as const)
          : a.changes > 0
            ? (['need', `Review ${a.changes} ${a.changes === 1 ? 'change' : 'changes'}`] as const)
            : blocks.length > 0
              ? ([
                  'need',
                  `Review ${blocks.length} ${blocks.length === 1 ? 'file' : 'files'}`,
                ] as const)
              : a.running
                ? (['run', 'Assistant · answering'] as const)
                : a.error
                  ? (['dim', 'Assistant · stopped'] as const)
                  : (['ok', `${asked.label} · answered`] as const);
  return (
    <button
      type="button"
      className={`lp-cbadge is-${tone}`}
      title={
        blocks.length > 0 && a?.changes === 0
          ? 'Review the files of the answer before Moss writes them'
          : 'Open the answer in the assistant pane'
      }
      onClick={(e) => {
        const from = e.currentTarget;
        if (blocks.length > 0 && a?.changes === 0 && !a.waiting)
          return review(repoId, 'assistant', blocks);
        void openLaunchInPanel(repoId).then(() => bubbleFrom(from));
      }}
      data-testid="launch-node-badge"
    >
      <i className="lp-cbadge-dot" aria-hidden />
      <span className="lp-cbadge-text">{words}</span>
    </button>
  );
}

// ---- a node ------------------------------------------------------------------------------------------

function StepNode({
  v,
  sel,
  now,
  ask,
  seqBusy,
  onPick,
  onRun,
  onStop,
}: {
  v: StepView;
  sel: boolean;
  now: number;
  ask: StepAsk;
  seqBusy: boolean;
  onPick: () => void;
  onRun: () => void;
  onStop: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const running = v.state === 'running';
  // The run goes on: a step that runs, or the app that Run locally started and that listens.
  const live = v.run?.state === 'running';
  const primary = actsFor(v).find((a) => a.primary);
  const refusal = cannotRun(v.step);
  const run = v.run;
  const meta = run
    ? `${live ? 'Started' : 'Ran'} ${ago(now, run.at).toLowerCase()}${run.ms !== null ? ` · ${secs(run.ms)}` : ''}`
    : 'Not run yet';
  const nodeAsk: StepAsk = { ...ask, n: v.n };
  const act = (id: ActId, from: Element) => {
    setBusy(true);
    void actOnStep(nodeAsk, id, from).finally(() => setBusy(false));
  };
  return (
    <div className={`lp-cnode is-${v.state}${sel ? ' is-sel' : ''}`} data-state={v.state}>
      <Beam active={running} hue="gusto" size="md" radius={16} inset={1} />
      <AssistBadge repoId={ask.repoId} where={whereOfStep(v)} />
      <button
        type="button"
        className="lp-cnode-head"
        aria-label={`Step ${v.n}, ${v.step.name}: ${v.status}`}
        aria-current={sel ? 'step' : undefined}
        tabIndex={sel ? 0 : -1}
        data-step={v.n}
        data-testid={`launch-step-${v.n}`}
        onClick={onPick}
      >
        <span className={`lp-cring is-${v.state}`} aria-hidden>
          {v.n}
        </span>
        <span className="lp-cnode-name">{v.step.name}</span>
        <span className={`lp-cword is-${v.state}`} aria-hidden>
          {stateWords(v.state)}
        </span>
      </button>
      <p
        className={`lp-cnode-status is-${v.state}`}
        data-testid={`launch-status-${v.n}`}
        data-state={v.state}
      >
        <i aria-hidden />
        <span>{v.status}</span>
      </p>
      <code className="lp-cnode-cmd" title={v.step.command ?? undefined}>
        {v.step.command ?? 'Moss does this step itself'}
      </code>
      <p className="lp-cnode-meta">{meta}</p>
      <div className="lp-cnode-acts">
        {live ? (
          <button
            type="button"
            className="lp-cbtn"
            onClick={onStop}
            aria-label={`Stop step ${v.n}`}
            title="Stop"
            data-testid={`launch-node-stop-${v.n}`}
          >
            <Glyph name="stop" size={13} />
          </button>
        ) : (
          <button
            type="button"
            className="lp-cbtn"
            disabled={refusal !== null || seqBusy}
            onClick={onRun}
            aria-label={`Run step ${v.n}`}
            title={refusal ?? (seqBusy ? 'A run goes on.' : 'Run this step')}
            data-testid={`launch-node-run-${v.n}`}
          >
            <Glyph name="play" size={13} />
          </button>
        )}
        {primary ? (
          <button
            type="button"
            className={`lp-cbtn is-wide${primary.id === 'fix' ? ' is-fix' : ''}`}
            disabled={busy}
            onClick={(e) => act(primary.id, e.currentTarget)}
            data-testid={`launch-node-act-${v.n}`}
            data-act={primary.id}
          >
            {busy ? <Orb activity="thinking" size={20} /> : <Glyph name="sparkle" size={13} />}
            <span className="lp-cbtn-text">{primary.name}</span>
          </button>
        ) : null}
        <button
          type="button"
          className="lp-cbtn is-ask"
          onClick={(e) => askAboutStep(nodeAsk, e.currentTarget)}
          aria-label={`Ask about step ${v.n}`}
          title="Ask the assistant about this step"
          data-testid={`launch-node-ask-${v.n}`}
        >
          Ask
        </button>
      </div>
    </div>
  );
}

/** The local cloud that Run locally uses: the emulator in front, its port and its state. */
function CloudRow({
  repoId,
  stepN,
  onOpen,
  onDeploy,
}: {
  repoId: string;
  stepN: number;
  onOpen: () => void;
  onDeploy: () => void;
}) {
  const front = useCloud((s) => s.front[repoId]) ?? frontOf(repoId);
  const entry = useCloud((s) => s.byRepo[repoId]);
  const deploying = useCloud((s) => s.deploy[repoId]?.busy === true);
  const def = providerDef(front);
  const state = cardState(statusOf(entry, front), entry?.busy[front]);
  const tone =
    state === 'Running'
      ? 'pass'
      : state === 'Starting' || state === 'Stopping' || deploying
        ? 'running'
        : 'wait';
  return (
    <section
      className={`lp-cloudrow is-${tone}`}
      aria-label="The local cloud"
      data-testid="launch-cloud-node"
      data-state={state}
    >
      <span className="lp-cloudrow-ic" aria-hidden>
        <Glyph name="container" size={15} />
      </span>
      <span className="lp-cloudrow-text">
        <b>Local cloud</b>
        <span>
          Step {stepN} uses {def.emulator} on port {def.port}
        </span>
      </span>
      <span className={`lp-cword is-${tone}`}>{deploying ? 'Deploying' : state}</span>
      <span className="lp-cloudrow-acts">
        <button type="button" className="lp-cbtn" onClick={onOpen} data-testid="launch-cloud-open">
          Open
        </button>
        {state === 'Running' ? null : (
          <button
            type="button"
            className="lp-cbtn is-wide"
            disabled={deploying || state === 'Starting'}
            onClick={onDeploy}
            data-testid="launch-cloud-deploy"
          >
            <Glyph name="play" size={13} />
            <span className="lp-cbtn-text">Deploy locally</span>
          </button>
        )}
      </span>
    </section>
  );
}

// ---- the steps ---------------------------------------------------------------------------------------

export function LaunchSteps({
  views,
  sel,
  now,
  ask,
  seqBusy,
  onPick,
  onRun,
  onStop,
  onOpenCloud,
  onDeployCloud,
}: {
  views: readonly StepView[];
  sel: number;
  now: number;
  ask: StepAsk;
  seqBusy: boolean;
  onPick: (n: number) => void;
  onRun: (n: number) => void;
  onStop: (stepId: string) => void;
  onOpenCloud: () => void;
  onDeployCloud: () => void;
}) {
  const list = useRef<HTMLOListElement | null>(null);
  const run = views.find((v) => v.step.id === 'run');

  // The arrow keys move between the steps in the order of the path, as in a row of tabs.
  const onKey = (e: KeyboardEvent<HTMLOListElement>) => {
    if (!(e.target as Element).matches('.lp-cnode-head')) return;
    const to =
      e.key === 'ArrowRight' || e.key === 'ArrowDown'
        ? Math.min(views.length, sel + 1)
        : e.key === 'ArrowLeft' || e.key === 'ArrowUp'
          ? Math.max(1, sel - 1)
          : e.key === 'Home'
            ? 1
            : e.key === 'End'
              ? views.length
              : null;
    if (to === null) return;
    e.preventDefault();
    onPick(to);
    window.setTimeout(
      () => list.current?.querySelector<HTMLElement>(`[data-step="${to}"]`)?.focus(),
      0,
    );
  };

  return (
    <section className="lp-flow" aria-label="The launch path" data-testid="launch-thread">
      <ol ref={list} className="lp-flow-list" aria-label="The steps" onKeyDown={onKey}>
        {views.map((v, i) => {
          const prev = views[i - 1];
          const wire = prev ? wireOf(prev, v) : null;
          return (
            <li key={v.step.id} className="lp-flow-item">
              {wire ? (
                <span className={`lp-joint is-${wire}`} data-wire={WIRE_WORDS[wire]} aria-hidden>
                  <i className="lp-joint-line" />
                </span>
              ) : null}
              <StepNode
                v={v}
                sel={sel === v.n}
                now={now}
                ask={ask}
                seqBusy={seqBusy}
                onPick={() => onPick(v.n)}
                onRun={() => onRun(v.n)}
                onStop={() => onStop(v.step.id)}
              />
            </li>
          );
        })}
      </ol>
      {run ? (
        <CloudRow repoId={ask.repoId} stepN={run.n} onOpen={onOpenCloud} onDeploy={onDeployCloud} />
      ) : null}
    </section>
  );
}
