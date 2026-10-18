/**
 * The model of Moss Home in Threadwork. These are pure functions, with no
 * page and no kernel.
 *
 * - The shape of a repo: its languages of code, the IDE for the whole
 *   project, and its parts. A part is a set of top folders in another
 *   language with a large share of the code; it gets the IDE of that language.
 *   HTML, CSS, JSON, YAML, Markdown, text, images and notebooks never make a
 *   second language (a notebook is Python).
 * - The rows of Home: each top folder (and, in a small repo, each file at
 *   the root), what is in it in words, its files, its size and its commits
 *   in each of the last 12 weeks.
 * - The words of Home: the reason for the IDE, "Why one IDE" or "Why
 *   parts", the facts, and the honest notes of the other IDEs.
 * - The weeks: commits in weeks, "this week", "3 weeks ago". Moss shows only
 *   what it knows: a week that it does not know is null, never a guess.
 * - The path of a thread with round corners.
 */
import { kindOf } from '../fit.ts';
import { type IdeId, ideDef } from '../ides.ts';

/**
 * The folders of tools and downloads. The scan of the kernel does not read
 * them, so they are not top folders of the repo. Home shows them as "not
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

const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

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

/** "1 file", "3 files". */
export function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** "a, b and c". */
export function listWords(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

const capital = (s: string) => (s ? s[0]?.toUpperCase() + s.slice(1) : s);

// ---- The languages of code ------------------------------------------------------------------------

/**
 * A family of languages of code: the files that one way of work fits.
 * TypeScript and JavaScript are one family, Java and Kotlin another, and a
 * notebook is Python.
 */
export type Family = 'python' | 'jvm' | 'web' | 'go' | 'rust' | 'swift' | 'sql' | 'c' | 'r';

/**
 * The family of each language. A Map, as each table of Home that a name
 * reads: a plain object would also answer "constructor" or "__proto__".
 */
const FAMILY: ReadonlyMap<string, Family> = new Map<string, Family>([
  ['TypeScript', 'web'],
  ['JavaScript', 'web'],
  ['Python', 'python'],
  ['Notebooks', 'python'],
  ['Java', 'jvm'],
  ['Kotlin', 'jvm'],
  ['Go', 'go'],
  ['Rust', 'rust'],
  ['Swift', 'swift'],
  ['SQL', 'sql'],
  ['C and C++', 'c'],
  ['R', 'r'],
]);

/** The family of a file of code, or null for a file that is not code. */
export function familyOf(path: string): Family | null {
  const k = kindOf(path);
  return k?.code ? (FAMILY.get(k.lang) ?? null) : null;
}

/** The IDE that a family fits: Python runs in Atman, Java and Kotlin in Gusto, the others in Soul. */
export function ideOfFamily(f: Family): IdeId {
  return f === 'python' ? 'atman' : f === 'jvm' ? 'gusto' : 'soul';
}

const isNotebook = (path: string) => path.toLowerCase().endsWith('.ipynb');

/** The code files of a language, with their share of all the code files. */
export interface Lang {
  /** "TypeScript", "Notebooks". */
  lang: string;
  files: number;
  /** 0..1 of the code files. */
  share: number;
}

/** A part of a repo: top folders in another language, with the IDE of that language. */
export interface Part {
  ide: IdeId;
  family: Family;
  /** "Java", "Go and Rust". */
  lang: string;
  /** Its top folders, the most code first. */
  folders: string[];
  /** Its code files in its language. */
  code: number;
  /** 0..1 of all the code files. */
  share: number;
  /** The build of a Java part, when it has one. */
  build: 'Gradle' | 'Maven' | null;
}

/** The shape of a repo: its languages, its main language and its parts. */
export interface Shape {
  /** All the code files, notebooks too. */
  code: number;
  /** The code files by language, the most files first. */
  langs: Lang[];
  /** The family with the most code files, and its language with the most files. */
  main: { family: Family; lang: string; files: number } | null;
  /** At most two parts, the largest first. Empty: one IDE for the whole project. */
  parts: Part[];
  /** Another large language in its own folders that the IDE of the project fits too (Go next to TypeScript). */
  alsoFits: Part[];
  /** Another large language that shares its folders with the main one. */
  mixed: string[];
  /** The paths of the notebooks. */
  notebooks: string[];
}

/** A share of the code that makes a part: 15 % of the code files, and 3 files at least. */
export const PART_SHARE = 0.15;
export const PART_FILES = 3;
/** At most two parts next to the project: three groups in all. */
export const MAX_PARTS = 2;

/** The language of a family with the most files: "TypeScript" for TypeScript and JavaScript. */
function langOfFamily(f: Family, langs: readonly Lang[]): string {
  const best = langs.find((l) => FAMILY.get(l.lang) === f && l.lang !== 'Notebooks');
  return best?.lang ?? (f === 'python' ? 'Python' : f);
}

/**
 * The shape of a repo from the names of its files. `best` is the IDE that
 * fits the whole project (fit.ts): a part needs another IDE than the project.
 */
export function shapeOf(paths: readonly string[], best: IdeId): Shape {
  const counts = new Map<string, number>();
  const famTotal = new Map<Family, number>();
  // The code of each top folder by family. Notebooks stay out: a folder of notebooks is data.
  const byTop = new Map<string, Map<Family, number>>();
  const notebooks: string[] = [];
  let code = 0;
  const gradle = new Set<string>();
  const maven = new Set<string>();
  for (const p of paths) {
    const top = topOf(p);
    if (TOOL_DIRS.has(top)) continue;
    const name = nameOf(p).toLowerCase();
    if (/^(build|settings)\.gradle(\.kts)?$/.test(name)) gradle.add(top);
    if (name === 'pom.xml') maven.add(top);
    const k = kindOf(p);
    if (!k?.code) continue;
    const f = FAMILY.get(k.lang);
    if (!f) continue;
    code++;
    counts.set(k.lang, (counts.get(k.lang) ?? 0) + 1);
    famTotal.set(f, (famTotal.get(f) ?? 0) + 1);
    if (isNotebook(p)) {
      notebooks.push(p);
      continue;
    }
    if (top === '') continue;
    const m = byTop.get(top) ?? new Map<Family, number>();
    m.set(f, (m.get(f) ?? 0) + 1);
    byTop.set(top, m);
  }
  const langs: Lang[] = [...counts.entries()]
    .map(([lang, files]) => ({ lang, files, share: code ? files / code : 0 }))
    .sort((a, b) => b.files - a.files || a.lang.localeCompare(b.lang));
  const fams = [...famTotal.entries()].sort(
    (a, b) =>
      b[1] - a[1] ||
      Number(ideOfFamily(b[0]) === best) - Number(ideOfFamily(a[0]) === best) ||
      a[0].localeCompare(b[0]),
  );
  const top0 = fams[0];
  const main = top0
    ? { family: top0[0], lang: langOfFamily(top0[0], langs), files: top0[1] }
    : null;

  // The family of each top folder: the family of more than half of its code.
  const folders = new Map<Family, Array<{ name: string; n: number }>>();
  for (const [name, m] of byTop) {
    const all = [...m.values()].reduce((a, b) => a + b, 0);
    const [f, n] = [...m.entries()].sort((a, b) => b[1] - a[1])[0] ?? [];
    if (!f || !n || n * 2 <= all) continue;
    const list = folders.get(f) ?? [];
    list.push({ name, n });
    folders.set(f, list);
  }
  const large: Part[] = [];
  const mixed: string[] = [];
  for (const [f, total] of fams) {
    if (!main || f === main.family) continue;
    const own = (folders.get(f) ?? []).sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
    const inOwn = own.reduce((a, b) => a + b.n, 0);
    const share = code ? inOwn / code : 0;
    if (share >= PART_SHARE && inOwn >= PART_FILES) {
      const names = own.map((o) => o.name);
      large.push({
        ide: ideOfFamily(f),
        family: f,
        lang: langOfFamily(f, langs),
        folders: names,
        code: inOwn,
        share,
        build: names.some((n) => gradle.has(n))
          ? 'Gradle'
          : names.some((n) => maven.has(n))
            ? 'Maven'
            : null,
      });
    } else if (code && total / code >= PART_SHARE && total >= PART_FILES) {
      mixed.push(langOfFamily(f, langs));
    }
  }
  // One part for each IDE: two languages of one IDE (Go and Rust) make one part.
  const byIde = new Map<IdeId, Part>();
  for (const p of large) {
    const same = byIde.get(p.ide);
    if (!same) byIde.set(p.ide, { ...p, folders: [...p.folders] });
    else {
      same.lang = `${same.lang} and ${p.lang}`;
      same.folders.push(...p.folders);
      same.code += p.code;
      same.share += p.share;
      same.build = same.build ?? p.build;
    }
  }
  const ranked = [...byIde.values()].sort(
    (a, b) => b.share - a.share || a.lang.localeCompare(b.lang),
  );
  return {
    code,
    langs,
    main,
    parts: ranked.filter((p) => p.ide !== best).slice(0, MAX_PARTS),
    alsoFits: ranked.filter((p) => p.ide === best),
    mixed,
    notebooks,
  };
}

// ---- What is in a folder, in words ------------------------------------------------------------------

/** Kinds of files that are not text: their words, and their place in a list (after code and text). */
const BINARY: ReadonlyArray<{ word: string; re: RegExp }> = [
  { word: 'model weights', re: /\.(h5|hdf5|pt|pth|ckpt|onnx|safetensors|tflite|keras|gguf)$/ },
  { word: 'images', re: /\.(png|jpe?g|gif|webp|svg|ico|bmp|tiff?|avif|heic)$/ },
  { word: 'data', re: /\.(parquet|feather|arrow|npy|npz|pkl|pickle|joblib|sqlite3?|db)$/ },
  { word: 'fonts', re: /\.(woff2?|ttf|otf|eot)$/ },
  { word: 'media', re: /\.(mp3|wav|ogg|mp4|mov|webm|m4a)$/ },
  { word: 'archives', re: /\.(zip|tar|gz|tgz|bz2|xz|7z|rar|jar|whl)$/ },
  { word: 'PDF', re: /\.pdf$/ },
];

/** The kind of one file in words, and its rank: code first, then notebooks, text, binary kinds, settings. */
export function kindWord(path: string): { word: string; rank: number } {
  const name = nameOf(path).toLowerCase();
  if (/^(build|settings)\.gradle(\.kts)?$/.test(name) || name === 'gradlew')
    return { word: 'Gradle', rank: 1 };
  if (name === 'pom.xml') return { word: 'Maven', rank: 1 };
  for (const b of BINARY) if (b.re.test(name)) return { word: b.word, rank: 4 };
  const k = kindOf(path);
  if (k?.lang === 'Notebooks') return { word: 'Notebooks', rank: 1 };
  if (k) return { word: k.lang, rank: k.code ? 0 : 2 };
  if (name === 'dockerfile' || name === 'containerfile') return { word: 'Docker', rank: 3 };
  if (name === 'makefile') return { word: 'Make', rank: 3 };
  if (/^(license|licence|copying)(\..*)?$/.test(name)) return { word: 'license', rank: 3 };
  if (name.startsWith('.')) return { word: 'settings', rank: 5 };
  return { word: 'other files', rank: 6 };
}

/**
 * What is in a set of files, in words: "Python", "JavaScript, CSS, images",
 * "Java, Gradle". Code first, then text, then other kinds; at most three.
 * One file: its kind ("Notebook", "Model weights").
 */
export function whatOf(paths: readonly string[]): string {
  if (paths.length === 0) return '';
  const kinds = new Map<string, { n: number; rank: number }>();
  for (const p of paths) {
    const k = kindWord(p);
    const e = kinds.get(k.word) ?? { n: 0, rank: k.rank };
    e.n++;
    kinds.set(k.word, e);
  }
  const words = [...kinds.entries()]
    .sort((a, b) => a[1].rank - b[1].rank || b[1].n - a[1].n || a[0].localeCompare(b[0]))
    .map(([w]) => w);
  const first = words[0] ?? '';
  if (paths.length === 1) {
    if (first === 'Notebooks') return 'Notebook';
    if (first === 'other files') return 'A file';
    return capital(first);
  }
  return capital(words.slice(0, 3).join(', '));
}

// ---- The rows of Home ---------------------------------------------------------------------------------

/** A top folder of the repo from the scan. */
export interface District {
  name: string;
  files: number;
  bytes: number;
}

/** The commits of the top folders in the last weeks (the kernel call git.activity). */
export interface Activity {
  weeks: number;
  /** The end of the last week (ISO). */
  end?: string;
  folders: ReadonlyArray<{ name: string; counts: readonly number[] }>;
}

/** The commits of each week, the oldest first. null: a week whose commits Moss does not know. */
export type Weeks = ReadonlyArray<number | null>;

/** A row of Home: a top folder, a file at the root, or all the files at the root. */
export interface Row {
  /** Unique in Home: "dir:api", "file:app.py", "root". */
  key: string;
  kind: 'dir' | 'file' | 'root';
  /** The path in the repo: "api", "app.py", "" for the files at the root. */
  path: string;
  /** "api/", "app.py", "Files at the root". */
  name: string;
  /** What is in it, in words. */
  what: string;
  files: number;
  bytes: number;
  /** Its commits in each of the last weeks, or null when Moss does not know them. */
  weeks: Weeks | null;
}

/** The rows of one IDE: the whole project (part null), or a part. */
export interface RowGroup {
  ide: IdeId;
  part: Part | null;
  rows: Row[];
}

/**
 * The files at the root show one by one in a small repo: twelve files at
 * most, with code among them or few top folders. Else one row holds them.
 */
export function rootOneByOne(rootFiles: number, rootHasCode: boolean, topFolders: number): boolean {
  return rootFiles > 0 && rootFiles <= 12 && (rootHasCode || topFolders < 4);
}

/** The weeks of a folder from git.activity: a folder with no commits has zeros. */
function weeksOfFolder(activity: Activity | null, name: string): Weeks | null {
  if (!activity) return null;
  const row = activity.folders.find((f) => f.name === name);
  return row ? [...row.counts] : Array<number>(activity.weeks).fill(0);
}

/**
 * The rows of Home, in groups: the whole project first (its files at the
 * root first in a small repo, then its folders with the most files first),
 * then each part. Also the folders at the root that Rumi does not read.
 */
export function buildRows(input: {
  districts: readonly District[];
  /** The names of the files of the repo, or null when they did not load. */
  paths: readonly string[] | null;
  /** The files at the root with their sizes (fs.list), or null when they did not load. */
  rootFiles: ReadonlyArray<{ name: string; size: number }> | null;
  /** The names of the folders at the root (fs.list), or null. */
  rootDirs: readonly string[] | null;
  activity: Activity | null;
  /** The commits of the files at the root (rootWeeksOf), when Moss read them. */
  rootWeeks: RootWeeks | null;
  best: IdeId;
  parts: readonly Part[];
}): { groups: RowGroup[]; skipped: string[]; oneByOne: boolean } {
  const byTop = new Map<string, string[]>();
  for (const p of input.paths ?? []) {
    const top = topOf(p);
    const list = byTop.get(top);
    if (list) list.push(p);
    else byTop.set(top, [p]);
  }
  const folders = input.districts.filter((d) => d.name !== '');
  const rootDistrict = input.districts.find((d) => d.name === '');
  const rootPaths = byTop.get('') ?? [];
  const rootList = input.rootFiles ?? rootPaths.map((p) => ({ name: p, size: 0 }));
  const oneByOne = rootOneByOne(
    rootList.length,
    rootList.some((f) => kindOf(f.name)?.code === true),
    folders.length,
  );
  const partOf = new Map<string, IdeId>();
  for (const part of input.parts) for (const f of part.folders) partOf.set(f, part.ide);

  const dirRows: Row[] = folders
    .map((d) => ({
      key: `dir:${d.name}`,
      kind: 'dir' as const,
      path: d.name,
      name: `${d.name}/`,
      what: whatOf(byTop.get(d.name) ?? []),
      files: d.files,
      bytes: d.bytes,
      weeks: weeksOfFolder(input.activity, d.name),
    }))
    .sort((a, b) => b.files - a.files || a.path.localeCompare(b.path));

  const rootRows: Row[] = [];
  if (oneByOne) {
    const ranked = [...rootList].sort(
      (a, b) => kindWord(a.name).rank - kindWord(b.name).rank || a.name.localeCompare(b.name),
    );
    for (const f of ranked)
      rootRows.push({
        key: `file:${f.name}`,
        kind: 'file',
        path: f.name,
        name: f.name,
        what: whatOf([f.name]),
        files: 1,
        bytes: f.size,
        weeks: input.rootWeeks?.each.get(f.name) ?? null,
      });
  } else if (rootDistrict || rootList.length > 0) {
    rootRows.push({
      key: 'root',
      kind: 'root',
      path: '',
      name: 'Files at the root',
      what: whatOf(rootList.map((f) => f.name)),
      files: rootDistrict?.files ?? rootList.length,
      bytes: rootDistrict?.bytes ?? rootList.reduce((n, f) => n + f.size, 0),
      weeks: input.rootWeeks?.all ?? null,
    });
  }

  const project = oneByOne
    ? [...rootRows, ...dirRows.filter((r) => !partOf.has(r.path))]
    : [...dirRows.filter((r) => !partOf.has(r.path)), ...rootRows];
  const groups: RowGroup[] = [];
  if (project.length > 0) groups.push({ ide: input.best, part: null, rows: project });
  for (const part of input.parts) {
    const rows = dirRows.filter((r) => partOf.get(r.path) === part.ide);
    if (rows.length > 0) groups.push({ ide: part.ide, part, rows });
  }
  const known = new Set(input.districts.map((d) => d.name));
  const skipped = (input.rootDirs ?? [])
    .filter((name) => TOOL_DIRS.has(name) && !known.has(name))
    .sort((a, b) => a.localeCompare(b));
  return { groups, skipped, oneByOne };
}

// ---- The weeks ---------------------------------------------------------------------------------------

export const WEEK_MS = 7 * 24 * 3600_000;
const DAY_MS = 24 * 3600_000;

/**
 * The commits of each of `n` weeks that end at `end` (ms), the oldest first,
 * from the dates of the commits. `full`: the dates hold each commit of these
 * weeks. Else the weeks up to the week of the oldest date are not known
 * (null): the list stopped there.
 */
export function weeksOf(
  dates: readonly string[],
  end: number,
  n: number,
  full: boolean,
): (number | null)[] {
  const out: (number | null)[] = Array<number | null>(n).fill(0);
  let oldest = Number.POSITIVE_INFINITY;
  for (const d of dates) {
    const t = Date.parse(d);
    if (Number.isNaN(t)) continue;
    oldest = Math.min(oldest, t);
    const back = Math.floor((end - t) / WEEK_MS);
    if (back < 0 || back >= n) continue;
    const i = n - 1 - back;
    out[i] = (out[i] ?? 0) + 1;
  }
  if (!full && Number.isFinite(oldest)) {
    const back = Math.floor((end - oldest) / WEEK_MS);
    for (let i = 0; i <= n - 1 - back; i++) out[i] = null;
  }
  return out;
}

/** The commits of one file (git.log of its path). `full`: the log holds all its commits (it did not stop at its limit). */
export interface FileLog {
  commits: ReadonlyArray<{ hash: string; date: string }>;
  full: boolean;
}

/**
 * The weeks of the files at the root: of each file, and of all of them (a
 * commit of two files counts once). Keyed by the name of the file in a Map:
 * a file can be named "constructor", "toString" or "__proto__".
 */
export interface RootWeeks {
  each: ReadonlyMap<string, Weeks>;
  /** Null when Moss did not read the log of each file. */
  all: Weeks | null;
}

export function rootWeeksOf(
  logs: ReadonlyMap<string, FileLog>,
  names: readonly string[],
  end: number,
  n: number,
): RootWeeks {
  const each = new Map<string, Weeks>();
  const seen = new Map<string, string>();
  let complete = true;
  const unknown = new Set<number>();
  for (const name of names) {
    const log = logs.get(name);
    if (!log) {
      complete = false;
      continue;
    }
    const dates = log.commits.map((c) => c.date);
    const weeks = weeksOf(dates, end, n, log.full);
    each.set(name, weeks);
    weeks.forEach((w, i) => {
      if (w === null) unknown.add(i);
    });
    for (const c of log.commits) seen.set(c.hash, c.date);
  }
  if (!complete) return { each, all: null };
  const all = weeksOf([...seen.values()], end, n, true).map((w, i) => (unknown.has(i) ? null : w));
  return { each, all };
}

/**
 * The logs of the files at the root, keyed by the name of the file in a Map
 * (a file can be named "__proto__"). `read` gives the commits of one file,
 * or null when git cannot; `limit` is the most commits that it gives. Three
 * at a time: each one is a small git command.
 */
export async function rootLogsOf(
  names: readonly string[],
  read: (path: string) => Promise<ReadonlyArray<{ hash: string; date: string }> | null>,
  limit: number,
): Promise<Map<string, FileLog>> {
  const out = new Map<string, FileLog>();
  for (let i = 0; i < names.length; i += 3) {
    const batch = names.slice(i, i + 3);
    const logs = await Promise.all(
      batch.map((path) =>
        read(path).then(
          (log) => ({ path, log }),
          () => ({ path, log: null }),
        ),
      ),
    );
    for (const { path, log } of logs)
      if (log) out.set(path, { commits: log, full: log.length < limit });
  }
  return out;
}

/** The labels of the weeks: the day each one starts ("Oct 3"), and "This week" for the last. */
export function weekLabels(end: number, n: number): string[] {
  return Array.from({ length: n }, (_, i) =>
    i === n - 1
      ? 'This week'
      : new Date(end - (n - i) * WEEK_MS).toLocaleDateString('en-US', {
          month: 'short',
          day: 'numeric',
        }),
  );
}

/** The last change from the weeks: "this week", "last week", "3 weeks ago", or null when Moss does not know. */
export function lastChange(weeks: Weeks | null): string | null {
  if (!weeks || weeks.length === 0) return null;
  for (let i = weeks.length - 1; i >= 0; i--) {
    const c = weeks[i];
    if (c === null || c === undefined) return null;
    if (c > 0) {
      const back = weeks.length - 1 - i;
      return back === 0 ? 'this week' : back === 1 ? 'last week' : `${back} weeks ago`;
    }
  }
  return `not in ${weeks.length} weeks`;
}

/** The sum of the known weeks, and whether some weeks are not known. */
export function sumWeeks(weeks: Weeks): { total: number; partial: boolean } {
  let total = 0;
  let partial = false;
  for (const c of weeks) {
    if (c === null) partial = true;
    else total += c;
  }
  return { total, partial };
}

/** How long ago a time was, in words: "today", "yesterday", "2 days ago", "3 weeks ago", "5 months ago". */
export function agoText(then: number, now: number): string {
  const day = (t: number) => {
    const d = new Date(t);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  };
  const days = Math.round((day(now) - day(then)) / DAY_MS);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 14) return `${days} days ago`;
  if (days < 60) return `${Math.round(days / 7)} weeks ago`;
  const months = Math.round(days / 30.44);
  if (months < 12) return `${months} months ago`;
  const years = Math.round(days / 365.25);
  return years <= 1 ? 'a year ago' : `${years} years ago`;
}

/** A commit of git.graph. */
export interface GraphCommit {
  hash: string;
  parents: readonly string[];
  date: string;
  refs: readonly string[];
}

/**
 * The dates of the commits of the branch in front (HEAD and its parents) in
 * a list of commits of all branches (git.graph), the newest first; null
 * when HEAD is not in the list.
 */
export function headDates(commits: readonly GraphCommit[]): string[] | null {
  const byHash = new Map(commits.map((c) => [c.hash, c]));
  const head = commits.find((c) => c.refs.some((r) => r === 'HEAD' || r.startsWith('HEAD ->')));
  if (!head) return null;
  const seen = new Set<string>();
  const stack = [head.hash];
  const dates: string[] = [];
  while (stack.length > 0) {
    const h = stack.pop() as string;
    if (seen.has(h)) continue;
    seen.add(h);
    const c = byHash.get(h);
    if (!c) continue;
    dates.push(c.date);
    stack.push(...c.parents);
  }
  return dates.sort((a, b) => Date.parse(b) - Date.parse(a));
}

/** The commits of the branch in the last weeks: their number, each week, and the time of the last one. */
export interface CommitFacts {
  /** The commits that Moss counted in the weeks. */
  total: number;
  /** True when there are more than `total` (some weeks are not known). */
  more: boolean;
  weeks: Weeks;
  /** The time of the last commit (ms), or null when the branch has none. */
  last: number | null;
}

export function commitFacts(
  dates: readonly string[],
  full: boolean,
  end: number,
  n: number,
): CommitFacts {
  const weeks = weeksOf(dates, end, n, full);
  let total = 0;
  for (const d of dates) {
    const back = Math.floor((end - Date.parse(d)) / WEEK_MS);
    if (back >= 0 && back < n) total++;
  }
  const times = dates.map((d) => Date.parse(d)).filter((t) => !Number.isNaN(t));
  return {
    total,
    more: weeks.some((w) => w === null),
    weeks,
    last: times.length > 0 ? Math.max(...times) : null,
  };
}

// ---- The words of Home -----------------------------------------------------------------------------------

const nameOfIde = (id: IdeId) => ideDef(id).name;

/** A test file or a folder of tests, by name. */
const TESTS = /(^|\/)(tests?|__tests__|spec)\/|(\.|_)(test|spec)\.[a-z]+$|(^|\/)test_[^/]+$/i;

/** The kinds of files that never make a second language, in the words of "Why one IDE". */
const NOT_LANGUAGE: ReadonlyArray<{ word: string; test: (p: string) => boolean }> = [
  { word: 'HTML', test: (p) => kindOf(p)?.lang === 'HTML' },
  { word: 'CSS', test: (p) => kindOf(p)?.lang === 'CSS' },
  { word: 'images', test: (p) => kindWord(p).word === 'images' },
  { word: 'JSON', test: (p) => kindOf(p)?.lang === 'JSON' },
  { word: 'YAML', test: (p) => kindOf(p)?.lang === 'YAML' },
  { word: 'Markdown', test: (p) => kindOf(p)?.lang === 'Markdown' },
];

/**
 * The reason for the IDE of the project, in one line: "Python with a
 * notebook and a small web app.", "A TypeScript project with Java and Python parts."
 */
export function reasonOf(shape: Shape, paths: readonly string[]): string {
  const main = shape.main;
  if (!main) return 'No code that Moss knows: text, data and settings.';
  if (shape.parts.length === 1) {
    const lang = shape.parts[0]?.lang ?? '';
    return `A ${main.lang} project with ${/^([AEIOU]|R\b|SQL\b)/.test(lang) ? 'an' : 'a'} ${lang} part.`;
  }
  if (shape.parts.length > 1)
    return `A ${main.lang} project with ${listWords(shape.parts.map((p) => p.lang))} parts.`;
  const extras: string[] = [];
  const nb = shape.notebooks.length;
  if (nb > 0 && main.family === 'python') extras.push(nb === 1 ? 'a notebook' : `${nb} notebooks`);
  const web =
    main.family !== 'web' &&
    paths.some((p) => {
      const l = kindOf(p)?.lang;
      return l === 'HTML' || l === 'CSS';
    });
  if (web) extras.push('a small web app');
  if (paths.some((p) => TESTS.test(p))) extras.push('tests');
  if (main.family === 'jvm') {
    const names = paths.map((p) => nameOf(p).toLowerCase());
    if (names.some((n) => /^build\.gradle(\.kts)?$/.test(n))) extras.push('a Gradle build');
    else if (names.includes('pom.xml')) extras.push('a Maven build');
  }
  if (extras.length > 0) return `${main.lang} with ${listWords(extras)}.`;
  return `${main.lang}, in ${count(shape.code, 'code file')}.`;
}

/** "Why one IDE" or "Why parts", in one plain line. */
export function whyOf(
  shape: Shape,
  paths: readonly string[],
  best: IdeId,
): { title: string; text: string } {
  const main = shape.main;
  const ide = nameOfIde(best);
  if (shape.parts.length > 0) {
    const langs = listWords(shape.parts.map((p) => p.lang));
    const one = shape.parts.length === 1;
    return {
      title: 'Why parts',
      text: one
        ? `${langs} is a large share of the code, in its own folders, so it gets the IDE that fits it. ${ide} stays the IDE for the project.`
        : `${langs} are large shares of the code, each in its own folders, so each gets the IDE that fits it. ${ide} stays the IDE for the project.`,
    };
  }
  if (!main) {
    return {
      title: 'Why one IDE',
      text: `The repo has no code that Moss knows. ${ide} opens any file.`,
    };
  }
  const n = shape.code;
  const nb = shape.notebooks.length;
  const sentences: string[] = [
    main.files === n
      ? n === 1
        ? `${main.lang} is the language of the one code file.`
        : `${main.lang} is the language of all ${n} code files${nb > 0 && main.family === 'python' ? ' (a notebook is Python too)' : ''}.`
      : `${main.lang} is the language of ${main.files} of the ${n} code files${nb > 0 && main.family === 'python' ? ` (${nb === 1 ? 'the notebook is' : 'the notebooks are'} Python too)` : ''}.`,
  ];
  for (const p of shape.alsoFits)
    sentences.push(`${p.lang} in ${listWords(p.folders.map((f) => `${f}/`))} opens in ${ide} too.`);
  if (shape.mixed.length > 0)
    sentences.push(
      `${listWords(shape.mixed)} ${shape.mixed.length === 1 ? 'shares' : 'share'} the folders of ${main.lang}, so one IDE fits the code.`,
    );
  const others = NOT_LANGUAGE.filter((k) => paths.some(k.test))
    .map((k) => k.word)
    .slice(0, 3);
  const large = new Set([...shape.mixed, ...shape.alsoFits.map((p) => p.lang)]);
  const small = shape.langs
    .filter(
      (l) =>
        l.lang !== 'Notebooks' &&
        FAMILY.get(l.lang) !== main.family &&
        !large.has(l.lang) &&
        !shape.alsoFits.some((p) => p.family === FAMILY.get(l.lang)),
    )
    .map((l) => `a little ${l.lang}`);
  const notMain = [...others, ...small];
  if (notMain.length > 0)
    sentences.push(
      `${capital(listWords(notMain))} ${notMain.length === 1 && !others[0]?.endsWith('s') ? 'does' : 'do'} not make a second language.`,
    );
  return { title: 'Why one IDE', text: sentences.join(' ') };
}

/** The facts of the languages: the main one in large type, the others in a line. */
export function languageFact(shape: Shape): { big: string; pct: string | null; sub: string } {
  const main = shape.main;
  if (!main) return { big: 'No code', pct: null, sub: 'Text, data and settings' };
  const pct = (share: number) => `${Math.max(1, Math.round(share * 100))}%`;
  const word = (l: Lang) => (l.lang === 'Notebooks' ? 'notebooks' : l.lang);
  if (shape.parts.length > 0) {
    const mainShare = shape.langs.find((l) => l.lang === main.lang)?.share ?? 0;
    return {
      big: main.lang,
      pct: pct(mainShare),
      sub: shape.langs
        .filter((l) => l.lang !== main.lang)
        .slice(0, 4)
        .map((l) => `${word(l)} ${pct(l.share)}`)
        .join(' · '),
    };
  }
  const own = shape.langs.find((l) => l.lang === main.lang)?.files ?? main.files;
  const nb = main.family === 'python' ? shape.notebooks.length : 0;
  const first = `${count(own, 'file')}${nb > 0 ? ` and ${nb === 1 ? 'a notebook' : `${nb} notebooks`}` : ''}`;
  const rest = shape.langs
    .filter((l) => l.lang !== main.lang && !(nb > 0 && l.lang === 'Notebooks'))
    .slice(0, 2)
    .map((l) =>
      l.lang === 'Notebooks' ? count(l.files, 'notebook') : count(l.files, `${l.lang} file`),
    );
  return { big: main.lang, pct: null, sub: [first, ...rest].join(' · ') };
}

/** The honest note of an IDE that is not the best fit: "train.ipynb opens here", "No Java here". */
export function quietNote(ide: IdeId, shape: Shape): string {
  const files = (lang: string) => shape.langs.find((l) => l.lang === lang)?.files ?? 0;
  if (ide === 'zeal') {
    const nb = shape.notebooks;
    if (nb.length === 0) return 'No notebooks here';
    return nb.length === 1
      ? `${nameOf(nb[0] as string)} opens here`
      : `The ${nb.length} notebooks open here`;
  }
  if (ide === 'gusto') {
    const n = files('Java') + files('Kotlin');
    return n === 0 ? 'No Java here' : `${count(n, 'Java file')} ${n === 1 ? 'opens' : 'open'} here`;
  }
  if (ide === 'atman') {
    const n = files('Python');
    return n === 0
      ? 'No Python here'
      : `${count(n, 'Python file')} ${n === 1 ? 'runs' : 'run'} here`;
  }
  return '';
}

/** A part in words: "Java, with a Gradle build, 6 files". */
export function partWords(part: Part, files: number): string {
  return `${part.lang}${part.build ? `, with a ${part.build} build` : ''}, ${count(files, 'file')}`;
}

/** The caption of a group of rows: "The whole project · Atman · 10", "Java · Gusto · 2". */
export function groupLabel(group: RowGroup, split: boolean): string {
  const who = group.part ? group.part.lang : split ? 'The project' : 'The whole project';
  return `${who} · ${nameOfIde(group.ide)} · ${group.rows.length}`;
}

/** The files of a group, for the tag of its envelope. */
export function groupFiles(group: RowGroup): number {
  return group.rows.reduce((n, r) => n + r.files, 0);
}

// ---- The largest file -------------------------------------------------------------------------------------

/** A large file: one megabyte or more. */
export const LARGE = 1024 * 1024;

/** The top folders that can hold a large file (their size is one megabyte or more), the largest first. */
export function largeFolders(districts: readonly District[]): District[] {
  return districts
    .filter((d) => d.name !== '' && d.bytes >= LARGE)
    .sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
}

/** The largest file in words: "weights.h5 is 15 MB", or "No large files". */
export function largestText(file: { name: string; bytes: number } | null): string {
  if (!file || file.bytes < LARGE) return 'No large files';
  return `${nameOf(file.name)} is ${sizeText(file.bytes)}`;
}

// ---- The path of a thread -------------------------------------------------------------------------------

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

/**
 * The path of a thread from `from` to `to` that turns in a gutter: along to
 * the gutter, down or up the gutter, then into `to`. Its corners are round.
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
