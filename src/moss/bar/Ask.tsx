/**
 * The question sheet. A feature that needs a consent of the repo asks here, once, at the moment it
 * needs the right ("Let Moss run commands in orders-service?"). The sheet drops from the top bar,
 * as on any Mac app. It replaces the consent bars and the switches that Moss showed in its pages.
 *
 * - "Allow for this repo" goes on to the native dialog of the engine, which still asks after the
 *   sheet. "Not now" and Escape close the sheet and change nothing.
 * - The focus stays in the sheet while it shows, and goes back to where it was when it closes.
 *   "Not now" has the focus first, so a stray Return never gives a right.
 * - The sheet says where to take the consent back.
 */

import { useEffect, useId, useRef } from 'react';
import { type AccessQuestion, type AccessScope, answerAsk, useAsk } from '../../kernel/access.ts';
import { useWorld } from '../../kernel/world.ts';
import { Orb } from '../../ui/fx/index.ts';
import { useDialogFocus } from '../focus.ts';

const WORDS: Record<
  AccessScope,
  { title: (repo: string) => string; why: string; rule: string; wait: string }
> = {
  write: {
    title: (repo) => `Let Moss change files in ${repo}?`,
    why: 'Moss opens each repo read only.',
    rule: 'Each change goes into the audit log, and stays in this folder.',
    wait: 'Waiting for the dialog of your Mac…',
  },
  shell: {
    title: (repo) => `Let Moss run commands in ${repo}?`,
    why: 'A terminal, a run or a test starts commands.',
    rule: 'Commands run as you, in this folder only.',
    wait: 'Waiting for the dialog of your Mac…',
  },
};

export function AskSheet() {
  const q = useAsk((s) => s.queue[0] ?? null);
  const name = useWorld((s) => s.islands.find((i) => i.repoId === q?.repoId)?.name ?? 'this repo');
  if (!q) return null;
  return <Sheet key={`${q.repoId}:${q.scope}`} q={q} repo={name} />;
}

function Sheet({ q, repo }: { q: AccessQuestion; repo: string }) {
  const box = useRef<HTMLDivElement | null>(null);
  const notNow = useRef<HTMLButtonElement | null>(null);
  const title = useId();
  const text = useId();
  const words = WORDS[q.scope];
  useDialogFocus(box, notNow);

  // Escape closes the sheet, wherever the focus is: it is the question of the window.
  useEffect(() => {
    if (q.waiting) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      answerAsk(q.repoId, q.scope, false);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [q.repoId, q.scope, q.waiting]);

  return (
    <div className="moss-ask-layer" data-testid="moss-ask-layer">
      <div className="moss-ask-scrim" aria-hidden />
      <div
        ref={box}
        className="moss-ask"
        role="dialog"
        aria-modal="true"
        aria-labelledby={title}
        aria-describedby={text}
        data-scope={q.scope}
        data-testid="moss-ask"
      >
        <h2 id={title}>{words.title(repo)}</h2>
        <p id={text}>
          {q.why ?? words.why} {words.rule}
        </p>
        <p className="moss-ask-back">You can take it back in Settings › This repo.</p>
        <div className="moss-ask-actions">
          <button
            ref={notNow}
            type="button"
            className="moss-btn"
            disabled={q.waiting}
            onClick={() => answerAsk(q.repoId, q.scope, false)}
            data-testid="ask-not-now"
          >
            Not now
          </button>
          <button
            type="button"
            className="moss-btn is-primary"
            disabled={q.waiting}
            onClick={() => answerAsk(q.repoId, q.scope, true)}
            data-testid={`ask-allow-${q.scope}`}
          >
            {q.waiting ? <Orb activity="signin" size={20} /> : null}
            {q.waiting ? 'Waiting for the dialog…' : 'Allow for this repo'}
          </button>
        </div>
        {q.waiting ? (
          <p className="moss-ask-wait" role="status">
            {words.wait}
          </p>
        ) : null}
      </div>
    </div>
  );
}
