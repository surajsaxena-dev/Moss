/**
 * The status bar at the foot of the launch path: the last launch run (its steps as segments and
 * the way to its log), the steps that failed or need you, the app while it runs, the local cloud,
 * and what the launch assistant spent and saved. With no assistant it says so, and the steps go
 * on working without it.
 */
import { useEffect } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Glyph } from '../../ui/icons.tsx';
import { useAi } from '../ai/store.ts';
import { fmtUsdFine, priceOf, savingsOf } from '../ai/thrift.ts';
import { cardState, frontOf, providerDef, statusOf, useCloud } from './cloud.ts';
import {
  launchSessionId,
  openAssistant,
  openLaunchInPanel,
  restoreLaunch,
  useHelper,
} from './helper.ts';
import { ago, type RunRecord, type StepView, stripOf } from './model.ts';

const k = (n: number) =>
  n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`;

/** What the launch session spent and saved, from its turns. */
function useLaunchSpend(repoId: string) {
  const id = launchSessionId(repoId);
  return useAi(
    useShallow((s) => {
      const t = id ? s.threads[id] : undefined;
      if (!t) return null;
      const u = t.session.usage;
      const price = priceOf(t.session.provider, t.session.model);
      let cost = 0;
      let costKnown = false;
      let savedTokens = 0;
      let savedUsd = 0;
      for (const turn of t.turns) {
        if (turn.usage.costUsd !== null) {
          cost += turn.usage.costUsd;
          costKnown = true;
        }
        const sv = savingsOf(s.thrift[turn.id], turn.usage, price);
        if (!sv) continue;
        savedTokens += sv.ways.reduce((n, w) => n + w.tokens, 0);
        if (sv.usdBefore !== null && sv.usdAfter !== null) savedUsd += sv.usdBefore - sv.usdAfter;
      }
      return {
        tokens: u.inputTokens + u.cachedTokens + u.outputTokens,
        cost: costKnown ? cost : (u.costUsd ?? null),
        savedTokens,
        savedUsd,
        turns: t.turns.length,
        provider: t.session.provider,
      };
    }),
  );
}

export function LaunchStatus({
  repoId,
  views,
  runs,
  now,
  onOpenLog,
  onOpenCloud,
}: {
  repoId: string;
  views: readonly StepView[];
  runs: readonly RunRecord[];
  now: number;
  onOpenLog: (n: number) => void;
  onOpenCloud: () => void;
}) {
  const helper = useHelper();
  const spend = useLaunchSpend(repoId);
  const front = useCloud((s) => s.front[repoId]) ?? frontOf(repoId);
  const entry = useCloud((s) => s.byRepo[repoId]);
  const cloud = cardState(statusOf(entry, front), entry?.busy[front]);
  const strip = stripOf(views, runs);
  const failed = views.filter((v) => v.state === 'fail').length + (entry?.problem ? 1 : 0);
  const needs = views.filter((v) => v.state === 'needs').length;
  const up = views.find((v) => v.up && v.run);

  // The history of the launch session, for the numbers of the assistant.
  useEffect(() => {
    if (helper.kind === 'ready') void restoreLaunch(repoId);
  }, [repoId, helper.kind]);

  return (
    <footer className="lp-status">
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
              className="lp-sbtn"
              onClick={() => onOpenLog(strip.open)}
              data-testid="launch-open-log"
            >
              Open the log
            </button>
          </>
        ) : (
          <span
            className="lp-strip-text"
            title="Run all steps to see the whole path here."
            data-testid="launch-strip-text"
          >
            No run yet
          </span>
        )}
      </section>

      <span className="lp-status-sep" aria-hidden />
      <span className={`lp-sitem${failed > 0 ? ' is-bad' : ''}`} data-testid="launch-status-failed">
        <i aria-hidden />
        {failed} failed
      </span>
      <span className={`lp-sitem${needs > 0 ? ' is-need' : ''}`} data-testid="launch-status-needs">
        <i aria-hidden />
        {needs} {needs === 1 ? 'needs' : 'need'} you
      </span>
      {up?.run ? (
        <span className="lp-sitem is-ok" data-testid="launch-status-up">
          <i aria-hidden />
          App up {ago(now, up.run.at).replace(/ ago$/, '').toLowerCase()}
          {up.run.ports[0] ? ` · localhost:${up.run.ports[0]}` : ''}
        </span>
      ) : null}
      <button
        type="button"
        className={`lp-sitem is-btn${cloud === 'Running' ? ' is-ok' : ''}`}
        onClick={onOpenCloud}
        title={`${providerDef(front).emulator} · port ${providerDef(front).port}`}
        data-testid="launch-status-cloud"
      >
        <Glyph name="container" size={12} />
        Local cloud: {cloud.toLowerCase()}
      </button>

      <span className="lp-status-fill" />

      {helper.kind === 'unavailable' ? (
        <span className="lp-sitem is-warn" data-testid="launch-helper-off" title={helper.why}>
          <i aria-hidden />
          <span>The assistant is not available. The steps work without it.</span>
          <button type="button" className="lp-sbtn" onClick={() => openAssistant('accounts')}>
            Set up
          </button>
        </span>
      ) : helper.kind === 'checking' ? (
        <span className="lp-sitem">Looking for the assistant…</span>
      ) : (
        <button
          type="button"
          className="lp-sitem is-btn"
          onClick={() => void openLaunchInPanel(repoId)}
          title={
            spend
              ? `The launch session: ${spend.turns} ${spend.turns === 1 ? 'question' : 'questions'}, ${spend.tokens.toLocaleString()} tokens${spend.savedTokens > 0 ? `, ${spend.savedTokens.toLocaleString()} saved` : ''}`
              : 'Open the launch session in the assistant pane'
          }
          data-testid="launch-status-ai"
        >
          <Glyph name="sparkle" size={12} />
          <span>{helper.name}</span>
          {spend && spend.turns > 0 ? (
            <>
              <span className="lp-sdim">{k(spend.tokens)} tokens</span>
              {spend.cost !== null ? (
                <span className="lp-sdim">{fmtUsdFine(spend.cost)}</span>
              ) : null}
              {spend.savedTokens > 0 ? (
                <span className="lp-ssaved">
                  saved {k(spend.savedTokens)}
                  {spend.savedUsd > 0 ? ` · ${fmtUsdFine(spend.savedUsd)}` : ''}
                </span>
              ) : null}
            </>
          ) : (
            <span className="lp-sdim">ready</span>
          )}
        </button>
      )}
    </footer>
  );
}
