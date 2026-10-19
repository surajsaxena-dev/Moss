/**
 * The collections of Pulse: a folder with a `collection.pulse` file and its
 * versions, each a folder with a `version.pulse` file.
 *
 *     api/payments/
 *       collection.pulse        name, description, place (the default place)
 *       collection.pre.js       optional scripts: before and after a request
 *       local.values            a place, as in any folder
 *       v1/
 *         version.pulse         status = current | previous, basePath = /v1, notes
 *         version.pre.js        optional scripts of the version
 *         create-payment.http
 *         _snapshots/2026-10-18-before-launch.pulsesnap
 *       v2/ …
 *
 * - A `.pulse` file has `key = value` lines, as a `.values` file. Pulse
 *   skips the keys it does not know.
 * - A folder of requests with no `collection.pulse` is a loose set, as before.
 * - A `_snapshots` folder is never a set, a version or a collection.
 * - A request of a version takes a value from the values of the run, then the
 *   request, then `version.pulse`, then the nearest place file.
 *
 * All functions here are pure.
 */
import { type LineDiff, lineDiff } from '../linediff.ts';
import { baseOf, dirOf, HIDDEN, isRequestPath, parseRequest, parseValues } from './format.ts';
import { type DiffMarks, jsonDiff, parseJson } from './json.ts';
import type { RequestSet } from './repo.ts';

const COLLECTION_FILE = 'collection.pulse';
const VERSION_FILE = 'version.pulse';
const SNAPSHOTS = '_snapshots';
const SNAP_EXT = '.pulsesnap';

/** The order of names as people read them (v2 before v10), as repo.ts sorts a set. */
const byName = (a: string, b: string) =>
  a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' });

/** A path in a folder ("" is the root of the repo). */
const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);

/** The day of a date on this computer: "2026-10-18". */
function dayOf(at: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

// ---- Paths ---------------------------------------------------------------------------------------

/** True for a `_snapshots` folder, a path under one, or a `.pulsesnap` file. */
export function isSnapshotPath(path: string): boolean {
  return /(^|\/)_snapshots(\/|$)/.test(path) || path.toLowerCase().endsWith(SNAP_EXT);
}

/** True for a `collection.pulse` or a `version.pulse` file (not one in a `_snapshots` folder). */
export function isPulseMetaPath(path: string): boolean {
  const name = baseOf(path);
  return (name === COLLECTION_FILE || name === VERSION_FILE) && !isSnapshotPath(path);
}

/** The sets of a repo as setsOf (repo.ts) reads them, with no request of a `_snapshots` folder. */
export function setsExcludingSnapshots(paths: readonly string[]): RequestSet[] {
  const by = new Map<string, string[]>();
  for (const p of paths) {
    if (!isRequestPath(p) || isSnapshotPath(p)) continue;
    const d = dirOf(p);
    by.set(d, [...(by.get(d) ?? []), p]);
  }
  return [...by.entries()]
    .map(([dir, files]) => ({
      dir,
      name: dir ? baseOf(dir) : 'requests',
      files: files.sort(byName),
    }))
    .sort((a, b) => byName(a.dir, b.dir));
}

// ---- The .pulse files ----------------------------------------------------------------------------

export type VersionStatus = 'current' | 'previous';

export interface CollectionMeta {
  name: string | null;
  description: string | null;
  /** The default place of the collection, for example "staging". */
  place: string | null;
}

export interface VersionMeta {
  /** The status as written, or null when the file has none (or a word Pulse does not know). */
  status: VersionStatus | null;
  basePath: string | null;
  notes: string | null;
  /**
   * The values that the file gives to its requests: basePath and each other
   * key. status and notes describe the version and give no value, so a
   * {{status}} of a request still comes from the place.
   */
  values: Map<string, string>;
}

/** The keys of version.pulse that describe the version and give no value. */
const VERSION_ONLY = new Set(['status', 'notes']);

/** Read a `collection.pulse` file. An empty value counts as none. */
export function parseCollectionMeta(text: string): CollectionMeta {
  const { values } = parseValues(text);
  return {
    name: values.get('name') || null,
    description: values.get('description') || null,
    place: values.get('place') || null,
  };
}

/** Read a `version.pulse` file. An empty value counts as none. */
export function parseVersionMeta(text: string): VersionMeta {
  const { values } = parseValues(text);
  const status = values.get('status')?.toLowerCase();
  return {
    status: status === 'current' || status === 'previous' ? status : null,
    basePath: values.get('basePath') || null,
    notes: values.get('notes') || null,
    values: new Map([...values].filter(([k]) => !VERSION_ONLY.has(k))),
  };
}

/**
 * Set some keys of a `key = value` text with the least change. The line of
 * a key changes in place (the last line of the key, the one that wins), a
 * new key goes after the last line, and null removes each line of the key.
 * The other lines and the comments stay as they are.
 */
export function setKeys(text: string, updates: Readonly<Record<string, string | null>>): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text === '' ? [] : text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const keyOf = (raw: string) => /^([A-Za-z_][\w.-]*)\s*=/.exec(raw.trim())?.[1] ?? null;
  const drop = new Set<number>();
  const added: string[] = [];
  for (const [key, value] of Object.entries(updates)) {
    const at: number[] = [];
    lines.forEach((raw, i) => {
      if (keyOf(raw) === key) at.push(i);
    });
    if (value === null) {
      for (const i of at) drop.add(i);
      continue;
    }
    // A value is one line: a line break would write a key of its own.
    const line = `${key} = ${value.replace(/[\r\n]+/g, ' ').trim()}`;
    const last = at[at.length - 1];
    if (last === undefined) added.push(line);
    else lines[last] = line;
  }
  // The new keys go after the last line with text, before the empty lines at the end.
  let end = lines.length;
  while (end > 0 && (lines[end - 1] as string).trim() === '') end--;
  const out: string[] = [];
  lines.forEach((line, i) => {
    if (i === end) out.push(...added);
    if (!drop.has(i)) out.push(line);
  });
  if (end === lines.length) out.push(...added);
  return out.length === 0 ? '' : `${out.join(eol)}${eol}`;
}

// ---- Collections and versions --------------------------------------------------------------------

export interface Version {
  dir: string;
  /** The name of its folder, for example "v2". */
  name: string;
  status: VersionStatus;
  basePath: string | null;
  notes: string | null;
  /** The paths of its requests (the `.http` files directly in its folder), in the order of their names. */
  requests: string[];
  /** The paths of version.pre.js and version.post.js, when they are there. */
  scripts: { pre: string | null; post: string | null };
  /** The paths of its `.pulsesnap` files, the newest first (by file name). */
  snapshots: string[];
}

export interface Collection {
  dir: string;
  /** The name in collection.pulse, or the name of its folder. */
  name: string;
  description: string | null;
  /** The default place. */
  place: string | null;
  /** Its versions, in the order of their names (v2 before v10): the last one is the newest. */
  versions: Version[];
  /** The paths of collection.pre.js and collection.post.js, when they are there. */
  scripts: { pre: string | null; post: string | null };
}

/** The scripts of a folder: "<stem>.pre.js" and "<stem>.post.js". */
function scriptsOf(
  dir: string,
  stem: string,
  have: ReadonlySet<string>,
): { pre: string | null; post: string | null } {
  const at = (when: string) => {
    const p = join(dir, `${stem}.${when}.js`);
    return have.has(p) ? p : null;
  };
  return { pre: at('pre'), post: at('post') };
}

/**
 * The collections of a repo and its loose sets.
 *
 * - A collection is a folder with a `collection.pulse` file.
 * - Its versions are its direct subfolders with a `version.pulse` file, in
 *   the order of their names. A version with no status is current when it is
 *   the newest (the last), else previous.
 * - A version holds the requests directly in its folder. Each other folder of
 *   requests is a loose set (a subfolder of a version too), so no request
 *   goes missing from the lists.
 * - Pulse skips each path in a `_snapshots` folder, but the `.pulsesnap`
 *   files of a version show in its snapshots.
 *
 * `texts` holds the texts of the `.pulse` files (by path). A file with no
 * text reads as an empty file.
 */
export function collectionsOf(
  paths: readonly string[],
  texts: ReadonlyMap<string, string>,
): { collections: Collection[]; looseSets: RequestSet[] } {
  const live: string[] = [];
  const snaps = new Map<string, string[]>();
  for (const p of paths) {
    if (!isSnapshotPath(p)) {
      live.push(p);
      continue;
    }
    const folder = dirOf(p);
    if (baseOf(folder) === SNAPSHOTS && p.toLowerCase().endsWith(SNAP_EXT)) {
      const v = dirOf(folder);
      snaps.set(v, [...(snaps.get(v) ?? []), p]);
    }
  }
  const have = new Set(live);
  const dirsWith = (file: string) => [
    ...new Set(live.filter((p) => baseOf(p) === file).map(dirOf)),
  ];
  const sets = setsExcludingSnapshots(live);
  const filesOf = new Map(sets.map((s) => [s.dir, s.files]));
  const versionDirs = dirsWith(VERSION_FILE);
  const owned = new Set<string>();

  const collections = dirsWith(COLLECTION_FILE)
    .sort(byName)
    .map((dir): Collection => {
      const meta = parseCollectionMeta(texts.get(join(dir, COLLECTION_FILE)) ?? '');
      const found = versionDirs
        .filter((v) => v !== dir && dirOf(v) === dir)
        .sort((a, b) => byName(baseOf(a), baseOf(b)));
      const versions = found.map((vdir, i): Version => {
        owned.add(vdir);
        const vm = parseVersionMeta(texts.get(join(vdir, VERSION_FILE)) ?? '');
        return {
          dir: vdir,
          name: baseOf(vdir),
          status: vm.status ?? (i === found.length - 1 ? 'current' : 'previous'),
          basePath: vm.basePath,
          notes: vm.notes,
          requests: [...(filesOf.get(vdir) ?? [])],
          scripts: scriptsOf(vdir, 'version', have),
          snapshots: [...(snaps.get(vdir) ?? [])].sort((a, b) => byName(baseOf(b), baseOf(a))),
        };
      });
      return {
        dir,
        name: meta.name ?? (dir ? baseOf(dir) : 'requests'),
        description: meta.description,
        place: meta.place,
        versions,
        scripts: scriptsOf(dir, 'collection', have),
      };
    });

  return { collections, looseSets: sets.filter((s) => !owned.has(s.dir)) };
}

/**
 * The collection and the version of a request, or null for a request of a
 * loose set. A request that is not saved yet (a paste) belongs to the
 * version of its folder.
 */
export function versionOf(
  collections: readonly Collection[],
  requestPath: string,
): { collection: Collection; version: Version } | null {
  for (const collection of collections)
    for (const version of collection.versions)
      if (version.requests.includes(requestPath)) return { collection, version };
  const dir = dirOf(requestPath);
  for (const collection of collections)
    for (const version of collection.versions)
      if (version.dir === dir) return { collection, version };
  return null;
}

// ---- A new version -------------------------------------------------------------------------------

/** The version number of a base path, one higher: "/v2" → "/v3", "/api/v2" → "/api/v3". */
function raiseBasePath(basePath: string | null, next: number): string {
  if (!basePath) return `/v${next}`;
  const parts = basePath.split('/');
  for (let i = parts.length - 1; i >= 0; i--) {
    const m = /^(v)(\d+)$/i.exec(parts[i] as string);
    if (m) {
      parts[i] = `${m[1]}${Number(m[2]) + 1}`;
      return parts.join('/');
    }
  }
  // A base path with no version number (a header picks the version, say) stays.
  return basePath;
}

/**
 * The name and the base path of the next version, from the newest one: "v2"
 * gives "v3" and "/v2" gives "/v3". A base path with no version number stays;
 * no base path gives "/v3". Null when the collection has no version yet.
 */
export function nextVersion(
  c: Collection,
): { name: string; basePath: string; from: Version } | null {
  const from = c.versions[c.versions.length - 1];
  if (!from) return null;
  const m = /^(\D*)(\d+)/.exec(from.name);
  const prefix = m ? (m[1] as string) : 'v';
  let n = m ? Number(m[2]) + 1 : c.versions.length + 1;
  const taken = new Set(c.versions.map((v) => v.name.toLowerCase()));
  while (taken.has(`${prefix}${n}`.toLowerCase())) n++;
  return { name: `${prefix}${n}`, basePath: raiseBasePath(from.basePath, n), from };
}

/** What is wrong with the name of a new version, or null when it is fine. */
export function versionNameProblem(c: Collection, name: string): string | null {
  const n = name.trim();
  if (n === '') return 'Write a name for the version, for example v3.';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(n) || n.includes('..'))
    return 'Use letters, digits, dots, dashes and underscores in the name of a version.';
  if (c.versions.some((v) => v.name.toLowerCase() === n.toLowerCase()))
    return `${c.name} has a version ${n} already.`;
  return null;
}

export interface VersionPlan {
  /** Copy the folder of the newest version (fs.copy). */
  copy: { from: string; to: string };
  /** Remove these after the copy: the copied `_snapshots` folder. */
  remove: string[];
  /** Write these after the copy: the new version.pulse, and the old one when it turns previous. */
  writes: Array<{ path: string; text: string }>;
}

/**
 * The plan of a new version: copy the folder of the newest version, remove
 * the snapshots of the copy, and write its version.pulse (status = current,
 * the base path, a note "Copied from v2 on 2026-10-19"). The other lines of
 * the old version.pulse stay in the new one. With markPrevious, the old
 * version.pulse turns previous; only its status line changes.
 *
 * `texts` holds the text of the old version.pulse (the map of collectionsOf).
 * It throws a plain message when the collection has no version, the name is
 * not right, or the text of the old version.pulse is not in `texts`.
 */
export function newVersionPlan(
  c: Collection,
  opts: { name: string; basePath: string; markPrevious: boolean; at?: Date },
  texts: ReadonlyMap<string, string>,
): VersionPlan {
  const from = c.versions[c.versions.length - 1];
  if (!from) throw new Error(`${c.name} has no version to copy yet.`);
  const name = opts.name.trim();
  const problem = versionNameProblem(c, name);
  if (problem) throw new Error(problem);
  const basePath = opts.basePath.trim();
  if (/[\r\n]/.test(basePath)) throw new Error('Write the base path on one line.');
  const fromFile = join(from.dir, VERSION_FILE);
  const old = texts.get(fromFile);
  if (old === undefined) throw new Error(`Pulse needs the text of ${fromFile} first.`);
  const to = join(c.dir, name);
  const writes = [
    {
      path: join(to, VERSION_FILE),
      text: setKeys(old, {
        status: 'current',
        basePath: basePath || null,
        notes: `Copied from ${from.name} on ${dayOf(opts.at ?? new Date())}`,
      }),
    },
  ];
  if (opts.markPrevious) {
    const text = setKeys(old, { status: 'previous' });
    if (text !== old) writes.push({ path: fromFile, text });
  }
  return {
    copy: { from: from.dir, to },
    remove: from.snapshots.length > 0 ? [join(to, SNAPSHOTS)] : [],
    writes,
  };
}

// ---- A new collection ----------------------------------------------------------------------------

export interface CollectionPlan {
  /** The new files: collection.pulse and the version.pulse of the first version. */
  writes: Array<{ path: string; text: string }>;
  /** The files of the folder that go into the first version (a copy, then the old file to the trash). */
  moves: Array<{ from: string; to: string }>;
}

/**
 * The plan of a new collection in a folder, with its first version. A loose
 * set can become a collection: its requests and scripts (the files directly
 * in its folder) move into the first version, so their links stay right.
 * Its places (.values) stay in the folder of the collection, where each
 * version still finds them. Throws a plain message for a bad input.
 */
export function newCollectionPlan(
  input: { dir: string; name: string; version: string; basePath: string; move: boolean },
  paths: readonly string[],
): CollectionPlan {
  const dir = input.dir.trim().replace(/^\/+|\/+$/g, '');
  const name = input.name.trim().replace(/\s+/g, ' ');
  const version = input.version.trim();
  const basePath = input.basePath.trim();
  if (name === '') throw new Error('Write a name for the collection.');
  if (name.length > 60) throw new Error('Give the collection a name of 60 characters or less.');
  if (
    dir === '' ||
    dir.split('/').some((p) => p === '' || p === '.' || p === '..' || !/^[\w. -]+$/.test(p))
  )
    throw new Error('Write a folder of the repo, for example requests/payments.');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(version) || version.includes('..'))
    throw new Error('Use letters, digits, dots, dashes and underscores in the name of a version.');
  if (basePath !== '' && !/^\/[^\s?#]*$/.test(basePath))
    throw new Error('A base path starts with "/" and has no space, for example /v1.');
  const have = new Set(paths);
  if (have.has(join(dir, COLLECTION_FILE))) throw new Error(`${dir} is a collection already.`);
  // A collection in a collection would make its versions hard to tell apart.
  for (const p of paths)
    if (
      baseOf(p) === COLLECTION_FILE &&
      (dir === dirOf(p) || dir.startsWith(`${dirOf(p)}/`)) &&
      dirOf(p) !== ''
    )
      throw new Error(`${dir} is inside the collection ${dirOf(p)}.`);
  const vdir = join(dir, version);
  const moves = input.move
    ? paths
        .filter((p) => dirOf(p) === dir && (isRequestPath(p) || /\.js$/i.test(p)))
        .sort(byName)
        .map((from) => ({ from, to: join(vdir, baseOf(from)) }))
    : [];
  for (const m of moves) if (have.has(m.to)) throw new Error(`${m.to} is there already.`);
  return {
    writes: [
      { path: join(dir, COLLECTION_FILE), text: `name = ${name}\n` },
      {
        path: join(vdir, VERSION_FILE),
        text: `status = current\n${basePath ? `basePath = ${basePath}\n` : ''}`,
      },
    ],
    moves,
  };
}

// ---- Values --------------------------------------------------------------------------------------

export type ValueSource = 'run' | 'request' | 'version' | 'place';

export interface ResolvedValue {
  value: string;
  source: ValueSource;
  /** The file of the value: placeFile for a value of the place, versionFile for one of the version. */
  file?: string;
}

/**
 * The values of a request with the layer of each one. The values of the run
 * win, then the request, then version.pulse, then the place (mergeValues of
 * its files). The map lists the values of the run first.
 */
export function resolveValues(layers: {
  run?: ReadonlyMap<string, string>;
  request?: ReadonlyMap<string, string>;
  version?: ReadonlyMap<string, string>;
  place?: ReadonlyMap<string, string>;
  placeFile?: string | null;
  versionFile?: string | null;
}): Map<string, ResolvedValue> {
  const out = new Map<string, ResolvedValue>();
  const add = (
    values: ReadonlyMap<string, string> | undefined,
    source: ValueSource,
    file?: string | null,
  ) => {
    if (!values) return;
    for (const [k, value] of values) {
      if (out.has(k)) continue;
      out.set(k, file ? { value, source, file } : { value, source });
    }
  };
  add(layers.run, 'run');
  add(layers.request, 'request');
  add(layers.version, 'version', layers.versionFile);
  add(layers.place, 'place', layers.placeFile);
  return out;
}

// ---- Snapshots -----------------------------------------------------------------------------------

export interface Snapshot {
  label: string;
  /** When Pulse took it (ISO). */
  at: string;
  /** The text of each file, by its name in the version folder. */
  files: Record<string, string>;
}

/** The most files and bytes (UTF-8, of all the files) of a snapshot. */
const MAX_SNAP_FILES = 500;
const MAX_SNAP_BYTES = 8 * 1024 * 1024;
/** The longest text of a snapshot file: JSON writes a character in up to 6. Most take 1 or 2. */
const MAX_SNAP_TEXT = 4 * MAX_SNAP_BYTES;
const MAX_LABEL = 200;

/** The label as a part of a file name: "Before launch!" → "before-launch". */
function slugOf(label: string): string {
  const s = label
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');
  return s || 'snapshot';
}

/**
 * The file name of a new snapshot: "2026-10-18-before-launch.pulsesnap" (the
 * day on this computer). When `taken` has the name (names or paths), it adds
 * "-2", "-3"…
 */
export function snapshotName(label: string, at: Date, taken?: Iterable<string>): string {
  const names = new Set([...(taken ?? [])].map((t) => baseOf(t).toLowerCase()));
  const stem = `${dayOf(at)}-${slugOf(label)}`;
  let name = `${stem}${SNAP_EXT}`;
  for (let n = 2; names.has(name.toLowerCase()); n++) name = `${stem}-${n}${SNAP_EXT}`;
  return name;
}

/** The text of a snapshot file: JSON with the label, the time and the files (by name). */
export function makeSnapshot(label: string, at: Date, files: Record<string, string>): string {
  const sorted = Object.fromEntries(Object.entries(files).sort(([a], [b]) => byName(a, b)));
  return `${JSON.stringify({ label, at: at.toISOString(), files: sorted }, null, 2)}\n`;
}

/** True for a name that a snapshot may hold: one file of the version folder, no folder in it. */
function safeFileName(name: string): boolean {
  return (
    name !== '' &&
    name !== '.' &&
    name.length <= 255 &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('..') &&
    // biome-ignore lint/suspicious/noControlCharactersInRegex: a control character marks a bad name.
    !/[\u0000-\u001f\u007f]/.test(name) &&
    !HIDDEN.test(name)
  );
}

/** The bytes of a text in UTF-8. */
function utf8Bytes(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Read a snapshot file, or null when it is not one. It is strict: a label and
 * an ISO time as strings, the files as an object of texts, no name with a "/",
 * a "\" or "..", at most 500 files and 8 MB of text. Pulse skips other keys.
 */
export function parseSnapshot(text: string): Snapshot | null {
  if (text.length > MAX_SNAP_TEXT) return null;
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(v)) return null;
  const { label, at, files } = v;
  if (typeof label !== 'string' || label.length > MAX_LABEL) return null;
  if (typeof at !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(at) || !Number.isFinite(Date.parse(at)))
    return null;
  if (!isRecord(files)) return null;
  const entries = Object.entries(files);
  if (entries.length > MAX_SNAP_FILES) return null;
  let bytes = 0;
  for (const [name, body] of entries) {
    if (!safeFileName(name) || typeof body !== 'string') return null;
    bytes += utf8Bytes(body);
    if (bytes > MAX_SNAP_BYTES) return null;
  }
  return { label, at, files: Object.fromEntries(entries) as Record<string, string> };
}

/**
 * The files that a snapshot of a version holds, as paths: the requests
 * (.http), the scripts (.js) and version.pulse, each directly in the version
 * folder. version.pulse is in it: its base path and its notes are part of the
 * version. Subfolders, places (.values) and `_snapshots` are not. The key of
 * a file in the snapshot is its name (baseOf).
 */
export function snapshotFiles(paths: readonly string[], versionDir: string): string[] {
  return paths
    .filter(
      (p) =>
        dirOf(p) === versionDir &&
        !isSnapshotPath(p) &&
        (isRequestPath(p) || /\.js$/i.test(p) || baseOf(p) === VERSION_FILE),
    )
    .sort(byName);
}

export interface SnapshotChange {
  name: string;
  /** M: changed since the snapshot, A: added since (only now), D: only in the snapshot. */
  kind: 'M' | 'A' | 'D';
  /** The lines added and removed since the snapshot (all the lines of an A or a D file). */
  added: number;
  removed: number;
  /** The diff of the lines of an M file (snapshot → now); null for A and D. */
  diff: LineDiff | null;
  /**
   * For a request whose body is JSON in the snapshot and now: the two bodies
   * as JSON texts (a {{value}} outside a string reads as the string
   * "{{value}}", so parseJson takes them) and the marks of jsonDiff.
   */
  json?: { before: string; after: string; marks: DiffMarks };
}

/** The lines of a text as people count them: "" has none, a last line break adds none. */
function lineCount(text: string): number {
  if (text === '') return 0;
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
}

/** A body with each {{value}} outside a string written as a string, so a JSON reader takes it. */
function quoteValues(body: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < body.length; i++) {
    const c = body[i] as string;
    if (inString) {
      out += c;
      if (c === '\\') {
        out += body[i + 1] ?? '';
        i++;
      } else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === '{' && body[i + 1] === '{') {
      const end = body.indexOf('}}', i + 2);
      if (end > 0) {
        out += JSON.stringify(body.slice(i, end + 2));
        i = end + 1;
        continue;
      }
    }
    out += c;
  }
  return out;
}

/** The JSON diff of the bodies of two request texts, when both are JSON and they differ. */
function bodyDiff(before: string, after: string): SnapshotChange['json'] | null {
  const a = parseRequest(before).body;
  const b = parseRequest(after).body;
  if (a === null || b === null || a === b) return null;
  const ta = quoteValues(a);
  const tb = quoteValues(b);
  const ja = parseJson(ta);
  const jb = parseJson(tb);
  if (!ja || !jb) return null;
  return { before: ta, after: tb, marks: jsonDiff(ja, jb) };
}

/**
 * What changed since a snapshot: each file that changed (M), that is only
 * in the snapshot (D) or that came since (A). The same files are not in the
 * list. M comes first, then D, then A, each by name.
 */
export function compareSnapshot(
  snap: Readonly<Record<string, string>>,
  now: Readonly<Record<string, string>>,
): SnapshotChange[] {
  const was = new Map(Object.entries(snap));
  const is = new Map(Object.entries(now));
  const out: SnapshotChange[] = [];
  for (const [name, before] of was) {
    const after = is.get(name);
    if (after === undefined) {
      out.push({ name, kind: 'D', added: 0, removed: lineCount(before), diff: null });
      continue;
    }
    if (after === before) continue;
    const diff = lineDiff(before, after);
    const change: SnapshotChange = {
      name,
      kind: 'M',
      added: diff.added.length,
      removed: diff.removed.length,
      diff,
    };
    const json = isRequestPath(name) ? bodyDiff(before, after) : null;
    if (json) change.json = json;
    out.push(change);
  }
  for (const [name, after] of is)
    if (!was.has(name))
      out.push({ name, kind: 'A', added: lineCount(after), removed: 0, diff: null });
  const rank = { M: 0, D: 1, A: 2 } as const;
  return out.sort((a, b) => rank[a.kind] - rank[b.kind] || byName(a.name, b.name));
}

/**
 * The plan of a restore: write each file of the snapshot that differs now.
 *
 * - A changed file (M) is written with its sha of now as baseSha: fs.write
 *   then stops when the file changed since the person saw the plan.
 * - A file that is only in the snapshot (D) is written as a new file (baseSha null).
 * - A file that came since (A) stays: `keeps` lists its path.
 * - version.pulse keeps its status of now, so a restore never turns an old
 *   version current again.
 */
export function restorePlan(
  snap: Readonly<Record<string, string>>,
  now: Readonly<Record<string, { text: string; sha: string }>>,
  versionDir: string,
): { writes: Array<{ path: string; text: string; baseSha: string | null }>; keeps: string[] } {
  const is = new Map(Object.entries(now));
  const writes: Array<{ path: string; text: string; baseSha: string | null }> = [];
  const names = Object.keys(snap).filter(safeFileName).sort(byName);
  for (const name of names) {
    const cur = is.get(name);
    let text = snap[name] as string;
    if (name === VERSION_FILE && cur) text = setKeys(text, { status: statusLine(cur.text) });
    if (cur && cur.text === text) continue;
    writes.push({ path: join(versionDir, name), text, baseSha: cur ? cur.sha : null });
  }
  const inSnap = new Set(names);
  const keeps = [...is.keys()]
    .filter((n) => !inSnap.has(n))
    .sort(byName)
    .map((n) => join(versionDir, n));
  return { writes, keeps };
}

/** The status of a version.pulse text as written (null when it has no status line). */
function statusLine(text: string): string | null {
  return parseValues(text).values.get('status') ?? null;
}
