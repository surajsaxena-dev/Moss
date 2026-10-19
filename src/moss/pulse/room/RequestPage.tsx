/**
 * The page of one request in the room of Pulse. Its layout is a setting of
 * Moss (Settings → Pulse request): Capsule, Dialogue or Sentence. Esc closes
 * the cards of the page.
 */
import { useLayoutEffect } from 'react';
import { useMoss } from '../../moss.ts';
import type { RequestInfo } from '../repo.ts';
import { DialoguePage } from './Dialogue.tsx';
import { CapsulePage } from './Request.tsx';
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
  // Esc closes the cards of the page.
  useLayoutEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeCards(repoId, info.path);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [repoId, info.path]);
  if (layout === 'pr-dialogue') return <DialoguePage repoId={repoId} info={info} places={places} />;
  if (layout === 'pr-sentence') return <SentencePage repoId={repoId} info={info} places={places} />;
  return <CapsulePage repoId={repoId} info={info} places={places} />;
}
