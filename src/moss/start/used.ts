/**
 * The last use of each project: the time that Moss opened it from the start
 * screen (or for a file). The start screen sorts the recent projects by it.
 * It stays in the storage of Moss, on its own origin; without storage it
 * stays for this page only.
 */
import { create } from 'zustand';

const USED_KEY = 'rumi.moss.used';
/** The most projects that Moss remembers. */
const MAX = 100;

function readUsed(): Record<string, string> {
  try {
    const v = JSON.parse(localStorage.getItem(USED_KEY) ?? '{}') as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).filter(
        (e): e is [string, string] => typeof e[1] === 'string' && !Number.isNaN(Date.parse(e[1])),
      ),
    );
  } catch {
    return {};
  }
}

function writeUsed(used: Record<string, string>): void {
  try {
    localStorage.setItem(USED_KEY, JSON.stringify(used));
  } catch {
    // The times stay for this page only.
  }
}

export const useUsed = create<{ used: Record<string, string> }>(() => ({ used: readUsed() }));

/** Moss opened a project now. */
export function markUsed(repoId: string, now: Date = new Date()): void {
  const before = useUsed.getState().used;
  const entries = Object.entries({ ...before, [repoId]: now.toISOString() })
    .sort((a, b) => Date.parse(b[1]) - Date.parse(a[1]))
    .slice(0, MAX);
  const used = Object.fromEntries(entries);
  writeUsed(used);
  useUsed.setState({ used });
}

/** A project left the list of Rumi: Moss forgets its last use. */
export function forgetUsed(repoId: string): void {
  const { [repoId]: _gone, ...used } = useUsed.getState().used;
  writeUsed(used);
  useUsed.setState({ used });
}
