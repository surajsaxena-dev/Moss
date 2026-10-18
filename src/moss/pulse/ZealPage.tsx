/**
 * The request page in Zeal: Zeal shows notebooks, and a request that comes
 * to the front shows as its request page. The letters of the commands of the
 * cells (A, B, D D…) stay out of it: they would change a notebook that you
 * do not see.
 */
import { useEffect, useRef } from 'react';
import { Editor } from '../Editor.tsx';
import type { CodeTab } from '../store.ts';
import { RequestPage } from './Page.tsx';

export function ZealRequestPage({ tab }: { tab: CodeTab }) {
  const box = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const guard = (e: KeyboardEvent) => {
      if (!e.metaKey && !e.ctrlKey && !e.altKey) e.stopPropagation();
    };
    el.addEventListener('keydown', guard);
    return () => el.removeEventListener('keydown', guard);
  }, []);
  return (
    <div ref={box} className="pl-zeal-page" data-testid="zeal-request">
      <RequestPage tab={tab}>
        <Editor tab={tab} group={0} />
      </RequestPage>
    </div>
  );
}
