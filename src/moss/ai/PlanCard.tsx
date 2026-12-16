/**
 * After a plan: the card with its steps, and "Start in Ask" or "Start in Keep". Nothing changed
 * while it was a plan. Keep asks for the consent "write" once, in Moss's own sheet.
 */
import { useState } from 'react';
import { modelOf } from './levels.ts';
import { PROVIDER_NAME, type Thread, type Turn } from './model.ts';
import { MODE_INFO } from './modes.ts';
import { Glint, PathIcon } from './parts.tsx';
import { planSteps, planTitle } from './plan.ts';
import { startPlan, useAi } from './store.ts';

export function PlanCard({ thread, turn }: { thread: Thread; turn: Turn }) {
  const s = thread.session;
  const info = useAi((st) => st.providers?.find((p) => p.id === s.provider));
  const [busy, setBusy] = useState<'ask' | 'keep' | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const steps = planSteps(turn.plan ?? '');
  const model = modelOf(info?.models ?? [], s.model)?.name ?? 'Default model';
  const changed = turn.changes.length;
  const start = async (mode: 'ask' | 'keep') => {
    setBusy(mode);
    setNote(null);
    const r = await startPlan(s.id, mode);
    setBusy(null);
    if (!r.ok) setNote(r.message);
  };
  return (
    <section className="ai-plan" aria-label={planTitle(steps.length)} data-testid="ai-plan">
      <header>
        <span className="ai-mi" aria-hidden>
          <PathIcon d={MODE_INFO.plan.icon} />
        </span>
        <div>
          <strong>{planTitle(steps.length)}</strong>
          <small>
            {PROVIDER_NAME[s.provider]} · {model} ·{' '}
            {changed === 0 ? 'nothing changed yet' : `${changed} change${changed === 1 ? '' : 's'}`}
          </small>
        </div>
      </header>
      {steps.length > 0 ? (
        <ol>
          {steps.map((step, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the steps of one fixed plan.
            <li key={i}>{step}</li>
          ))}
        </ol>
      ) : null}
      <div className="ai-row2">
        <Glint
          tone="p"
          disabled={busy !== null}
          data-testid="ai-plan-ask"
          onClick={() => void start('ask')}
        >
          Start in Ask
        </Glint>
        <Glint
          disabled={busy !== null}
          data-testid="ai-plan-keep"
          onClick={() => void start('keep')}
        >
          Start in Keep
        </Glint>
      </div>
      {note ? (
        <p className="ai-note is-warn" role="status">
          {note}
        </p>
      ) : null}
    </section>
  );
}
