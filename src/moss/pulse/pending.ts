/**
 * "Changes to write": Pulse never changes a file of the repo from a result
 * or a script on its own. A check that you pick in an answer, a value that
 * a script saves (pulse.values.save), a try that you choose to use, and a
 * check that Assist proposes all wait here, each with its file and its lines.
 * You write them (all, or one by one) or drop them.
 *
 * - A change is a pure function of the text of its file (`make`), so it
 *   applies to the text the file has when you press Write.
 * - Each write checks the sha of the file: a file that changed on disk since
 *   Pulse read it stops the write with a plain message.
 * - Undo writes the texts before back.
 */
import { create } from 'zustand';
import { toast } from '../../ui/toast.ts';

export interface PendingChange {
  id: string;
  repoId: string;
  /** The file it changes (it may not exist yet: a new place file). */
  path: string;
  /** Where it comes from, in plain words. */
  from: string;
  /** The lines to show: "+" added, "-" removed, "=" a line around it. */
  lines: Array<['+' | '-' | '=', string]>;
  /** The new text of the file from its text now (an empty text for a new file). */
  make(text: string): string;
}

interface PendingStore {
  items: PendingChange[];
  /** A new change came: the pill of the room pops once. */
  n: number;
}

export const usePending = create<PendingStore>(() => ({ items: [], n: 0 }));

let id = 0;

export function propose(change: Omit<PendingChange, 'id'>): string {
  const full = { ...change, id: `pc${++id}` };
  usePending.setState((s) => ({ items: [...s.items, full], n: s.n + 1 }));
  return full.id;
}

export function drop(changeId: string): void {
  usePending.setState((s) => ({ items: s.items.filter((c) => c.id !== changeId) }));
}

export function pendingOf(
  repoId: string,
  s: PendingStore = usePending.getState(),
): PendingChange[] {
  return s.items.filter((c) => c.repoId === repoId);
}

/** Write changes to the repo (all of a repo, or the ones named). Returns the number written. */
export async function writeChanges(repoId: string, ids?: readonly string[]): Promise<number> {
  const items = pendingOf(repoId).filter((c) => !ids || ids.includes(c.id));
  if (items.length === 0) return 0;
  // The file work loads when you write (it brings the consent "write" of the repo).
  const { canWrite, readFile, reload, say, writeFile } = await import('./room/io.ts');
  if (!(await canWrite(repoId))) return 0;
  const byPath = new Map<string, PendingChange[]>();
  for (const c of items) byPath.set(c.path, [...(byPath.get(c.path) ?? []), c]);
  const before: Array<{ path: string; text: string | null; sha: string }> = [];
  let written = 0;
  try {
    for (const [path, list] of byPath) {
      const now = await readFile(repoId, path);
      let text = now?.text ?? '';
      for (const c of list) text = c.make(text);
      const sha = await writeFile(repoId, path, text, now ? now.sha || null : 'create');
      before.push({ path, text: now?.text ?? null, sha });
      written += list.length;
      usePending.setState((s) => ({ items: s.items.filter((c) => !list.includes(c)) }));
    }
  } catch (error) {
    toast(`${say(error)} The changes that were not written still wait.`, { tone: 'error' });
  }
  if (written === 0) return 0;
  await reload(repoId);
  toast(
    `Wrote ${written} ${written === 1 ? 'change' : 'changes'} to ${before.length} ${before.length === 1 ? 'file' : 'files'}.`,
    {
      action: {
        label: 'Undo',
        run: () =>
          void (async () => {
            try {
              for (const b of before) {
                if (b.text === null) continue;
                await writeFile(repoId, b.path, b.text, b.sha);
              }
              await reload(repoId);
              toast('Put the files back as they were.');
            } catch (error) {
              toast(say(error), { tone: 'error' });
            }
          })(),
      },
    },
  );
  return written;
}
