/**
 * Drafts: Moss keeps its unsaved edits in the kernel of Rumi, encrypted
 * (drafts.*). A lock of Rumi removes the page of Moss and its memory. After
 * the unlock, Moss opens the files again with their unsaved edits
 * (restore.ts).
 *
 * - A change in a file or a notebook goes to its draft 2 seconds after the
 *   last change. A file with no unsaved change has no draft.
 * - A save, a reload or a close that drops the changes removes the draft.
 * - The calls of one file go one after another, so an old draft never comes
 *   after the remove that a save makes.
 * - A draft needs the consent "write" of the repo, as a save does.
 */
import { type KernelCallError, kernel } from '@rumi/app-sdk';
import { toast } from '../ui/toast.ts';

/** The time after the last change before the draft goes to the kernel. */
export const DRAFT_DELAY_MS = 2000;

/** What a draft holds now, or null when the file has no draft to keep. */
export interface DraftNow {
  text: string;
  /** The SHA-256 of the file on disk when the edit started, or null for a new file. */
  baseSha: string | null;
  dirty: boolean;
}

const timers = new Map<string, number>();
/** The files that have a draft in the kernel. */
const kept = new Set<string>();
/** The last call of each file: the next call waits for it. */
const queue = new Map<string, Promise<void>>();
let warned = false;

const keyOf = (repoId: string, path: string) => `${repoId}\u0000${path}`;

function enqueue(key: string, fn: () => Promise<void>): void {
  const next = (queue.get(key) ?? Promise.resolve()).then(fn, fn);
  queue.set(key, next);
  void next.finally(() => {
    if (queue.get(key) === next) queue.delete(key);
  });
}

/** Put the draft of a file, or remove it. `always`: remove it also when this page did not keep it. */
async function sync(
  repoId: string,
  path: string,
  now: DraftNow | null,
  always = false,
): Promise<void> {
  const key = keyOf(repoId, path);
  if (kernel.state !== 'online') return;
  if (!now?.dirty) {
    if (!always && !kept.has(key)) return;
    kept.delete(key);
    await kernel.call('drafts.drop', { repoId, path }).catch(() => {});
    return;
  }
  try {
    await kernel.call('drafts.put', { repoId, path, baseSha: now.baseSha, text: now.text });
    kept.add(key);
  } catch (error) {
    const e = error as KernelCallError;
    // Without the consent "write" the file is read-only: it has no edit to keep.
    if (e.code === 'E_LIMIT' && !warned) {
      warned = true;
      toast(`${e.message} Moss keeps no more unsaved edits after a lock.`, { tone: 'error' });
    }
  }
}

/** A file changed: its draft follows 2 seconds after the last change. */
export function scheduleDraft(repoId: string, path: string, read: () => DraftNow | null): void {
  const key = keyOf(repoId, path);
  window.clearTimeout(timers.get(key));
  timers.set(
    key,
    window.setTimeout(() => {
      timers.delete(key);
      enqueue(key, () => sync(repoId, path, read()));
    }, DRAFT_DELAY_MS),
  );
}

/** The changes of a file went away (a save, a reload, a close): its draft goes too. */
export function forgetDraft(repoId: string, path: string): void {
  const key = keyOf(repoId, path);
  window.clearTimeout(timers.get(key));
  timers.delete(key);
  enqueue(key, () => sync(repoId, path, null, true));
}

/** A draft that came back from the kernel: Moss knows that it has it. */
export function markKept(repoId: string, path: string): void {
  kept.add(keyOf(repoId, path));
}

/** For the tests: no timer, no file, no warning. */
export function resetDrafts(): void {
  for (const t of timers.values()) window.clearTimeout(t);
  timers.clear();
  kept.clear();
  queue.clear();
  warned = false;
}
