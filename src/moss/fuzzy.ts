/**
 * A fuzzy match for "Go to file" and the list of commands: the letters of the
 * query must come in order. A match scores more when its letters stand
 * together, start a word, or all fall in the file name. The function is pure.
 */

/** The score of the letters of a query in a text, from the left, or null. */
function scoreIn(q: string, t: string): number | null {
  let score = 0;
  let at = 0;
  let last = -2;
  for (const ch of q) {
    const found = t.indexOf(ch, at);
    if (found < 0) return null;
    score += 1;
    if (found === last + 1) score += 3;
    const before = t[found - 1];
    if (
      found === 0 ||
      before === '/' ||
      before === '-' ||
      before === '_' ||
      before === '.' ||
      before === ' '
    ) {
      score += 2;
    }
    last = found;
    at = found + 1;
  }
  return score;
}

export function fuzzyScore(query: string, text: string): number | null {
  const q = query.toLowerCase().replace(/\s+/g, '');
  if (!q) return 0;
  const t = text.toLowerCase();
  const full = scoreIn(q, t);
  if (full === null) return null;
  // A match inside the file name is better than one across the folders.
  const base = scoreIn(q, t.slice(t.lastIndexOf('/') + 1));
  const best = base === null ? full : Math.max(full, base + q.length);
  // Shorter texts first, when the scores are the same.
  return best - t.length / 200;
}

/** The best matches, the best first. */
export function fuzzyFilter<T>(
  query: string,
  items: readonly T[],
  text: (item: T) => string,
  limit = 50,
): T[] {
  const scored: Array<{ item: T; score: number }> = [];
  for (const item of items) {
    const score = fuzzyScore(query, text(item));
    if (score !== null) scored.push({ item, score });
  }
  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((s) => s.item);
}
