/**
 * The file actions that the tree, Blueprint and Orbit share: new file, new
 * folder, rename, move, duplicate and delete. Each one asks for the consent
 * "write" first, calls the kernel, keeps the open tabs right, and tells the
 * result in a toast. A toast has "Undo" when a way back exists:
 *
 * - a new file or folder, a duplicate: Undo removes it (it goes to the trash);
 * - a rename or a move: Undo puts it back;
 * - a delete: Undo takes the file out of the trash of the repo (fs.restore).
 *
 * A file with unsaved changes is never renamed, moved or deleted: save first.
 */
import { KernelCallError, kernel } from '@engine';
import { allowAccess, useAccess } from '../../kernel/access.ts';
import { toast } from '../../ui/toast.ts';
import { closeEverywhere, openFile } from '../docs.ts';
import { useCode } from '../store.ts';
import {
  badName,
  baseOf,
  copyName,
  folderOf,
  isInside,
  joinPath,
  movedPath,
  moveProblem,
  remap,
} from './model.ts';
import { markFresh, remapSelection, startRename, useSelection } from './store.ts';

/** The consent "write", asked for in the dialog of Rumi when the repo has not given it. */
export async function ensureWrite(repoId: string): Promise<boolean> {
  if (useAccess.getState().repos[repoId]?.write === true) return true;
  return allowAccess(repoId, 'write');
}

const say = (error: unknown): string =>
  error instanceof KernelCallError || error instanceof Error ? error.message : 'It did not work.';

async function call<T>(name: string, args: Record<string, unknown>): Promise<T> {
  return kernel.call<T>(name, args, 60_000);
}

/** The open tabs that are the path or lie under it. */
function tabsUnder(repoId: string, path: string) {
  return useCode.getState().tabs.filter((t) => t.repoId === repoId && isInside(t.path, path));
}

/** The words for a path in a toast: its name, or "3 files". */
const nameOf = (path: string) => baseOf(path) || path;

/** True when the tabs of the path have unsaved changes: the action waits for a save. */
function unsaved(repoId: string, path: string): boolean {
  const dirty = tabsUnder(repoId, path).find((t) => t.dirty);
  if (!dirty) return false;
  toast(`Save ${nameOf(dirty.path)} first. It has changes that are not saved.`, { tone: 'error' });
  return true;
}

/** The paths that exist in a folder now (so a new name never clashes). */
export async function pathsIn(repoId: string, folder: string): Promise<Set<string>> {
  try {
    const l = await call<{ entries: Array<{ name: string }> }>('fs.list', {
      repoId,
      path: folder,
      limit: 5000,
    });
    return new Set(l.entries.map((e) => joinPath(folder, e.name)));
  } catch {
    return new Set();
  }
}

/** After a rename or a move: the tabs of the old path close, and the one in front opens again. */
async function followTabs(repoId: string, from: string, to: string): Promise<void> {
  const state = useCode.getState();
  const front = state.tabs.find((t) => t.id === state.groupActive[state.focus]);
  const under = tabsUnder(repoId, from);
  for (const t of under) closeEverywhere(t.id);
  remapSelection(repoId, from, to);
  useCode.setState((s) => ({ selected: s.selected === null ? null : remap(s.selected, from, to) }));
  if (front && isInside(front.path, from) && front.repoId === repoId)
    await openFile(repoId, remap(front.path, from, to));
}

/** The moment to reload a folder. The tree does it on the event of the kernel; this opens the folder. */
function reveal(repoId: string, folder: string): void {
  if (!folder) return;
  const open: Record<string, boolean> = {};
  let f = folder;
  while (f) {
    open[`${repoId}:${f}`] = true;
    f = folderOf(f);
  }
  useCode.setState((s) => ({ expanded: { ...s.expanded, ...open } }));
}

export async function createFile(
  repoId: string,
  folder: string,
  name: string,
): Promise<string | null> {
  const bad = badName(name);
  if (bad) {
    toast(bad, { tone: 'error' });
    return null;
  }
  if (!(await ensureWrite(repoId))) return null;
  const path = joinPath(folder, name.trim());
  try {
    await call('fs.write', { repoId, path, content: '', create: true });
    reveal(repoId, folder);
    markFresh([path]);
    await openFile(repoId, path);
    useSelection.setState({ repoId, paths: [path], anchor: path });
    useCode.setState({ selected: path });
    toast(`Made ${nameOf(path)}.`, {
      action: { label: 'Undo', run: () => void undoRemove(repoId, path, false) },
    });
    return path;
  } catch (error) {
    toast(say(error), { tone: 'error' });
    return null;
  }
}

export async function createFolder(
  repoId: string,
  folder: string,
  name: string,
): Promise<string | null> {
  const bad = badName(name);
  if (bad) {
    toast(bad, { tone: 'error' });
    return null;
  }
  if (!(await ensureWrite(repoId))) return null;
  const path = joinPath(folder, name.trim());
  try {
    await call('fs.mkdir', { repoId, path });
    reveal(repoId, path);
    markFresh([path]);
    useCode.setState({ selected: path });
    toast(`Made the folder ${nameOf(path)}.`, {
      action: { label: 'Undo', run: () => void undoRemove(repoId, path, false) },
    });
    return path;
  } catch (error) {
    toast(say(error), { tone: 'error' });
    return null;
  }
}

/** Remove what an action made, without a toast of its own: an Undo. */
async function undoRemove(repoId: string, path: string, quiet: boolean): Promise<void> {
  try {
    for (const t of tabsUnder(repoId, path)) closeEverywhere(t.id);
    await call('fs.remove', { repoId, path });
    if (!quiet) toast(`Removed ${nameOf(path)} again.`);
  } catch (error) {
    toast(say(error), { tone: 'error' });
  }
}

export async function renamePath(repoId: string, path: string, name: string): Promise<boolean> {
  const bad = badName(name);
  if (bad) {
    toast(bad, { tone: 'error' });
    return false;
  }
  const to = joinPath(folderOf(path), name.trim());
  if (to === path) return true;
  if (unsaved(repoId, path)) return false;
  if (!(await ensureWrite(repoId))) return false;
  try {
    await call('fs.rename', { repoId, from: path, to });
    await followTabs(repoId, path, to);
    markFresh([to]);
    toast(`Renamed to ${nameOf(to)}.`, {
      action: { label: 'Undo', run: () => void back(repoId, to, path) },
    });
    return true;
  } catch (error) {
    toast(say(error), { tone: 'error' });
    return false;
  }
}

/** The way back of a rename or a move. */
async function back(repoId: string, from: string, to: string): Promise<void> {
  if (unsaved(repoId, from)) return;
  try {
    await call('fs.rename', { repoId, from, to });
    await followTabs(repoId, from, to);
    markFresh([to]);
  } catch (error) {
    toast(say(error), { tone: 'error' });
  }
}

export async function movePath(repoId: string, path: string, folder: string): Promise<boolean> {
  const problem = moveProblem(path, folder);
  if (problem) {
    toast(problem, { tone: 'error' });
    return false;
  }
  const to = movedPath(path, folder);
  if (unsaved(repoId, path)) return false;
  if (!(await ensureWrite(repoId))) return false;
  if ((await pathsIn(repoId, folder)).has(to)) {
    toast(`${nameOf(to)} is in ${folder || 'the top folder'} already.`, { tone: 'error' });
    return false;
  }
  try {
    await call('fs.rename', { repoId, from: path, to });
    await followTabs(repoId, path, to);
    reveal(repoId, folder);
    markFresh([to]);
    toast(`Moved ${nameOf(path)} to ${folder || 'the top folder'}.`, {
      action: { label: 'Undo', run: () => void back(repoId, to, path) },
    });
    return true;
  } catch (error) {
    toast(say(error), { tone: 'error' });
    return false;
  }
}

export async function duplicatePath(repoId: string, path: string): Promise<string | null> {
  if (!(await ensureWrite(repoId))) return null;
  const to = copyName(path, await pathsIn(repoId, folderOf(path)));
  try {
    await call('fs.copy', { repoId, from: path, to });
    markFresh([to]);
    toast(`Duplicated as ${nameOf(to)}.`, {
      action: { label: 'Undo', run: () => void undoRemove(repoId, to, false) },
    });
    return to;
  } catch (error) {
    toast(say(error), { tone: 'error' });
    return null;
  }
}

/**
 * Delete files or folders. They go to the trash of the repo, and Undo takes
 * them out again. Returns the paths that went.
 */
export async function removePaths(repoId: string, paths: readonly string[]): Promise<string[]> {
  if (paths.length === 0) return [];
  for (const p of paths) if (unsaved(repoId, p)) return [];
  if (!(await ensureWrite(repoId))) return [];
  const done: Array<{ path: string; trash: string }> = [];
  try {
    for (const path of paths) {
      for (const t of tabsUnder(repoId, path)) closeEverywhere(t.id);
      const r = await call<{ path: string; trash: string }>('fs.remove', { repoId, path });
      done.push({ path, trash: r.trash });
    }
  } catch (error) {
    toast(say(error), { tone: 'error' });
  }
  if (done.length === 0) return [];
  useSelection.setState({ repoId: null, paths: [], anchor: null });
  useCode.setState({ selected: null });
  toast(
    done.length === 1 ? `Deleted ${nameOf(done[0]?.path ?? '')}.` : `Deleted ${done.length} items.`,
    {
      action: { label: 'Undo', run: () => void restore(repoId, done) },
    },
  );
  return done.map((d) => d.path);
}

async function restore(
  repoId: string,
  items: Array<{ path: string; trash: string }>,
): Promise<void> {
  if (!(await ensureWrite(repoId))) return;
  const back: string[] = [];
  try {
    for (const it of items) {
      await call('fs.restore', { repoId, trash: it.trash });
      back.push(it.path);
    }
  } catch (error) {
    toast(say(error), { tone: 'error' });
  }
  if (back.length) {
    markFresh(back);
    toast(
      back.length === 1
        ? `Brought back ${nameOf(back[0] ?? '')}.`
        : `Brought back ${back.length} items.`,
    );
  }
}

/** Rename in place: the name turns into a field. */
export function renameInPlace(repoId: string, path: string): void {
  const el = document.querySelector<HTMLElement>(`[data-fpath="${CSS.escape(path)}"]`);
  startRename(repoId, path, el ? el.getBoundingClientRect() : null);
}

/** A new file or folder in place: make "untitled" and let you type its name. */
export async function newInPlace(
  repoId: string,
  folder: string,
  kind: 'file' | 'folder',
): Promise<void> {
  if (!(await ensureWrite(repoId))) return;
  const taken = await pathsIn(repoId, folder);
  const stem = kind === 'file' ? 'untitled' : 'untitled folder';
  const name = (() => {
    if (!taken.has(joinPath(folder, stem))) return stem;
    for (let n = 2; ; n++) if (!taken.has(joinPath(folder, `${stem} ${n}`))) return `${stem} ${n}`;
  })();
  const path = joinPath(folder, name);
  try {
    if (kind === 'file') await call('fs.write', { repoId, path, content: '', create: true });
    else await call('fs.mkdir', { repoId, path });
    reveal(repoId, folder);
    markFresh([path]);
    useSelection.setState({ repoId, paths: [path], anchor: path });
    useCode.setState({ selected: path });
    // The tree lists the folder again on the event; the field opens when the row is there.
    window.setTimeout(() => {
      const el = document.querySelector<HTMLElement>(`[data-fpath="${CSS.escape(path)}"]`);
      startRename(repoId, path, el ? el.getBoundingClientRect() : null, true);
    }, 260);
  } catch (error) {
    toast(say(error), { tone: 'error' });
  }
}
