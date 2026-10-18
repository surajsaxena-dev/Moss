/**
 * The recent projects of the start screen: the repos that Rumi knows
 * (repo.list), with facts that Moss reads itself, as Moss Home does:
 *
 * - the branch (git.status) and the last change (git.log, the last commit);
 * - the main language and the IDE that fits (the names of the files, fs.files);
 * - the weeks that changed in the last 12 (git.activity), for the knots of Threads.
 *
 * A fact that Moss reads now is undefined (it shows the hatch); a fact that
 * Moss could not read is null (its place stays empty). Moss never guesses.
 * The order: the last use in Moss, then the last change. It holds while the
 * start screen shows, so a row never jumps under the pointer.
 */
import { kernel } from '@rumi/app-sdk';
import { useEffect, useMemo, useRef, useState } from 'react';
import { create } from 'zustand';
import { repoFit } from '../fit.ts';
import { filesOf } from '../Palette.tsx';
import { type Project, type ProjectFacts, type RumiRepo, sortProjects, weeksOf } from './model.ts';
import { useUsed } from './used.ts';

interface RecentStore {
  /** The repos that Rumi knows, or null while the first list loads. */
  repos: RumiRepo[] | null;
  /** What went wrong with the list, in the words of Rumi. */
  failed: string | null;
  facts: Record<string, ProjectFacts>;
}

export const useRecent = create<RecentStore>(() => ({ repos: null, failed: null, facts: {} }));

function put(repoId: string, facts: ProjectFacts): void {
  useRecent.setState((s) => ({
    facts: { ...s.facts, [repoId]: { ...s.facts[repoId], ...facts } },
  }));
}

// A few calls at a time: the facts of many projects never flood the kernel.
const LIMIT = 4;
const waiting: Array<() => Promise<unknown>> = [];
let running = 0;

function queue(task: () => Promise<unknown>, first = false): void {
  if (first) waiting.unshift(task);
  else waiting.push(task);
  pump();
}

function pump(): void {
  while (running < LIMIT && waiting.length > 0) {
    const task = waiting.shift();
    if (!task) return;
    running++;
    void task().finally(() => {
      running--;
      pump();
    });
  }
}

interface WeekReads {
  dates?: string[] | null;
  folders?: Array<{ counts: number[] }> | null;
  end?: number;
}

/** The two reads of the weeks of each project (model.ts weeksOf): the dates of the last commits, and the folders. */
const weekReads = new Map<string, WeekReads>();

function putWeeks(repoId: string, read: WeekReads): void {
  const r = { ...weekReads.get(repoId), ...read };
  weekReads.set(repoId, r);
  // The weeks show when both reads came (or failed): a knot never comes and goes again.
  if (r.dates === undefined || r.folders === undefined) return;
  if (r.dates === null && r.folders === null) put(repoId, { weeks: null });
  else put(repoId, { weeks: weeksOf(r.dates, r.folders, r.end ?? Date.now()) });
}

/**
 * The last change (the time of the last commit) and the dates of the last 50
 * commits. It comes first, because the order of the list needs it.
 */
function readLastChange(repoId: string): void {
  queue(
    () =>
      kernel
        .call<{ commits: Array<{ date: string }> }>('git.log', { repoId, limit: 50 }, 20_000)
        .then(
          (r) => {
            put(repoId, { lastChange: r.commits[0]?.date ?? null });
            putWeeks(repoId, { dates: r.commits.map((c) => c.date) });
          },
          () => {
            put(repoId, { lastChange: null });
            putWeeks(repoId, { dates: null });
          },
        ),
    true,
  );
}

function readGit(repoId: string): void {
  queue(() =>
    kernel.call<{ branch: string | null }>('git.status', { repoId }, 60_000).then(
      (r) => put(repoId, { branch: r.branch ?? null }),
      () => put(repoId, { branch: null }),
    ),
  );
  queue(() =>
    kernel
      .call<{ end: string; folders: Array<{ counts: number[] }> }>(
        'git.activity',
        { repoId },
        20_000,
      )
      .then(
        (r) => putWeeks(repoId, { folders: r.folders, end: Date.parse(r.end) || Date.now() }),
        () => putWeeks(repoId, { folders: null }),
      ),
  );
}

function readFiles(repoId: string): void {
  queue(() =>
    filesOf(repoId).then(
      (paths) => {
        const fit = repoFit(paths);
        put(repoId, { lang: fit.langs[0]?.lang ?? null, ide: fit.best });
      },
      () => put(repoId, { lang: null, ide: null }),
    ),
  );
}

const asked = new Set<string>();

function readFacts(repo: RumiRepo): void {
  if (asked.has(repo.id)) return;
  asked.add(repo.id);
  if (repo.state === 'missing') {
    // The folder is not there now: Moss reads nothing of it.
    put(repo.id, { branch: null, lastChange: null, lang: null, ide: null, weeks: null });
    return;
  }
  readLastChange(repo.id);
  readGit(repo.id);
  readFiles(repo.id);
}

let listing: Promise<void> | null = null;

/** Read the list of Rumi again, and the facts of the projects that are new in it. */
export function loadProjects(): Promise<void> {
  listing ??= kernel
    .call<{ repos: RumiRepo[] }>('repo.list', {}, 20_000)
    .then(
      (r) => {
        useRecent.setState({ repos: r.repos, failed: null });
        for (const repo of r.repos) readFacts(repo);
      },
      (e: unknown) =>
        useRecent.setState({
          failed: (e as Error).message || 'Moss could not read the projects of Rumi.',
        }),
    )
    .finally(() => {
      listing = null;
    });
  return listing;
}

let timer = 0;
const changed = new Map<string, number>();

kernel.onEvent((e) => {
  if (e.event.startsWith('repo.')) {
    // A project came or went: the list again, once for a burst of events. A removed row folds
    // away first (300 ms).
    window.clearTimeout(timer);
    timer = window.setTimeout(() => void loadProjects(), e.event === 'repo.unmounted' ? 360 : 150);
  } else if (e.event === 'git.changed') {
    const repoId = (e.data as { repoId?: unknown }).repoId;
    if (typeof repoId !== 'string' || !asked.has(repoId)) return;
    window.clearTimeout(changed.get(repoId));
    changed.set(
      repoId,
      window.setTimeout(() => {
        changed.delete(repoId);
        readLastChange(repoId);
        readGit(repoId);
      }, 600),
    );
  }
});

kernel.onState((s) => {
  if (s === 'locked' || s === 'closed') {
    asked.clear();
    weekReads.clear();
    useRecent.setState({ repos: null, failed: null, facts: {} });
  }
});

/** The time that the start screen waits for the last changes before it shows the order. */
const ORDER_WAIT_MS = 1500;

/**
 * The recent projects in their order, or null while Moss reads the list and
 * the last changes. The order holds while the start screen shows: a project
 * that comes later goes first (it is the newest), and a project that goes
 * away leaves its place.
 */
export function useProjects(): { projects: Project[] | null; failed: string | null } {
  const repos = useRecent((s) => s.repos);
  const facts = useRecent((s) => s.facts);
  const failed = useRecent((s) => s.failed);
  const used = useUsed((s) => s.used);
  const [late, setLate] = useState(false);
  const order = useRef<string[] | null>(null);

  useEffect(() => {
    void loadProjects();
    const t = window.setTimeout(() => setLate(true), ORDER_WAIT_MS);
    return () => window.clearTimeout(t);
  }, []);

  const projects = useMemo(() => {
    if (!repos) return null;
    const all = repos.map((r) => ({ ...r, used: used[r.id] ?? null, facts: facts[r.id] ?? {} }));
    if (!order.current) {
      const known = all.every((p) => p.facts.lastChange !== undefined);
      if (!known && !late) return null;
      order.current = sortProjects(all).map((p) => p.id);
    }
    const before = order.current;
    const fresh = sortProjects(all.filter((p) => !before.includes(p.id))).map((p) => p.id);
    const ids = [...fresh, ...before.filter((id) => all.some((p) => p.id === id))];
    order.current = ids;
    const byId = new Map(all.map((p) => [p.id, p]));
    return ids.map((id) => byId.get(id)).filter((p): p is (typeof all)[number] => p !== undefined);
  }, [repos, facts, used, late]);

  return { projects, failed };
}
