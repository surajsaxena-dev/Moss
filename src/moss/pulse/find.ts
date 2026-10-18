/**
 * The finder of the quick sheet: a few words of the title of a request
 * (or of its path) find it. Pure.
 */
import { fuzzyScore } from '../fuzzy.ts';
import type { RequestDoc } from './format.ts';

/** A request of the repo, read: its path, its title and its parts. */
export interface FoundRequest {
  path: string;
  title: string;
  doc: RequestDoc;
}

/** The best requests for a few words: by their title, then by their path. */
export function findRequests<R extends FoundRequest>(query: string, list: readonly R[]): R[] {
  const q = query.trim();
  if (!q) return [...list];
  const scored: Array<{ r: R; s: number }> = [];
  for (const r of list) {
    const t = fuzzyScore(q, r.title);
    const p = fuzzyScore(q, r.path);
    const s = Math.max(t === null ? -1e9 : t + 2, p === null ? -1e9 : p);
    if (s > -1e9) scored.push({ r, s });
  }
  return scored.sort((a, b) => b.s - a.s).map((x) => x.r);
}
