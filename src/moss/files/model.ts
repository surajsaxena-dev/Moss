/**
 * The pure model of the file actions of Moss: paths and names, the plan of a
 * drop from Finder, and the selection of several files. No kernel and no
 * React here, so the tests can check every rule.
 *
 * - A new name never clashes: "Keep both" gives "logo 2.png", a duplicate
 *   gives "Header copy.tsx".
 * - A drop has a plan before anything uploads: each file is new, a clash, or
 *   skipped (a secret name, too large, or empty name). Rumi checks again.
 * - The selection keeps the order of the tree, so a ⇧-click picks a range.
 */

/** The most bytes of one uploaded file. Rumi refuses more. */
export const MAX_UPLOAD = 50 * 1024 * 1024;
/** The bytes of one chunk of an upload. */
export const CHUNK = 1024 * 1024;

export const baseOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);
export const folderOf = (path: string): string =>
  path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
export const joinPath = (folder: string, name: string): string =>
  folder ? `${folder}/${name}` : name;

/** The name without its last extension, and that extension with its dot ("" when there is none). */
export function splitName(name: string): { stem: string; ext: string } {
  const dot = name.lastIndexOf('.');
  // A name that starts with the dot (".gitignore") has no extension.
  if (dot <= 0) return { stem: name, ext: '' };
  return { stem: name.slice(0, dot), ext: name.slice(dot) };
}

/** Why a name is not allowed for a new file or a rename, or null when it is fine. */
export function badName(name: string): string | null {
  const n = name.trim();
  if (!n) return 'Type a name.';
  if (n === '.' || n === '..') return 'This name is not allowed.';
  if (/[/\\\0]/.test(n)) return 'A name has no slash.';
  if (n.length > 255) return 'This name is too long.';
  return null;
}

/** The first name "stem 2.ext", "stem 3.ext"… in a folder that does not exist yet. */
export function keepBothName(path: string, taken: ReadonlySet<string>): string {
  const { stem, ext } = splitName(baseOf(path));
  const folder = folderOf(path);
  for (let n = 2; ; n++) {
    const candidate = joinPath(folder, `${stem} ${n}${ext}`);
    if (!taken.has(candidate)) return candidate;
  }
}

/** The path of a duplicate: "Header copy.tsx", then "Header copy 2.tsx". */
export function copyName(path: string, taken: ReadonlySet<string>): string {
  const { stem, ext } = splitName(baseOf(path));
  const folder = folderOf(path);
  const first = joinPath(folder, `${stem} copy${ext}`);
  if (!taken.has(first)) return first;
  for (let n = 2; ; n++) {
    const candidate = joinPath(folder, `${stem} copy ${n}${ext}`);
    if (!taken.has(candidate)) return candidate;
  }
}

/** True when `path` is `folder` or lies inside it. */
export const isInside = (path: string, folder: string): boolean =>
  folder === '' || path === folder || path.startsWith(`${folder}/`);

/** Why `from` cannot move into `folder`, or null. A folder cannot move into itself. */
export function moveProblem(from: string, folder: string): string | null {
  if (folderOf(from) === folder) return 'It is in this folder already.';
  if (isInside(folder, from)) return 'A folder cannot move into itself.';
  return null;
}

export function movedPath(from: string, folder: string): string {
  return joinPath(folder, baseOf(from));
}

/** The paths that a move changes, from old to new, for the open tabs and the selection. */
export function remap(path: string, from: string, to: string): string {
  if (path === from) return to;
  if (path.startsWith(`${from}/`)) return to + path.slice(from.length);
  return path;
}

/** The folder of the file in view, or the top folder. A dropped file goes there. */
export function dropFolder(viewPath: string | null): string {
  return viewPath ? folderOf(viewPath) : '';
}

/** A name that Rumi refuses to upload, with the reason. A pre-check: Rumi decides. */
export function secretName(name: string): string | null {
  const n = name.normalize('NFC').toLowerCase();
  if (
    n === '.env' ||
    (n.startsWith('.env.') && !/\.(example|sample|template|dist|defaults|schema)$/.test(n))
  )
    return 'An .env file can hold secrets.';
  if (
    [
      '.npmrc',
      '.pypirc',
      '.netrc',
      '.git-credentials',
      '.htpasswd',
      '.pgpass',
      'credentials',
      'credentials.json',
      'id_rsa',
      'id_dsa',
      'id_ecdsa',
      'id_ed25519',
      'terraform.tfstate',
    ].includes(n)
  )
    return `The file "${name}" can hold secrets.`;
  if (
    /\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk|tfvars|tfstate)$/.test(n) ||
    /^\.?secrets?\.(json|ya?ml|toml|env|ini|txt)$/.test(n) ||
    /^service[-_]?account.*\.json$/.test(n)
  )
    return `The file "${name}" can hold secrets.`;
  return null;
}

export type DropStatus = 'new' | 'clash' | 'skip';

export interface DropFile {
  name: string;
  size: number;
  /** A folder from Finder. Folders do not upload yet. */
  dir?: boolean;
}

export interface DropItem extends DropFile {
  /** The path in the repo that the file would take. */
  path: string;
  status: DropStatus;
  /** Why a file is skipped. */
  reason?: string;
}

/** What a drop does, file by file, before anything uploads. */
export function planDrop(
  folder: string,
  files: readonly DropFile[],
  taken: ReadonlySet<string>,
): DropItem[] {
  const seen = new Set<string>();
  return files.map((f) => {
    const path = joinPath(folder, f.name);
    const base: DropItem = { ...f, path, status: 'new' };
    if (f.dir)
      return {
        ...base,
        status: 'skip',
        reason: 'Folders do not upload yet. Drop the files in it.',
      };
    const bad = badName(f.name);
    if (bad) return { ...base, status: 'skip', reason: bad };
    const secret = secretName(f.name);
    if (secret) return { ...base, status: 'skip', reason: `${secret} Moss does not upload it.` };
    if (f.size > MAX_UPLOAD)
      return {
        ...base,
        status: 'skip',
        reason: `${megabytes(f.size)} is over the limit of ${megabytes(MAX_UPLOAD)}.`,
      };
    if (seen.has(path)) return { ...base, status: 'skip', reason: 'Two files have this name.' };
    seen.add(path);
    return taken.has(path) ? { ...base, status: 'clash' } : base;
  });
}

export interface Job {
  /** The index of the item in the plan. */
  index: number;
  path: string;
  overwrite: boolean;
}

/** The uploads that follow the choice for the clashes: replace, or keep both. */
export function resolveDrop(
  items: readonly DropItem[],
  choice: 'replace' | 'keep',
  taken: ReadonlySet<string>,
): Job[] {
  const used = new Set(taken);
  const jobs: Job[] = [];
  items.forEach((item, index) => {
    if (item.status === 'skip') return;
    if (item.status === 'new') {
      used.add(item.path);
      jobs.push({ index, path: item.path, overwrite: false });
      return;
    }
    if (choice === 'replace') {
      jobs.push({ index, path: item.path, overwrite: true });
      return;
    }
    const path = keepBothName(item.path, used);
    used.add(path);
    jobs.push({ index, path, overwrite: false });
  });
  return jobs;
}

export const megabytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  const mb = bytes / (1024 * 1024);
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
};

/** The share of the bytes of the uploads that are done, from 0 to 1. */
export function shareDone(sent: ReadonlyArray<{ sent: number; size: number }>): number {
  const total = sent.reduce((n, s) => n + Math.max(1, s.size), 0);
  if (total === 0) return 1;
  return Math.min(1, sent.reduce((n, s) => n + Math.min(s.sent, Math.max(1, s.size)), 0) / total);
}

/** The words for a plan: "3 files", "1 file, 1 skipped". */
export function planWords(items: readonly DropItem[]): string {
  const ok = items.filter((i) => i.status !== 'skip').length;
  const skipped = items.length - ok;
  const files = `${ok} ${ok === 1 ? 'file' : 'files'}`;
  return skipped ? `${files}, ${skipped} skipped` : files;
}

/** The selection after a click. `order` is the visible files in the order of the tree. */
export interface Pick {
  paths: string[];
  anchor: string | null;
}

export function pickOne(path: string): Pick {
  return { paths: [path], anchor: path };
}

/** ⌘-click: add or remove one path. The last one cannot be removed. */
export function pickToggle(cur: Pick, path: string): Pick {
  if (cur.paths.includes(path)) {
    if (cur.paths.length === 1) return cur;
    return { paths: cur.paths.filter((p) => p !== path), anchor: path };
  }
  return { paths: [...cur.paths, path], anchor: path };
}

/** ⇧-click: every file from the anchor to the path, in the order of the tree. */
export function pickRange(cur: Pick, path: string, order: readonly string[]): Pick {
  const a = cur.anchor === null ? -1 : order.indexOf(cur.anchor);
  const b = order.indexOf(path);
  if (a < 0 || b < 0) return pickOne(path);
  const [from, to] = a < b ? [a, b] : [b, a];
  return { paths: order.slice(from, to + 1), anchor: cur.anchor };
}

/** A selection in the order of the tree, without paths that are gone. */
export function tidy(paths: readonly string[], order: readonly string[]): string[] {
  const rank = new Map(order.map((p, i) => [p, i]));
  return [...new Set(paths)]
    .filter((p) => rank.has(p))
    .sort((x, y) => (rank.get(x) as number) - (rank.get(y) as number));
}
