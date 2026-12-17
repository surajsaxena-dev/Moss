/**
 * The page of one request in the room of Pulse. Its layout is a setting of
 * Moss (Settings → Pulse request): Capsule, Dialogue or Sentence. Esc closes
 * the cards of the page, and then the page.
 */
import { useLayoutEffect } from 'react';
import { useMoss } from '../../moss.ts';
import type { RequestInfo } from '../repo.ts';
import { DialoguePage } from './Dialogue.tsx';
import { CapsulePage, closeRequest } from './Request.tsx';
import { SentencePage } from './Sentence.tsx';
import { closeCards } from './state.ts';

export function RequestPage({
  repoId,
  info,
  places,
}: {
  repoId: string;
  info: RequestInfo;
  places: string[];
}) {
  const layout = useMoss((s) => s.pulseLayout.request);
  // Esc closes the cards of the page. With none open it closes the page, but never from a field or a sheet.
  useLayoutEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || closeCards(repoId, info.path) || e.defaultPrevented) return;
      const t = e.target as HTMLElement | null;
      if (t !== document.body && !t?.closest('.pr-room')) return;
      if (t?.closest('input, textarea, select, [contenteditable], [role="dialog"]')) return;
      if (document.querySelector('.pr-room [role="dialog"], .pr-room .pr-front')) return;
      closeRequest();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [repoId, info.path]);
  if (layout === 'pr-dialogue') return <DialoguePage repoId={repoId} info={info} places={places} />;
  if (layout === 'pr-sentence') return <SentencePage repoId={repoId} info={info} places={places} />;
  return <CapsulePage repoId={repoId} info={info} places={places} />;
}
