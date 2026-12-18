/**
 * What Moss saved on one question: the trims of `thrift` and the cache reads that the program
 * reported, as the old and the new number side by side (the old one struck through). A model with
 * no known price shows tokens only. It shows nothing when nothing was saved.
 */
import { fmtTokens, type ProviderId, type Usage } from './model.ts';
import { Icon } from './parts.tsx';
import { useAi } from './store.ts';
import { fmtUsdFine, priceOf, savingsOf } from './thrift.ts';

export function Saved({
  turnId,
  usage,
  provider,
  model,
}: {
  turnId: string;
  usage: Usage;
  provider: ProviderId;
  model: string | null;
}) {
  const report = useAi((s) => s.thrift[turnId]);
  const sv = savingsOf(report, usage, priceOf(provider, model));
  if (!sv) return null;
  const trimmed = sv.promptBefore > sv.promptAfter;
  const cheaper = sv.usdBefore !== null && sv.usdAfter !== null && sv.usdBefore > sv.usdAfter;
  return (
    <section
      className="ai-saved"
      aria-label="What Moss saved on this question"
      data-testid="ai-saved"
    >
      <header>
        <Icon name="check" size={13} />
        <strong>Optimized</strong>
        {trimmed ? (
          <span>
            <span className="ai-sr">
              Prompt about {fmtTokens(sv.promptAfter)} tokens, down from{' '}
              {fmtTokens(sv.promptBefore)}
            </span>
            <span aria-hidden>
              <s>{fmtTokens(sv.promptBefore)}</s> <b>{fmtTokens(sv.promptAfter)}</b> tokens
            </span>
          </span>
        ) : null}
        {cheaper && sv.usdBefore !== null && sv.usdAfter !== null ? (
          <span>
            <span className="ai-sr">
              Cost about {fmtUsdFine(sv.usdAfter)}, down from {fmtUsdFine(sv.usdBefore)}
            </span>
            <span aria-hidden>
              <s>{fmtUsdFine(sv.usdBefore)}</s> <b>{fmtUsdFine(sv.usdAfter)}</b>
            </span>
          </span>
        ) : null}
      </header>
      <ul>
        {sv.ways.map((w) => (
          <li key={w.label}>
            <span>{w.label}</span>
            <em>
              {fmtTokens(w.tokens)} tokens
              {w.usd !== null && w.usd > 0 ? ` · −${fmtUsdFine(w.usd)}` : ''}
            </em>
          </li>
        ))}
      </ul>
    </section>
  );
}
