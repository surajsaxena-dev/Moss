/**
 * After a lock of Rumi (or a reload of the page), Moss opens its drafts
 * again: the files and the notebooks with their unsaved changes (drafts.ts).
 * It does this once for each page, when the IDEs load. It gives the number
 * of files that it opened again: then their project is open, not the start
 * screen.
 */
import { kernel } from '@engine';
import { openMoss } from '../nav.ts';
import { toast } from '../ui/toast.ts';
import { restoreDraft } from './docs.ts';
import { ownDraft, restoreNotebookDraft } from './notebook/docs.ts';

interface Draft {
  repoId: string;
  path: string;
  baseSha: string | null;
}

let restored = false;

const nameOf = (path: string) => path.split('/').pop() ?? path;

export async function restoreDrafts(): Promise<number> {
  if (restored) return 0;
  restored = true;
  let drafts: Draft[];
  try {
    drafts = (await kernel.call<{ drafts: Draft[] }>('drafts.list', {})).drafts;
  } catch {
    // An app with no group "write" has no drafts.
    return 0;
  }
  const back: Draft[] = [];
  for (const d of drafts) {
    try {
      const { text } = await kernel.call<{ text: string }>('drafts.get', {
        repoId: d.repoId,
        path: d.path,
      });
      const ok =
        d.path.toLowerCase().endsWith('.ipynb') || ownDraft(text)
          ? await restoreNotebookDraft(d.repoId, d.path, text, d.baseSha)
          : await restoreDraft(d.repoId, d.path, text, d.baseSha);
      if (ok) back.push(d);
    } catch {
      // The draft stays for the next time.
    }
  }
  const first = back[0];
  if (!first) return 0;
  toast(
    back.length === 1
      ? `Moss opened ${nameOf(first.path)} again, with your unsaved changes.`
      : `Moss opened ${back.length} files again, with your unsaved changes.`,
    { action: { label: 'Show', run: () => openMoss({ repoId: first.repoId, path: first.path }) } },
  );
  return back.length;
}
