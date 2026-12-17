/**
 * Settings › Assistants: the assistants on this Mac with their accounts,
 * and Assistant usage: today and the last 14 days, from the ledger of the
 * kernel (assist.ledger). A cost shows only when a program reports one.
 */
import { useEffect, useState } from 'react';
import { Accounts } from './Accounts.tsx';
import * as k from './kernel.ts';
import {
  type DayTotal,
  fmtTokens,
  fmtUsd,
  PROVIDER_NAME,
  PROVIDERS,
  type ProviderId,
  todayKey,
  usageView,
} from './model.ts';
import { OwnAssistants } from './Own.tsx';
import { ensureModels, listen, loadProviders, useAi } from './store.ts';

export function AssistantSettings({ repoId }: { repoId: string | null }) {
  const [days, setDays] = useState<DayTotal[] | null>(null);
  const [profile, setProfile] = useState<string | null>(null);
  const [shown, setShown] = useState<ProviderId>('claude');
  const providers = useAi((s) => s.providers);
  useEffect(() => {
    listen();
    void loadProviders().then(ensureModels);
    void k
      .ledger(14)
      .then((r) => setDays(r.days as DayTotal[]))
      .catch(() => setDays([]));
  }, []);
  const profiles = [...new Set((days ?? []).map((d) => d.profileId))];
  const v = usageView(days ?? [], todayKey(), 14, profile);
  const top = Math.max(1, ...v.days.map((d) => d.input + d.cached + d.output));
  // The name of a model from the list of its assistant, else its id.
  const modelName = (provider: ProviderId, model: string | null) =>
    !model || model === 'default'
      ? `${PROVIDER_NAME[provider]}, usual model`
      : (providers?.find((p) => p.id === provider)?.models.find((x) => x.value === model)?.name ??
        model);
  const scale = (n: number) => `${Math.round((n / top) * 72)}px`;
  return (
    <section
      className="mset-group ai-scope ai-settings"
      aria-labelledby="ai-usage-cap"
      data-hue={shown}
    >
      <div className="mset-capline">
        <h2 id="ai-usage-cap" className="tw-cap">
          Assistants
        </h2>
      </div>
      <div className="ai-set-cols">
        <div className="ai-set-card">
          <div className="ai-segs" role="tablist" aria-label="Assistant">
            {PROVIDERS.map((p) => (
              <button
                type="button"
                key={p}
                role="tab"
                aria-selected={shown === p}
                className={shown === p ? 'is-on' : ''}
                onClick={() => setShown(p)}
              >
                {PROVIDER_NAME[p]}
                {p !== 'own' && providers?.find((x) => x.id === p)?.installed === false ? (
                  <span className="ai-cnt2 is-z">missing</span>
                ) : null}
              </button>
            ))}
          </div>
          {shown === 'own' ? (
            <OwnAssistants repoId={repoId} />
          ) : repoId ? (
            <Accounts repoId={repoId} provider={shown} />
          ) : (
            <p className="ai-note">
              Open a repo to sign in: the sign-in runs in a terminal of that repo.
            </p>
          )}
        </div>
        <div className="ai-set-card" data-testid="ai-usage">
          <div className="ai-head-row">
            <h3 className="ai-h2">Assistant usage</h3>
            {profiles.length > 1 ? (
              <div className="ai-segs is-small" role="tablist" aria-label="Profile">
                {[null, ...profiles].map((p) => (
                  <button
                    type="button"
                    key={p ?? 'all'}
                    role="tab"
                    aria-selected={profile === p}
                    className={profile === p ? 'is-on' : ''}
                    onClick={() => setProfile(p)}
                  >
                    {p === null ? 'All' : p === 'default' ? 'Personal' : p}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
          <div className="ai-tiles">
            <div className="ai-tile">
              <small>Today, as reported</small>
              <strong>{v.today.costUsd === null ? '—' : `≈ ${fmtUsd(v.today.costUsd)}`}</strong>
              <em>{v.today.costUsd === null ? 'No cost reported' : 'if billed by the token'}</em>
            </div>
            <div className="ai-tile">
              <small>Tokens today</small>
              <strong>{fmtTokens(v.today.tokens)}</strong>
              <em>{v.today.cachedShare}% cached</em>
            </div>
            <div className="ai-tile">
              <small>Runs today</small>
              <strong>{v.today.turns}</strong>
              <em>{v.byProvider.map((b) => PROVIDER_NAME[b.provider]).join(', ') || 'none'}</em>
            </div>
          </div>
          <h3 className="ai-sect">LAST 14 DAYS</h3>
          <div
            className="ai-chart"
            role="img"
            aria-label={`Tokens for each of the last 14 days. Today: ${fmtTokens(v.today.tokens)}.`}
          >
            {v.days.map((d) => (
              <div
                key={d.date}
                title={`${d.date}: ${fmtTokens(d.input + d.cached + d.output)} tokens`}
              >
                <i className="k3" style={{ height: scale(d.output) }} />
                <i className="k1" style={{ height: scale(d.input) }} />
                <i className="k2" style={{ height: scale(d.cached) }} />
              </div>
            ))}
          </div>
          <div className="ai-rl">
            <span>
              <u className="k1" />
              Fresh
            </span>
            <span>
              <u className="k2" />
              Cached
            </span>
            <span>
              <u className="k3" />
              Output
            </span>
          </div>
          <h3 className="ai-sect">BY ASSISTANT TODAY</h3>
          {v.byProvider.length === 0 ? <p className="ai-note">No run today.</p> : null}
          {v.byProvider.map((b) => (
            <div className="ai-trow" key={b.provider}>
              <span>{PROVIDER_NAME[b.provider]}</span>
              <em>{fmtTokens(b.tokens)} tokens</em>
              <strong>{b.costUsd === null ? '—' : `≈ ${fmtUsd(b.costUsd)}`}</strong>
            </div>
          ))}
          {v.byModel.length > 0 ? (
            <>
              <h3 className="ai-sect">BY MODEL TODAY</h3>
              {v.byModel.map((m) => (
                <div className="ai-trow" key={`${m.provider}|${m.model ?? ''}`}>
                  <span>{modelName(m.provider, m.model)}</span>
                  <em>{fmtTokens(m.tokens)} tokens</em>
                  <strong>{m.costUsd === null ? '—' : `≈ ${fmtUsd(m.costUsd)}`}</strong>
                </div>
              ))}
            </>
          ) : null}
          <p className="ai-note">
            A plan limit shows only when the program reports it. An API key has no limit to show, so
            Moss shows your spend. A budget for each day is in the accounts of each assistant.
          </p>
        </div>
      </div>
    </section>
  );
}
