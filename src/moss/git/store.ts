/**
 * The git data of the Git sheet: the status, the branches and the graph of
 * each repo. The chip in the status bar and the sheet read the same store.
 * The data is read again after each change of git (the event "git.changed"),
 * of the files (the status only) and of the consent of the repo.
 */
import { kernel } from '@engine';
import { useEffect } from 'react';
import { create } from 'zustand';
import type { GitBranches, GitCommit, GitStatusFull } from './model.ts';

/** The commits that one read of the graph brings. */
export const PAGE = 300;

export interface RepoGit {
  status: GitStatusFull | null;
  /** Why there is no status: no git repo here, or a read that failed. */
  error: string | null;
  branches: GitBranches | null;
  commits: GitCommit[];
  /** More commits may be there: the last read was full. */
  more: boolean;
  graphLoading: boolean;
}

const EMPTY: RepoGit = {
  status: null,
  error: null,
  branches: null,
  commits: [],
  more: false,
  graphLoading: false,
};

export interface Notice {
  tone: 'info' | 'error';
  text: string;
  /** All that git wrote, when an action ran and git stopped. The sheet shows it under the reason. */
  output?: string | null;
  /** The consent that the kernel asks for, when that is the reason. */
  need: 'write' | 'shell' | null;
  /** A way back, shown as a button next to the text for a few seconds. */
  undo?: { label: string; run: () => void } | null;
}

/** The commit box of a repo: the text, and "amend the last commit". It stays while the sheet is closed. */
export interface CommitDraft {
  message: string;
  amend: boolean;
}

/** What a command asks of the sheet when it opens: the sheet does it once, then forgets it. */
export type GitAsk = 'message' | 'branches' | 'new-branch' | 'merge';

interface GitStore {
  repos: Record<string, RepoGit>;
  drafts: Record<string, CommitDraft>;
  /** The sheet is open for this repo, or null. */
  openFor: string | null;
  /** A thing to do at once on the open sheet (a command of the palette), or null. */
  ask: GitAsk | null;
  /** The action that runs now, in words ("Staging", "Committing"), or null. */
  working: string | null;
  notice: Notice | null;
}

export const useGit = create<GitStore>(() => ({
  repos: {},
  drafts: {},
  openFor: null,
  ask: null,
  working: null,
  notice: null,
}));

/** The git data of a repo (an empty one before the first read). */
export function repoGit(repoId: string | null, s: GitStore = useGit.getState()): RepoGit {
  return (repoId && s.repos[repoId]) || EMPTY;
}

function patch(repoId: string, change: Partial<RepoGit>): void {
  useGit.setState((s) => ({
    repos: { ...s.repos, [repoId]: { ...(s.repos[repoId] ?? EMPTY), ...change } },
  }));
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function refreshStatus(repoId: string): Promise<void> {
  if (kernel.state !== 'online') return;
  try {
    const status = await kernel.call<GitStatusFull>('git.status', { repoId }, 60_000);
    patch(repoId, { status, error: null });
  } catch (e) {
    patch(repoId, { status: null, error: message(e) });
  }
}

export async function refreshBranches(repoId: string): Promise<void> {
  if (kernel.state !== 'online') return;
  try {
    const branches = await kernel.call<GitBranches>('git.branches', { repoId }, 30_000);
    patch(repoId, { branches });
  } catch {
    // The status tells that there is no repo; the sheet shows what it has.
  }
}

/** Read the graph. With `more`, the next page comes after the commits that are here; else it starts again. */
export async function refreshGraph(repoId: string, more = false): Promise<void> {
  if (kernel.state !== 'online') return;
  const have = repoGit(repoId).commits;
  patch(repoId, { graphLoading: true });
  try {
    const skip = more ? have.length : 0;
    // A read again keeps as many commits as the sheet shows now.
    const limit = more ? PAGE : Math.max(PAGE, have.length);
    const r = await kernel.call<{ commits: GitCommit[] }>(
      'git.graph',
      { repoId, limit: Math.min(limit, 1000), skip },
      60_000,
    );
    patch(repoId, {
      commits: more ? [...have, ...r.commits] : r.commits,
      more: r.commits.length >= Math.min(limit, 1000),
      graphLoading: false,
    });
  } catch {
    patch(repoId, { graphLoading: false });
  }
}

/** Read everything that the sheet shows. */
export async function refreshAll(repoId: string): Promise<void> {
  await Promise.all([refreshStatus(repoId), refreshBranches(repoId), refreshGraph(repoId)]);
}

// ---- The sheet ------------------------------------------------------------------------------------

export function openGit(repoId: string, ask: GitAsk | null = null): void {
  useGit.setState({ openFor: repoId, notice: null, ask });
  void refreshAll(repoId);
}

export function closeGit(): void {
  useGit.setState({ openFor: null, notice: null, ask: null });
}

/** The sheet did what a command asked. */
export function clearAsk(): void {
  useGit.setState({ ask: null });
}

export function setNotice(notice: Notice | null): void {
  useGit.setState({ notice });
}

const NO_DRAFT: CommitDraft = { message: '', amend: false };

export function draftOf(repoId: string, s: GitStore = useGit.getState()): CommitDraft {
  return s.drafts[repoId] ?? NO_DRAFT;
}

export function setDraft(repoId: string, change: Partial<CommitDraft>): void {
  useGit.setState((s) => ({
    drafts: { ...s.drafts, [repoId]: { ...draftOf(repoId, s), ...change } },
  }));
}

// ---- The watchers: a repo that a part of the page shows is read again after a change ---------------

const watchers = new Map<string, number>();
const timers = new Map<string, number>();

function later(repoId: string, graph: boolean): void {
  window.clearTimeout(timers.get(repoId));
  timers.set(
    repoId,
    window.setTimeout(() => {
      timers.delete(repoId);
      void refreshStatus(repoId);
      if (graph && useGit.getState().openFor === repoId) {
        void refreshBranches(repoId);
        void refreshGraph(repoId);
      }
    }, 220),
  );
}

kernel.onEvent((e) => {
  const d = e.data as { repoId?: string };
  const id = d?.repoId;
  if (!id || !watchers.has(id)) return;
  if (e.event === 'git.changed' || e.event === 'repo.access') later(id, true);
  else if (e.event === 'fs.changed') later(id, false);
  else if (e.event === 'repo.unmounted')
    useGit.setState((s) => {
      const repos = { ...s.repos };
      delete repos[id];
      return { repos, openFor: s.openFor === id ? null : s.openFor };
    });
});

kernel.onState((state) => {
  if (state === 'online') for (const id of watchers.keys()) void refreshStatus(id);
  else if (state === 'closed')
    useGit.setState({ repos: {}, drafts: {}, openFor: null, ask: null, working: null });
});

/** Watch a repo: read its status now, and again after each change, until the release. */
export function watchGit(repoId: string): () => void {
  watchers.set(repoId, (watchers.get(repoId) ?? 0) + 1);
  if ((watchers.get(repoId) ?? 0) === 1 || !repoGit(repoId).status) void refreshStatus(repoId);
  // The chip needs to know if the repo has a remote.
  if (!repoGit(repoId).branches) void refreshBranches(repoId);
  return () => {
    const n = (watchers.get(repoId) ?? 1) - 1;
    if (n <= 0) watchers.delete(repoId);
    else watchers.set(repoId, n);
  };
}

/** The git data of a repo, for a part of the page. It watches the repo while the part shows. */
export function useRepoGit(repoId: string | null): RepoGit {
  const repo = useGit((s) => (repoId ? s.repos[repoId] : undefined)) ?? EMPTY;
  useEffect(() => (repoId ? watchGit(repoId) : undefined), [repoId]);
  return repo;
}
