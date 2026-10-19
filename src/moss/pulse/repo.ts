/**
 * The requests and the places of a repo, as Pulse reads them: the `.http`
 * files (a folder of them is a set, run in the order of the file names) and
 * the `.values` files. The text of a file that is open in an editor is the
 * text of the editor: a send uses what you see.
 */
import { kernel } from '@rumi/app-sdk';
import { stateOf } from '../docs.ts';
import { filesOf, forgetFiles } from '../Palette.tsx';
import { tabId } from '../store.ts';
import { isPulseMetaPath, isSnapshotPath } from './collections.ts';
import {
  baseOf,
  dirOf,
  isPlacePath,
  isRequestPath,
  mergeValues,
  parseRequest,
  parseValues,
  placeFilesFor,
  type RequestDoc,
  titleOf,
} from './format.ts';

/** A set: a folder with requests, in the order of their file names. */
export interface RequestSet {
  /** The folder, for example "requests/orders". */
  dir: string;
  /** Its name, for example "orders". */
  name: string;
  /** The paths of its requests. */
  files: string[];
}

/** The requests of a repo (paths). */
export async function requestPaths(repoId: string): Promise<string[]> {
  return (await filesOf(repoId)).filter(isRequestPath).sort(byName);
}

/**
 * Each file of a repo that Pulse reads: requests, places, .pulse files,
 * scripts and snapshots (paths, in the order of their names).
 */
/** Read the list of the files of a repo again at the next look (a file came or went). */
export function forgetRepoFiles(repoId: string): void {
  forgetFiles(repoId);
}

export async function pulseFiles(repoId: string): Promise<string[]> {
  return (await filesOf(repoId)).filter(isPulsePath).sort(byName);
}

/** A path that Pulse reads: a request, a place, a .pulse file, a script or a snapshot. */
export function isPulsePath(p: string): boolean {
  return (
    isRequestPath(p) ||
    isPlacePath(p) ||
    isPulseMetaPath(p) ||
    isSnapshotPath(p) ||
    /\.(pre|post)\.js$/i.test(p)
  );
}

/** The places files of a repo (paths). */
export async function placePaths(repoId: string): Promise<string[]> {
  return (await filesOf(repoId)).filter(isPlacePath).sort(byName);
}

/** The order of a set: by the names of the files, as people read them (2 before 10). */
export function byName(a: string, b: string): number {
  return a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' });
}

/** The sets of a repo: each folder that has requests. */
export function setsOf(paths: readonly string[]): RequestSet[] {
  const by = new Map<string, string[]>();
  for (const p of paths) {
    if (!isRequestPath(p)) continue;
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

/** The set of a request (its folder). */
export function setOfPath(sets: readonly RequestSet[], path: string): RequestSet | null {
  return sets.find((s) => s.files.includes(path)) ?? null;
}

const texts = new Map<string, { at: number; text: string }>();

/** Forget the texts of the files that changed (an event of the kernel). */
export function forgetTexts(repoId: string, paths?: readonly string[]): void {
  for (const k of [...texts.keys()]) {
    if (!k.startsWith(`${repoId}:`)) continue;
    if (!paths || paths.some((p) => k === `${repoId}:${p}`)) texts.delete(k);
  }
}

/** The text of a file: the text of its editor when it is open, else the file on disk (kept 20 s). */
export async function textOf(repoId: string, path: string): Promise<string> {
  const live = stateOf(tabId(repoId, path));
  if (live) return live.doc.toString();
  const key = `${repoId}:${path}`;
  const hit = texts.get(key);
  if (hit && Date.now() - hit.at < 20_000) return hit.text;
  const r = await kernel.call<{ content: string; encoding: 'utf8' | 'base64' }>(
    'fs.read',
    { repoId, path, maxBytes: 1024 * 1024 },
    30_000,
  );
  const text = r.encoding === 'utf8' ? r.content : '';
  texts.set(key, { at: Date.now(), text });
  return text;
}

/** A request of the repo, read: its path, its title and its parts. */
export interface RequestInfo {
  path: string;
  title: string;
  doc: RequestDoc;
}

/** Read the requests of some paths (each one once, at most 8 at a time). */
export async function readRequests(
  repoId: string,
  paths: readonly string[],
): Promise<RequestInfo[]> {
  const out: RequestInfo[] = new Array(paths.length);
  let next = 0;
  const work = async () => {
    for (;;) {
      const i = next++;
      if (i >= paths.length) return;
      const path = paths[i] as string;
      try {
        const doc = parseRequest(await textOf(repoId, path));
        out[i] = { path, title: titleOf(doc, path), doc };
      } catch {
        const doc = parseRequest('');
        out[i] = { path, title: titleOf(doc, path), doc };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, paths.length) }, work));
  return out;
}

/** The values of a place for a request, from its files (the nearest wins), and the files. */
export async function valuesFor(
  repoId: string,
  requestPath: string,
  place: string | null,
): Promise<{ values: Map<string, string>; files: string[] }> {
  if (!place) return { values: new Map(), files: [] };
  const files = placeFilesFor(requestPath, await filesOf(repoId), place);
  const parsed = await Promise.all(files.map(async (f) => parseValues(await textOf(repoId, f))));
  return { values: mergeValues(parsed), files };
}

// The texts of the files change on disk: an event of the kernel forgets them.
kernel.onEvent((e) => {
  if (e.event !== 'fs.changed' && e.event !== 'git.changed') return;
  const d = e.data as { repoId?: string; paths?: unknown };
  if (!d.repoId) return;
  const paths = Array.isArray(d.paths)
    ? d.paths.filter((p): p is string => typeof p === 'string')
    : [];
  // An event with no paths (git, a terminal) can change any file.
  forgetTexts(d.repoId, paths.length > 0 ? paths : undefined);
});
