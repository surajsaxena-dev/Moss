/**
 * The facts of Moss Home, from the kernel. Each hook reads one fact of the
 * repo in front and reads it again after a change of git (once for a burst
 * of events). Moss reads names, sizes and dates, never the text of a file.
 *
 * - The names of the files (fs.files) and the folders and files at the root
 *   with their sizes (fs.list).
 * - The commits of each top folder in each of the last 12 weeks
 *   (git.activity).
 * - The commits of the branch in front (git.graph: HEAD and its parents),
 *   for their number in the weeks and the time of the last one. git.graph
 *   gives 1000 commits at most; past them Moss says "more".
 * - In a repo with a short history, the commits of each file at the root
 *   (git.log of its path), for its own weeks.
 * - The largest file: the folders that can hold a file of one megabyte or
 *   more are listed, the largest first, with a limit on the folders to list.
 */
import { kernel } from '@rumi/app-sdk';
import { useEffect, useState } from 'react';
import { listDir } from '../../files/access.ts';
import { filesOf } from '../Palette.tsx';
import {
  type Activity,
  type District,
  type FileLog,
  type GraphCommit,
  headDates,
  largeFolders,
  rootLogsOf,
  TOOL_DIRS,
} from './homeModel.ts';

/** The most commits that git.graph gives, and that git.log gives for one file. */
const GRAPH_LIMIT = 1000;
const LOG_LIMIT = 50;
/** The most folders that Moss lists to find the largest file. */
const LIST_BUDGET = 40;

/** A fact of one repo: it belongs to the repo that it was read for. */
function useFact<T>(
  repoId: string,
  key: string,
  read: () => Promise<T>,
  opts: { again?: boolean; enabled?: boolean } = {},
): T | null {
  const [state, setState] = useState<{ key: string; value: T | null }>({ key, value: null });
  const enabled = opts.enabled !== false;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key holds what the fact depends on
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    let timer = 0;
    const load = () =>
      read().then(
        (value) => live && setState({ key, value }),
        () => live && setState({ key, value: null }),
      );
    void load();
    // A commit changes the weeks: read them again, once for a burst of events.
    const off = opts.again
      ? kernel.onEvent((e) => {
          if (e.event !== 'git.changed' || (e.data as { repoId?: string }).repoId !== repoId)
            return;
          window.clearTimeout(timer);
          timer = window.setTimeout(() => void load(), 600);
        })
      : () => {};
    return () => {
      live = false;
      window.clearTimeout(timer);
      off();
    };
  }, [key, enabled]);
  return state.key === key ? state.value : null;
}

/** The names of the files of the repo (no content), or null while they load; failed when they cannot. */
export function usePaths(repoId: string): { paths: string[] | null; failed: boolean } {
  const [state, setState] = useState<{ id: string; paths: string[] | null; failed: boolean }>({
    id: repoId,
    paths: null,
    failed: false,
  });
  useEffect(() => {
    let live = true;
    filesOf(repoId).then(
      (paths) => live && setState({ id: repoId, paths, failed: false }),
      () => live && setState({ id: repoId, paths: null, failed: true }),
    );
    return () => {
      live = false;
    };
  }, [repoId]);
  return state.id === repoId ? state : { paths: null, failed: false };
}

/** The commits of each top folder in the last 12 weeks (git.activity), or null when Moss does not know them. */
export function useActivity(repoId: string): Activity | null {
  return useFact(
    repoId,
    `activity:${repoId}`,
    () => kernel.call<Activity>('git.activity', { repoId }, 30_000),
    { again: true },
  );
}

/** The folders and the files at the root of the repo (fs.list), or null while they load. */
export function useRoot(
  repoId: string,
  scannedAt: string | null,
): { dirs: string[]; files: Array<{ name: string; size: number }> } | null {
  return useFact(repoId, `root:${repoId}:${scannedAt ?? ''}`, async () => {
    const l = await listDir(repoId, '');
    return {
      dirs: l.entries.filter((e) => e.type === 'dir').map((e) => e.name),
      files: l.entries
        .filter((e) => e.type === 'file')
        .map((e) => ({ name: e.name, size: e.size })),
    };
  });
}

/** The commits of the branch in front: their dates (newest first), and whether the list holds all of them. */
export interface History {
  dates: string[];
  /** The list holds each commit of the branch (it did not stop at a limit). */
  full: boolean;
  /** The repo has a short history (fewer than 1000 commits): the log of one file is quick. */
  short: boolean;
  /** The folder has no git history that Moss can read. */
  none: boolean;
}

const NO_HISTORY: History = { dates: [], full: false, short: false, none: true };

/** The commits of the branch in front, or null when Moss does not know them (no git, an error). */
export function useHistory(repoId: string): History | null {
  return useFact(
    repoId,
    `history:${repoId}`,
    async () => {
      const graph = await kernel
        .call<{ commits: GraphCommit[] }>('git.graph', { repoId, limit: GRAPH_LIMIT }, 60_000)
        .catch(() => null);
      // No git, or no history that Moss can read: Home shows no weeks and no commits.
      if (!graph) return NO_HISTORY;
      const { commits } = graph;
      const short = commits.length < GRAPH_LIMIT;
      const dates = headDates(commits);
      if (dates) {
        const oldest = commits.reduce(
          (t, c) => Math.min(t, Date.parse(c.date) || t),
          Number.POSITIVE_INFINITY,
        );
        // All the branches fit in the list, or the list reaches past the weeks of Home.
        const full = short || oldest < Date.now() - 12 * 7 * 24 * 3600_000;
        return { dates, full, short, none: false };
      }
      // HEAD is not among the newest commits of all the branches: the log of the branch itself.
      const log = await kernel.call<{ commits: Array<{ date: string }> }>(
        'git.log',
        { repoId, limit: LOG_LIMIT },
        20_000,
      );
      return {
        dates: log.commits.map((c) => c.date),
        full: log.commits.length < LOG_LIMIT,
        short,
        none: false,
      };
    },
    { again: true },
  );
}

/**
 * The commits of each file at the root (git.log of its path), when the repo
 * has a short history and a few files at its root; else null. Keyed by the
 * name of the file in a Map (rootLogsOf): a file can be named "__proto__".
 */
export function useRootLogs(
  repoId: string,
  names: readonly string[] | null,
  enabled: boolean,
): ReadonlyMap<string, FileLog> | null {
  const list = names ?? [];
  return useFact(
    repoId,
    `logs:${repoId}:${list.join('\u0000')}`,
    () =>
      rootLogsOf(
        list,
        (path) =>
          kernel
            .call<{ commits: Array<{ hash: string; date: string }> }>(
              'git.log',
              { repoId, path, limit: LOG_LIMIT },
              20_000,
            )
            .then((r) => r.commits),
        LOG_LIMIT,
      ),
    { again: true, enabled: enabled && names !== null && list.length > 0 },
  );
}

/**
 * The largest file of the repo, or null while Moss does not know it. Only a
 * folder of one megabyte or more can hold a large file, so Moss lists those
 * folders, the largest first, and stops when no other folder can hold a
 * larger file. Past its limit of folders it does not know.
 */
export function useLargest(
  repoId: string,
  districts: readonly District[] | null,
  rootFiles: ReadonlyArray<{ name: string; size: number }> | null,
): { name: string; bytes: number } | 'none' | null {
  const folders = districts ? largeFolders(districts) : [];
  const key = `largest:${repoId}:${folders.map((d) => `${d.name}=${d.bytes}`).join(',')}:${rootFiles?.length ?? -1}`;
  return useFact(
    repoId,
    key,
    async () => {
      let best: { name: string; bytes: number } | null = null;
      for (const f of rootFiles ?? [])
        if (!best || f.size > best.bytes) best = { name: f.name, bytes: f.size };
      let budget = LIST_BUDGET;
      for (const d of folders) {
        if (best && d.bytes <= best.bytes) break;
        const queue = [d.name];
        while (queue.length > 0) {
          if (budget-- <= 0) throw new Error('too many folders');
          const dir = queue.shift() as string;
          const l = await listDir(repoId, dir);
          if (l.truncated) throw new Error('a long folder');
          for (const e of l.entries) {
            const path = `${dir}/${e.name}`;
            if (e.type === 'dir') {
              if (!TOOL_DIRS.has(e.name)) queue.push(path);
            } else if (e.type === 'file' && (!best || e.size > best.bytes))
              best = { name: path, bytes: e.size };
          }
        }
      }
      return best ?? ('none' as const);
    },
    { enabled: districts !== null && rootFiles !== null },
  );
}
