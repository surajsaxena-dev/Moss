/**
 * The words and the numbers of Gauge: short forms of numbers, sizes and
 * money, the slider of the users on a log scale, the rows of a file tree,
 * and reasons as sentences. Pure functions, with no page and no kernel.
 */

/** "200,000". */
export function users(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

/** "1,330", "2.1 M", "0.4". */
export function count(n: number): string {
  if (n >= 10_000_000) return `${Math.round(n / 1_000_000)} M`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)} M`;
  if (n >= 100) return Math.round(n).toLocaleString('en-US');
  if (n >= 10) return n.toFixed(0);
  return n.toFixed(n >= 1 ? 1 : 2).replace(/\.?0+$/, '') || '0';
}

/** "768 MB", "23 GB", "1.5 TB". */
export function size(mb: number): string {
  if (mb >= 1024 * 1024) return `${(mb / 1024 / 1024).toFixed(1)} TB`;
  if (mb >= 1024) {
    const gb = mb / 1024;
    return `${gb >= 10 ? Math.round(gb) : gb.toFixed(1)} GB`;
  }
  return `${Math.round(mb)} MB`;
}

/** "≈ $870". */
export function money(usd: number | null): string {
  if (usd === null) return '—';
  if (usd === 0) return '$0';
  return `≈ $${Math.round(usd).toLocaleString('en-US')}`;
}

/** The slider of the users goes on a log scale from 100 to 100 M. */
export const USERS_MIN = 100;
export const USERS_MAX = 100_000_000;

export function usersToSlider(n: number): number {
  const v = Math.log10(Math.min(USERS_MAX, Math.max(USERS_MIN, n)));
  return (v - 2) / 6;
}

/** A position of the slider (0..1) to a round number of users. */
export function sliderToUsers(x: number): number {
  const raw = 10 ** (2 + 6 * Math.min(1, Math.max(0, x)));
  const step = 10 ** Math.max(0, Math.floor(Math.log10(raw)) - 1);
  return Math.round(raw / step) * step;
}

/** A reason as a sentence: a capital letter first and a period at the end. */
export function sentence(text: string): string {
  const t = text.trim();
  if (!t) return t;
  const first = t[0]?.toUpperCase() + t.slice(1);
  return /[.!?:)]$/.test(first) && !/\(line \d+\)$/.test(first) ? first : `${first}.`;
}

/** The rows of a file tree: each folder once (from the first folder that holds files), then its files. */
export function treeRows(
  paths: string[],
): Array<{ kind: 'dir' | 'file'; path: string; name: string; depth: number }> {
  const sorted = [...paths].sort();
  const parts = sorted.map((p) => p.split('/'));
  // The common folder ("deploy/helm") is the root row.
  let common = parts[0]?.slice(0, -1) ?? [];
  for (const p of parts) {
    let k = 0;
    while (k < common.length && k < p.length - 1 && p[k] === common[k]) k++;
    common = common.slice(0, k);
  }
  const out: Array<{ kind: 'dir' | 'file'; path: string; name: string; depth: number }> = [];
  const shown = new Set<string>();
  if (common.length) {
    out.push({ kind: 'dir', path: common.join('/'), name: common.join('/'), depth: 0 });
    shown.add(common.join('/'));
  }
  for (const p of parts) {
    for (let i = common.length + 1; i < p.length; i++) {
      const dir = p.slice(0, i).join('/');
      if (shown.has(dir)) continue;
      shown.add(dir);
      out.push({ kind: 'dir', path: dir, name: p[i - 1] as string, depth: i - common.length });
    }
    out.push({
      kind: 'file',
      path: p.join('/'),
      name: p[p.length - 1] as string,
      depth: p.length - common.length,
    });
  }
  return out;
}
