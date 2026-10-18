/**
 * The history of a request file, from git (the reads that Moss has: the
 * versions of a file and its text at a commit). Each version shows the lines
 * that it changed; "Not committed yet" shows the change in the editor and on
 * disk that no commit has.
 */
import { kernel } from '@rumi/app-sdk';
import { lineDiff } from '../linediff.ts';

export interface FileVersion {
  hash: string;
  author: string;
  date: string;
  subject: string;
  path: string;
}

/** A line that a version changed: "-" removed, "+" added. */
export interface DiffLine {
  sign: '-' | '+';
  text: string;
}

export interface HistoryEntry {
  /** The commit, or null for the change that is not committed yet. */
  hash: string | null;
  subject: string;
  author: string | null;
  date: string | null;
  /** The lines that it changed (a few). */
  lines: DiffLine[];
  /** The changed lines that do not show. */
  more: number;
  /** The lines of the file now that this version added (1-based), to light them on the page. */
  touched: string[];
}

/** The most lines of a change that show. */
const SHOWN = 4;
/** The most versions whose texts Pulse reads. */
const MAX_VERSIONS = 12;

/** The changed lines of two texts: the removed ones, then the added ones (pure). */
export function changedLines(
  before: string,
  after: string,
): { lines: DiffLine[]; more: number; added: string[] } {
  const a = before.split('\n');
  const b = after.split('\n');
  const d = lineDiff(before, after);
  const removed = d.removed.map((n) => a[n - 1] ?? '').filter((t) => t.trim() !== '');
  const added = d.added.map((n) => b[n - 1] ?? '').filter((t) => t.trim() !== '');
  const all: DiffLine[] = [
    ...removed.map((text) => ({ sign: '-' as const, text })),
    ...added.map((text) => ({ sign: '+' as const, text })),
  ];
  return { lines: all.slice(0, SHOWN), more: Math.max(0, all.length - SHOWN), added };
}

/** The entries of the history (pure): the versions with their texts, the newest first, and the text now. */
export function historyEntries(
  versions: ReadonlyArray<FileVersion & { text: string | null }>,
  now: string,
): HistoryEntry[] {
  const out: HistoryEntry[] = [];
  const head = versions[0];
  if (!head || head.text === null || head.text !== now) {
    const c = changedLines(head?.text ?? '', now);
    if (c.lines.length > 0 || !head)
      out.push({
        hash: null,
        subject: 'Not committed yet',
        author: null,
        date: null,
        lines: c.lines,
        more: c.more,
        touched: c.added,
      });
  }
  versions.forEach((v, i) => {
    const before = versions[i + 1]?.text ?? '';
    const c = v.text === null ? { lines: [], more: 0, added: [] } : changedLines(before, v.text);
    out.push({
      hash: v.hash,
      subject: v.subject,
      author: v.author,
      date: v.date,
      lines: c.lines,
      more: c.more,
      touched: c.added,
    });
  });
  return out;
}

/** Read the history of a file: its versions (git) and the text of each one. */
export async function readHistory(
  repoId: string,
  path: string,
  now: string,
): Promise<HistoryEntry[]> {
  const r = await kernel.call<{ versions: FileVersion[] }>(
    'git.file.versions',
    { repoId, path },
    25_000,
  );
  const versions = r.versions.slice(0, MAX_VERSIONS);
  const texts = await Promise.all(
    versions.map((v) =>
      kernel
        .call<{ text: string | null }>('git.file.at', { repoId, rev: v.hash, path: v.path }, 25_000)
        .then((x) => x.text)
        .catch(() => null),
    ),
  );
  return historyEntries(
    versions.map((v, i) => ({ ...v, text: texts[i] ?? null })),
    now,
  );
}

/** "Oct 14", for the date of a version. */
export function dayText(iso: string | null, now = Date.now()): string {
  if (!iso) return 'Now';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    ...(d.getFullYear() === new Date(now).getFullYear() ? {} : { year: 'numeric' }),
  });
}
