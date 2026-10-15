/**
 * A change that Claude suggests for a file, from the Ask app of Rumi.
 *
 * The desktop opens Moss with the params repoId, path and "change" (JSON).
 * Moss puts the change into the file as an unsaved edit (moss/docs.ts,
 * applySuggestion), and then it opens the file in the IDE that fits it. You
 * review the change, then save it (Command-S) or undo it (Command-Z).
 */
import { useEffect } from 'react';
import { markApplied, openMoss, useParams, wasApplied } from './nav.ts';
import { toast } from './ui/toast.ts';

export interface Suggestion {
  path: string;
  isNew: boolean;
  edits: Array<{ old: string; new: string }>;
}

const MAX_EDITS = 200;

/** Read the JSON of a change. Null when it is not a good change. */
export function readSuggestion(text: string): Suggestion | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object') return null;
  const c = v as Record<string, unknown>;
  if (typeof c.path !== 'string' || !c.path || c.path.length > 4096) return null;
  if (c.path.startsWith('/') || c.path.split('/').includes('..')) return null;
  if (typeof c.isNew !== 'boolean') return null;
  if (!Array.isArray(c.edits) || c.edits.length === 0 || c.edits.length > MAX_EDITS) return null;
  const edits: Suggestion['edits'] = [];
  for (const e of c.edits as unknown[]) {
    if (!e || typeof e !== 'object') return null;
    const { old, new: next } = e as Record<string, unknown>;
    if (typeof old !== 'string' || typeof next !== 'string') return null;
    edits.push({ old, new: next });
  }
  return { path: c.path, isNew: c.isNew, edits };
}

/** Put the change of the params into its file, once, when Moss is online. */
export function useSuggestions(online: boolean): void {
  const change = useParams((s) => s.change);
  useEffect(() => {
    if (!online || !change || wasApplied(change.key)) return;
    markApplied(change.key);
    useParams.setState({ change: null });
    const s = readSuggestion(change.text);
    if (!s) {
      toast('Moss could not read the change that Claude suggests.', { tone: 'error' });
      return;
    }
    // The editor loads with the IDEs (moss/docs.ts), not with the page.
    import('./moss/docs.ts')
      .then((docs) => docs.applySuggestion(change.repoId, s))
      .then(
        // The path brings the IDE that fits the file to the front, with the file in it.
        () => openMoss({ repoId: change.repoId, path: s.path }),
        (error: unknown) => toast((error as Error).message, { tone: 'error' }),
      );
  }, [change, online]);
}
