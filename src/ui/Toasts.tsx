/** The notes of Moss, inside its window. Each one goes away after a few seconds. */
import { dismiss, useToasts } from './toast.ts';

export function Toasts() {
  const toasts = useToasts((s) => s.toasts);
  if (toasts.length === 0) return null;
  return (
    <div className="rumi-toasts" aria-live="polite" data-testid="toasts">
      {toasts.map((t) => (
        <div
          key={t.id}
          className={`rumi-toast is-${t.tone}`}
          role={t.tone === 'error' ? 'alert' : 'status'}
        >
          <span
            className="size-1.5 shrink-0 rounded-full"
            style={{ background: t.tone === 'error' ? 'var(--r-rose)' : 'var(--r-aurora)' }}
          />
          <span className="min-w-0 truncate">{t.text}</span>
          {t.action ? (
            <button
              type="button"
              className="text-[color:var(--r-halo-ink-muted)] hover:text-halo-ink"
              onClick={() => {
                t.action?.run();
                dismiss(t.id);
              }}
            >
              {t.action.label}
            </button>
          ) : null}
        </div>
      ))}
    </div>
  );
}
