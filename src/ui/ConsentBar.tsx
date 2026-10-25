/**
 * The bar that asks for a consent of a repo: changes ("write") for the
 * editors, terminals ("shell") for terminals, kernels, debug and test runs.
 * A click starts the native dialog of Rumi.
 */
import { type AccessScope, allowAccess, useAccess } from '../kernel/access.ts';
import { Glyph } from './icons.tsx';

const TEXT: Record<AccessScope, { title: string; body: string; action: string }> = {
  write: {
    title: 'Read only',
    body: 'Moss mounts each repo read-only. Allow changes to edit files, use the language servers and make commits. Each change goes into the audit log.',
    action: 'Allow changes',
  },
  shell: {
    title: 'Terminals are off for this repo',
    body: 'A terminal runs any command as you. Moss hides the values of your vault secrets in its output. Allow terminals to open one.',
    action: 'Allow terminals',
  },
};

export function ConsentBar({
  repoId,
  scope,
  note,
  variant = 'bar',
}: {
  repoId: string;
  scope: AccessScope;
  /** A second line, for example why a language server needs terminals. */
  note?: string;
  /** "chip": one small pill (Moss); the long text is in its tooltip. */
  variant?: 'bar' | 'chip';
}) {
  const asking = useAccess((s) => s.asking[repoId] ?? null);
  const t = TEXT[scope];
  if (variant === 'chip') {
    return (
      <div
        className="rumi-consent-chip"
        role="status"
        title={note ?? t.body}
        data-testid={`consent-${scope}`}
      >
        <Glyph name={scope === 'write' ? 'lock' : 'terminal'} size={13} />
        <span>{scope === 'write' ? 'Read only' : 'Terminals off'}</span>
        <button
          type="button"
          disabled={asking !== null}
          onClick={() => void allowAccess(repoId, scope)}
          data-testid={`allow-${scope}`}
          aria-label={t.action}
        >
          {asking === scope ? 'Waiting…' : 'Allow'}
        </button>
      </div>
    );
  }
  return (
    <div
      className="rumi-consent-bar"
      role="status"
      title={note ?? t.body}
      data-testid={`consent-${scope}`}
    >
      <span className="rumi-consent-mark" aria-hidden>
        <Glyph name={scope === 'write' ? 'lock' : 'terminal'} size={15} />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-[13px] font-semibold">{t.title}</p>
        <p className="rumi-consent-body text-[12px] text-[color:var(--r-ink-muted)]">
          {note ?? t.body}
        </p>
      </div>
      <button
        type="button"
        className="rumi-button"
        disabled={asking !== null}
        onClick={() => void allowAccess(repoId, scope)}
        data-testid={`allow-${scope}`}
      >
        {asking === scope ? 'Waiting for the dialog…' : t.action}
      </button>
    </div>
  );
}
