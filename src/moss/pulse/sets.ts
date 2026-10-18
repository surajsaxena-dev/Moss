/**
 * The requests of a repo as Pulse shows them: each request with its title,
 * and the sets (each folder of requests, in the order of the file names).
 * The room, the sheet and ⇧⌘↩ read them here. A set runs only through its
 * plan (plan.ts): nothing is sent until you say yes.
 */
import { kernel } from '@rumi/app-sdk';
import { useEffect } from 'react';
import { create } from 'zustand';
import { isPlacePath, isRequestPath } from './format.ts';
import {
  placePaths,
  type RequestInfo,
  type RequestSet,
  readRequests,
  requestPaths,
  setsOf,
} from './repo.ts';

interface RepoRequests {
  requests: RequestInfo[];
  sets: RequestSet[];
  /** The .values files of the repo. */
  placeFiles: string[];
  at: number;
}

interface RequestsStore {
  repos: Record<string, RepoRequests>;
  loading: Record<string, boolean>;
}

export const useRequests = create<RequestsStore>(() => ({ repos: {}, loading: {} }));

const coming = new Map<string, Promise<RepoRequests>>();

/** Read the requests of a repo (again). Two calls at the same time share one read. */
export function loadRequests(repoId: string): Promise<RepoRequests> {
  const now = coming.get(repoId);
  if (now) return now;
  useRequests.setState((s) => ({ loading: { ...s.loading, [repoId]: true } }));
  const p = (async () => {
    const paths = await requestPaths(repoId);
    const [requests, placeFiles] = await Promise.all([
      readRequests(repoId, paths),
      placePaths(repoId),
    ]);
    const r: RepoRequests = { requests, sets: setsOf(paths), placeFiles, at: Date.now() };
    useRequests.setState((s) => ({ repos: { ...s.repos, [repoId]: r } }));
    return r;
  })().finally(() => {
    coming.delete(repoId);
    useRequests.setState((s) => ({ loading: { ...s.loading, [repoId]: false } }));
  });
  coming.set(repoId, p);
  return p;
}

/** The requests of a repo for a component: read once, and again after a change of a request file. */
export function useRepoRequests(repoId: string | null): RepoRequests | null {
  const r = useRequests((s) => (repoId ? (s.repos[repoId] ?? null) : null));
  useEffect(() => {
    if (!repoId) return;
    if (!useRequests.getState().repos[repoId]) void loadRequests(repoId).catch(() => {});
    let timer = 0;
    const off = kernel.onEvent((e) => {
      const d = e.data as { repoId?: string; paths?: unknown };
      if (d.repoId !== repoId || (e.event !== 'fs.changed' && e.event !== 'git.changed')) return;
      const paths = Array.isArray(d.paths) ? (d.paths as unknown[]) : [];
      const ours =
        paths.length === 0 ||
        paths.some((p) => typeof p === 'string' && (isRequestPath(p) || isPlacePath(p)));
      if (!ours) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void loadRequests(repoId).catch(() => {}), 400);
    });
    return () => {
      window.clearTimeout(timer);
      off();
    };
  }, [repoId]);
  return r;
}

/** The display name of a set: "requests/orders" → "Orders". */
export function setTitle(name: string): string {
  return name.length > 0 ? name[0]?.toUpperCase() + name.slice(1) : name;
}
