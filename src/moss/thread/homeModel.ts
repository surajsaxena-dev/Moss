/**
 * The model of Moss Home in Threadwork. These are pure functions, with no
 * page and no kernel.
 *
 * - They turn the facts of a repo into the tiles of the map: its top folders
 *   (from the scan), the names of its files, its commits of the last weeks
 *   and the folders at its root.
 * - They place the tiles in the grid. The folders of one IDE stay together.
 * - They draw the envelope around the folders of an IDE, and the path of the
 *   thread from the envelope to the plate of the IDE.
 */
import { kindOf } from '../fit.ts';
import { IDES, type IdeId } from '../ides.ts';

/**
 * The folders of tools and downloads. The scan of the kernel does not read
 * them, so they are not top folders of the repo. The map shows them as "not
 * read". (The same list as the scan of the kernel.)
 */
export const TOOL_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  'dist',
  'build',
  '.next',
  '.turbo',
  'target',
  'vendor',
  '__pycache__',
  '.venv',
  'venv',
  '.cache',
  'coverage',
]);

/** The top folder of a path: "api" for "api/auth.ts", "" for a file at the root. */
export function topOf(path: string): string {
  const i = path.indexOf('/');
  return i > 0 ? path.slice(0, i) : '';
}

/**
 * The IDE that fits a folder, by the names of its files: notebooks fit Zeal,
 * Python fits Atman, Java and Kotlin fit Gusto, and other code fits Soul. The
 * kind with the most files wins. A folder with no code fits Soul.
 */
export function folderFit(paths: readonly string[]): IdeId {
  let zeal = 0;
  let atman = 0;
  let gusto = 0;
  let soul = 0;
  for (const p of paths) {
    const name = (p.split('/').pop() ?? p).toLowerCase();
    if (name.endsWith('.ipynb')) zeal++;
    else if (/\.pyi?$/.test(name)) atman++;
    else if (
      /\.(java|kt|kts)$/.test(name) ||
      name === 'pom.xml' ||
      /^build\.gradle(\.kts)?$/.test(name)
    )
      gusto++;
    else if (kindOf(p)?.code) soul++;
  }
  const most = Math.max(zeal, atman, gusto, soul);
  if (most === 0 || soul === most) return 'soul';
  if (zeal === most) return 'zeal';
  if (atman === most) return 'atman';
  return 'gusto';
}

/** A size in words: { value: "1.2", unit: "MB" }. A kilobyte is 1024 bytes. */
export function sizeWords(bytes: number): { value: string; unit: string } {
  const n = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
  if (n < 1024) return { value: String(Math.round(n)), unit: 'B' };
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  let value = v < 10 ? v.toFixed(1).replace(/\.0$/, '') : String(Math.round(v));
  // 1023.7 KB rounds to 1024 KB: that is 1 MB.
  if (value === '1024' && u < units.length - 1) {
    value = '1';
    u++;
  }
  return { value, unit: units[u] as string };
}

/** "1.2 MB". */
export function sizeText(bytes: number): string {
  const s = sizeWords(bytes);
  return `${s.value} ${s.unit}`;
}

/** The dots of the files of a folder: one for each file in the color of its kind, at most `max`. */
export interface Dots {
  colors: string[];
  /** The files that have no dot of their own ("+12"). */
  more: number;
  /** For a screen reader: "7 files: 5 TypeScript, 2 JSON". */
  label: string;
}

/** The color of the dot of a file whose kind Moss does not know. */
export const OTHER_DOT = 'var(--tw-dot-other)';

/**
 * The dots of a folder. With more files than dots, each kind gets its share
 * of the dots. The scan can count files that the list of names leaves out
 * (in folders whose name starts with a dot): they get the dot of "other".
 */
export function fileDots(paths: readonly string[], files: number, max = 24): Dots {
  const counts = new Map<string, { color: string; n: number }>();
  const add = (lang: string, color: string, n: number) => {
    const c = counts.get(lang) ?? { color, n: 0 };
    c.n += n;
    counts.set(lang, c);
  };
  for (const p of paths) {
    const k = kindOf(p);
    add(k?.lang ?? '', k?.color ?? OTHER_DOT, 1);
  }
  const total = Math.max(files, paths.length);
  if (total > paths.length) add('', OTHER_DOT, total - paths.length);
  const kinds = [...counts.entries()]
    .map(([lang, v]) => ({ lang, ...v }))
    .sort(
      (a, b) =>
        Number(a.lang === '') - Number(b.lang === '') || b.n - a.n || a.lang.localeCompare(b.lang),
    );
  const shown = Math.min(total, Math.max(0, max));
  const quota = kinds.map((k) => {
    const q = total > 0 ? (k.n * shown) / total : 0;
    return { k, n: Math.floor(q), rest: q - Math.floor(q) };
  });
  let left = shown - quota.reduce((s, q) => s + q.n, 0);
  for (const q of [...quota].sort((a, b) => b.rest - a.rest || b.k.n - a.k.n)) {
    if (left <= 0) break;
    q.n++;
    left--;
  }
  const colors = quota.flatMap((q) => Array<string>(q.n).fill(q.k.color));
  const words = kinds.map((k) =>
    k.lang === '' ? `${k.n} ${k.n === 1 ? 'other' : 'others'}` : `${k.n} ${k.lang}`,
  );
  return {
    colors,
    more: total - shown,
    label: `${total} ${total === 1 ? 'file' : 'files'}${words.length ? `: ${words.join(', ')}` : ''}`,
  };
}

/** A top folder of the repo from the scan. */
export interface District {
  name: string;
  files: number;
  bytes: number;
}

/** The commits of the top folders in the last weeks (the kernel call git.activity). */
export interface Activity {
  weeks: number;
  folders: ReadonlyArray<{ name: string; counts: readonly number[] }>;
}

/** A tile of the map: a top folder, the files at the root, or a folder that Rumi does not read. */
export interface Tile {
  /** The folder ("api"), or "" for the files at the root. Unique in a map. */
  folder: string;
  /** "api", or "root files". */
  name: string;
  files: number;
  bytes: number;
  /** The IDE that fits it. Null when Moss does not know (the names of the files did not load). */
  ide: IdeId | null;
  /** A folder of tools or downloads: the scan does not read it. */
  skipped: boolean;
  dots: Dots | null;
  /** The commits of each of the last weeks, the oldest first; null when Moss does not know them. */
  weeks: number[] | null;
}

/** The folders of one IDE, in the order of the map. */
export interface TileGroup {
  ide: IdeId | null;
  tiles: Tile[];
}

/**
 * The tiles of the map: one group for each IDE (in the order of the IDEs,
 * with the most files first in a group, the files at the root last), then
 * the folders at the root that Rumi does not read.
 */
export function buildTiles(input: {
  districts: readonly District[];
  /** The names of the files of the repo, or null when they did not load. */
  paths: readonly string[] | null;
  activity: Activity | null;
  /** The names of the folders at the root of the repo, or null when they did not load. */
  rootDirs: readonly string[] | null;
}): { groups: TileGroup[]; skipped: Tile[] } {
  const byTop = new Map<string, string[]>();
  for (const p of input.paths ?? []) {
    const top = topOf(p);
    const list = byTop.get(top);
    if (list) list.push(p);
    else byTop.set(top, [p]);
  }
  const weeksOf = (name: string): number[] | null => {
    // git.activity counts only the files in folders: the files at the root have no bars.
    if (!input.activity || name === '') return null;
    const row = input.activity.folders.find((f) => f.name === name);
    return row ? [...row.counts] : Array<number>(input.activity.weeks).fill(0);
  };
  const tiles: Tile[] = input.districts.map((d) => {
    const paths = byTop.get(d.name) ?? [];
    return {
      folder: d.name,
      name: d.name === '' ? 'root files' : d.name,
      files: d.files,
      bytes: d.bytes,
      ide: input.paths ? folderFit(paths) : null,
      skipped: false,
      dots: fileDots(paths, d.files),
      weeks: weeksOf(d.name),
    };
  });
  const order = (a: Tile, b: Tile) =>
    Number(a.folder === '') - Number(b.folder === '') ||
    b.files - a.files ||
    a.name.localeCompare(b.name);
  const groups: TileGroup[] = [];
  for (const id of [...IDES.map((d) => d.id), null]) {
    const list = tiles.filter((t) => t.ide === id).sort(order);
    if (list.length > 0) groups.push({ ide: id, tiles: list });
  }
  const known = new Set(input.districts.map((d) => d.name));
  const skipped: Tile[] = (input.rootDirs ?? [])
    .filter((name) => TOOL_DIRS.has(name) && !known.has(name))
    .sort((a, b) => a.localeCompare(b))
    .map((name) => ({
      folder: name,
      name,
      files: 0,
      bytes: 0,
      ide: null,
      skipped: true,
      dots: null,
      weeks: null,
    }));
  return { groups, skipped };
}

/** The place of a tile in the grid (from 0). */
export interface Place {
  row: number;
  col: number;
}

/**
 * Place the tiles in a grid of `cols` columns. A group that fits in the rest
 * of a row stays in that row; else it starts a new row. A group that is wider
 * than the grid starts a new row and fills whole rows. So the folders of one
 * IDE make one block: a row, or full rows and a last row from the left. The
 * folders that Rumi does not read fill the holes, then come at the end.
 */
export function packTiles(
  groups: ReadonlyArray<readonly string[]>,
  skipped: readonly string[],
  cols: number,
): { places: Map<string, Place>; rows: number } {
  const n = Math.max(1, Math.floor(cols));
  const places = new Map<string, Place>();
  const taken = new Set<string>();
  let row = 0;
  let col = 0;
  const put = (key: string) => {
    places.set(key, { row, col });
    taken.add(`${row}:${col}`);
    col++;
    if (col === n) {
      row++;
      col = 0;
    }
  };
  for (const g of groups) {
    if (g.length === 0) continue;
    if (col > 0 && col + g.length > n) {
      row++;
      col = 0;
    }
    for (const key of g) put(key);
  }
  const holes: Place[] = [];
  for (let r = 0; r < row; r++)
    for (let c = 0; c < n; c++) if (!taken.has(`${r}:${c}`)) holes.push({ row: r, col: c });
  let h = 0;
  for (const key of skipped) {
    const hole = holes[h++];
    if (hole) places.set(key, hole);
    else put(key);
  }
  return { places, rows: col === 0 ? row : row + 1 };
}

/** The number of columns of tiles that fit a width. */
export function columnsFor(width: number, minTile: number, gap: number): number {
  if (!(width > 0)) return 1;
  return Math.max(1, Math.floor((width + gap) / (minTile + gap)));
}

/** A box in pixels. */
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

type Pt = readonly [number, number];

/** A path through points with round corners; closed, or open from the first point to the last. */
export function roundedPath(points: readonly Pt[], radius: number, closed = true): string {
  const n = points.length;
  if (n < 2) return '';
  const f = (v: number) => String(Math.round(v * 10) / 10);
  const at = (i: number) => points[((i % n) + n) % n] as Pt;
  const corner = (i: number) => {
    const p = at(i);
    const a = at(i - 1);
    const b = at(i + 1);
    const da = Math.hypot(a[0] - p[0], a[1] - p[1]);
    const db = Math.hypot(b[0] - p[0], b[1] - p[1]);
    const r = Math.min(radius, da / 2, db / 2);
    const before: Pt = da ? [p[0] + ((a[0] - p[0]) * r) / da, p[1] + ((a[1] - p[1]) * r) / da] : p;
    const after: Pt = db ? [p[0] + ((b[0] - p[0]) * r) / db, p[1] + ((b[1] - p[1]) * r) / db] : p;
    return { p, before, after };
  };
  const out: string[] = [];
  if (closed) {
    const first = corner(0);
    out.push(`M${f(first.after[0])},${f(first.after[1])}`);
    for (let i = 1; i <= n; i++) {
      const c = corner(i);
      out.push(
        `L${f(c.before[0])},${f(c.before[1])}`,
        `Q${f(c.p[0])},${f(c.p[1])} ${f(c.after[0])},${f(c.after[1])}`,
      );
    }
    out.push('Z');
  } else {
    const p0 = at(0);
    out.push(`M${f(p0[0])},${f(p0[1])}`);
    for (let i = 1; i < n - 1; i++) {
      const c = corner(i);
      out.push(
        `L${f(c.before[0])},${f(c.before[1])}`,
        `Q${f(c.p[0])},${f(c.p[1])} ${f(c.after[0])},${f(c.after[1])}`,
      );
    }
    const last = at(n - 1);
    out.push(`L${f(last[0])},${f(last[1])}`);
  }
  return out.join(' ');
}

/** The envelope around the picked tiles. */
export interface Envelope {
  /** The outline: a closed path with round corners. */
  d: string;
  /** The top left corner of the outline: the tag sits on it. */
  tag: { x: number; y: number };
  /** Where the thread leaves the outline. */
  knob: { x: number; y: number };
  /** "right": the outline reaches the right side of the grid; "down": the thread leaves by the gap below. */
  exit: 'right' | 'down';
}

/** A row of a block of tiles: its left, right, top and bottom sides. */
interface RowBox {
  L: number;
  R: number;
  T: number;
  B: number;
}

/** The rows of a block of tiles, from the top. */
function rowsOf(boxes: readonly Box[]): RowBox[] {
  const rows: RowBox[] = [];
  for (const b of [...boxes].sort((p, q) => p.y - q.y || p.x - q.x)) {
    const row = rows.find((r) => Math.abs(r.T - b.y) < 2);
    if (row) {
      row.L = Math.min(row.L, b.x);
      row.R = Math.max(row.R, b.x + b.w);
      row.B = Math.max(row.B, b.y + b.h);
    } else rows.push({ L: b.x, R: b.x + b.w, T: b.y, B: b.y + b.h });
  }
  return rows;
}

/**
 * The corners of the outline around a block of tiles, `pad` pixels out of
 * them, clockwise from the top left. Between two rows, the outline steps in
 * the middle of the gap.
 */
export function outlineOf(boxes: readonly Box[], pad: number): Pt[] {
  const rows = rowsOf(boxes);
  const n = rows.length;
  const first = rows[0];
  const last = rows[n - 1];
  if (!first || !last) return [];
  const top = first.T - pad;
  const bottom = last.B + pad;
  const mid = (i: number) => ((rows[i]?.B ?? 0) + (rows[i + 1]?.T ?? 0)) / 2;
  const same = (a: number, b: number) => Math.abs(a - b) < 1;
  const pts: Pt[] = [
    [first.L - pad, top],
    [first.R + pad, top],
  ];
  for (let i = 0; i < n - 1; i++) {
    const a = rows[i] as RowBox;
    const b = rows[i + 1] as RowBox;
    if (!same(a.R, b.R)) pts.push([a.R + pad, mid(i)], [b.R + pad, mid(i)]);
  }
  pts.push([last.R + pad, bottom], [last.L - pad, bottom]);
  for (let i = n - 2; i >= 0; i--) {
    const a = rows[i] as RowBox;
    const b = rows[i + 1] as RowBox;
    if (!same(a.L, b.L)) pts.push([b.L - pad, mid(i)], [a.L - pad, mid(i)]);
  }
  return pts;
}

/**
 * The envelope around the tiles of a block: an outline `pad` pixels out of
 * the tiles, with round corners. `right` is the right side of the last
 * column of the grid.
 */
export function envelopeOf(
  boxes: readonly Box[],
  opts: { pad: number; radius: number; right: number },
): Envelope | null {
  const rows = rowsOf(boxes);
  const first = rows[0];
  const last = rows[rows.length - 1];
  if (!first || !last) return null;
  const { pad } = opts;
  // The thread leaves by the right side when the block reaches it (no tile is in the way).
  const edge = rows.findIndex((r) => r.R >= opts.right - 2);
  let knob: Envelope['knob'];
  let exit: Envelope['exit'];
  if (edge >= 0) {
    let end = edge;
    while (end + 1 < rows.length && (rows[end + 1]?.R ?? 0) >= opts.right - 2) end++;
    const a = rows[edge] as RowBox;
    const b = rows[end] as RowBox;
    knob = { x: a.R + pad, y: (a.T + b.B) / 2 };
    exit = 'right';
  } else {
    knob = { x: last.R + pad - opts.radius - 6, y: last.B + pad };
    exit = 'down';
  }
  return {
    d: roundedPath(outlineOf(boxes, pad), opts.radius),
    tag: { x: first.L - pad, y: first.T - pad },
    knob,
    exit,
  };
}

/**
 * The path of the thread from the knob of the envelope to the plate: along a
 * gap to the gutter between the map and the plates, down the gutter, then
 * into the side of the plate. Its corners are round.
 */
export function threadPath(
  from: { x: number; y: number },
  gutter: number,
  to: { x: number; y: number },
  radius = 8,
): string {
  if (Math.abs(from.y - to.y) < 1)
    return roundedPath(
      [
        [from.x, from.y],
        [to.x, to.y],
      ],
      0,
      false,
    );
  return roundedPath(
    [
      [from.x, from.y],
      [gutter, from.y],
      [gutter, to.y],
      [to.x, to.y],
    ],
    radius,
    false,
  );
}
