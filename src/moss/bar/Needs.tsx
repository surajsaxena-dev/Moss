/**
 * The calm note in a view that needs a consent of the repo ("Terminals are off for this repo"), with
 * one button, "Allow…", that asks in the question sheet (Ask.tsx). It is not a bar of Moss's own: the
 * sheet asks, and the engine then asks in its own dialog. It has the test ids of the chip of before
 * (consent-write, allow-write, consent-shell, allow-shell).
 */
import { type AccessScope, allowAccess, useAccess } from '../../kernel/access.ts';
import { Glyph } from '../../ui/icons.tsx';

const WORDS: Record<AccessScope, string> = {
  write: 'This repo is read only.',
  shell: 'Terminals are off for this repo.',
};

export function NeedsConsent({
  repoId,
  scope,
  why,
  note,
}: {
  repoId: string;
  scope: AccessScope;
  /** The first line of the question: what needs the right. */
  why?: string;
  /** Other words than the usual ones, for example why a language server needs terminals. */
  note?: string;
}) {
  const asking = useAccess((s) => s.asking[repoId] ?? null);
  return (
    <div className="moss-needs" role="status" data-testid={`consent-${scope}`}>
      <Glyph name={scope === 'write' ? 'lock' : 'terminal'} size={14} />
      <span>{note ?? WORDS[scope]}</span>
      <button
        type="button"
        className="moss-btn"
        disabled={asking !== null}
        onClick={() => void allowAccess(repoId, scope, why)}
        data-testid={`allow-${scope}`}
      >
        Allow…
      </button>
    </div>
  );
}
