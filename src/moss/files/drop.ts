/**
 * Files dropped from Finder onto the tree, Blueprint or Orbit.
 *
 * 1. While files are over a surface, the surface shows its target folder
 *    (`useFileDrop` gives the handlers, `DropVeil` draws the target).
 * 2. On a drop the plan comes first (planDrop): new files, clashes, skipped
 *    files. A clash asks "Keep both" or "Replace" (DropSheet).
 * 3. The uploads run one after the other with progress, in chunks (upload.ts).
 * 4. The new files are marked fresh: the tree flashes them and Orbit lets
 *    their nodes come in, with their links.
 */
import { kernel } from '@rumi/app-sdk';
import { type DragEvent, useCallback, useRef, useState } from 'react';
import { create } from 'zustand';
import { toast } from '../../ui/toast.ts';
import { ensureWrite, pathsIn } from './actions.ts';
import {
  type DropFile,
  type DropItem,
  type Job,
  planDrop,
  planWords,
  resolveDrop,
} from './model.ts';
import { markFresh } from './store.ts';
import { uploadFile } from './upload.ts';

export type DropSurface = 'orbit' | 'blueprint' | 'tree';

/** One thing from Finder: a file, or a folder (which does not upload yet). */
interface Dropped extends DropFile {
  file: File | null;
}

export interface DropJob {
  repoId: string;
  folder: string;
  dropped: Dropped[];
  items: DropItem[];
  stage: 'clash' | 'upload' | 'done';
  jobs: Job[];
  /** Bytes sent for each item of the plan. */
  sent: number[];
  /** Items that are in the repo now. */
  done: number[];
  /** Why an item failed. */
  failed: Record<number, string>;
  /** The file that a clash would replace: its size and its time. */
  existing: Record<number, { size: number; mtime: string }>;
  stopped: boolean;
}

interface DropStore {
  job: DropJob | null;
}

export const useDrop = create<DropStore>(() => ({ job: null }));

const patch = (p: Partial<DropJob>) =>
  useDrop.setState((s) => (s.job ? { job: { ...s.job, ...p } } : s));

let abort: AbortController | null = null;
let dismissTimer = 0;

export function dismissDrop(): void {
  window.clearTimeout(dismissTimer);
  useDrop.setState({ job: null });
}

/** Take the files out of a drop event. This must run inside the event. */
export function readDrop(e: DataTransfer): Dropped[] {
  const out: Dropped[] = [];
  const items = [...e.items].filter((i) => i.kind === 'file');
  if (items.length) {
    for (const item of items) {
      const entry = (
        item as DataTransferItem & { webkitGetAsEntry?: () => { isDirectory: boolean } | null }
      ).webkitGetAsEntry?.();
      const file = item.getAsFile();
      if (entry?.isDirectory)
        out.push({ name: file?.name ?? 'folder', size: 0, dir: true, file: null });
      else if (file) out.push({ name: file.name, size: file.size, file });
    }
    return out;
  }
  for (const f of [...e.files]) out.push({ name: f.name, size: f.size, file: f });
  return out;
}

export async function handleDrop(
  repoId: string,
  folder: string,
  dropped: Dropped[],
): Promise<void> {
  if (dropped.length === 0) return;
  if (useDrop.getState().job && useDrop.getState().job?.stage !== 'done') {
    toast('Wait for the upload that runs now.', { tone: 'error' });
    return;
  }
  if (!(await ensureWrite(repoId))) return;
  window.clearTimeout(dismissTimer);
  const taken = await pathsIn(repoId, folder);
  const items = planDrop(
    folder,
    dropped.map(({ name, size, dir }) => ({ name, size, ...(dir ? { dir } : {}) })),
    taken,
  );
  const job: DropJob = {
    repoId,
    folder,
    dropped,
    items,
    stage: 'upload',
    jobs: [],
    sent: items.map(() => 0),
    done: [],
    failed: {},
    existing: {},
    stopped: false,
  };
  if (items.every((i) => i.status === 'skip')) {
    useDrop.setState({ job: { ...job, stage: 'done' } });
    return;
  }
  if (items.some((i) => i.status === 'clash')) {
    // The sheet compares the file in the folder with the one you dropped.
    for (const [i, it] of items.entries()) {
      if (it.status !== 'clash' || Object.keys(job.existing).length >= 8) continue;
      try {
        const st = await kernel.call<{ size: number; mtime: string }>('fs.stat', {
          repoId,
          path: it.path,
        });
        job.existing[i] = { size: st.size, mtime: st.mtime };
      } catch {
        // The sheet shows the new file only.
      }
    }
    useDrop.setState({ job: { ...job, stage: 'clash' } });
    return;
  }
  useDrop.setState({ job });
  void runUploads('keep');
}

/** The answer of the clash sheet. */
export function answerClash(choice: 'replace' | 'keep'): void {
  void runUploads(choice);
}

export function stopUpload(): void {
  abort?.abort();
  patch({ stopped: true });
}

async function runUploads(choice: 'replace' | 'keep'): Promise<void> {
  const job = useDrop.getState().job;
  if (!job) return;
  const taken = await pathsIn(job.repoId, job.folder);
  const jobs = resolveDrop(job.items, choice, taken);
  patch({ stage: 'upload', jobs });
  abort = new AbortController();
  const { signal } = abort;
  const added: string[] = [];
  let replaced = false;
  for (const j of jobs) {
    const file = job.dropped[j.index]?.file;
    if (!file) continue;
    if (signal.aborted) break;
    try {
      const r = await uploadFile(
        job.repoId,
        file,
        j.path,
        j.overwrite,
        (sent) =>
          useDrop.setState((s) => {
            if (!s.job) return s;
            const next = [...s.job.sent];
            next[j.index] = sent;
            return { job: { ...s.job, sent: next } };
          }),
        signal,
      );
      added.push(r.path);
      if (j.overwrite) replaced = true;
      useDrop.setState((s) => (s.job ? { job: { ...s.job, done: [...s.job.done, j.index] } } : s));
    } catch (error) {
      if (signal.aborted) break;
      const message = (error as Error).message || 'The upload failed.';
      useDrop.setState((s) =>
        s.job ? { job: { ...s.job, failed: { ...s.job.failed, [j.index]: message } } } : s,
      );
    }
  }
  patch({ stage: 'done' });
  const after = useDrop.getState().job;
  if (added.length) {
    markFresh(added);
    const words =
      added.length === 1 ? (added[0]?.split('/').pop() ?? 'file') : `${added.length} files`;
    toast(`Added ${words}.`, {
      ...(replaced
        ? {}
        : { action: { label: 'Undo', run: () => void removeAdded(job.repoId, added) } }),
    });
  }
  // A drop with no trouble closes its tray soon. A tray with skipped or failed files stays longer.
  const quiet =
    after !== null &&
    Object.keys(after.failed).length === 0 &&
    !after.items.some((i) => i.status === 'skip');
  dismissTimer = window.setTimeout(dismissDrop, quiet ? 1600 : 9000);
}

async function removeAdded(repoId: string, paths: string[]): Promise<void> {
  try {
    for (const path of paths) await kernel.call('fs.remove', { repoId, path }, 30_000);
    toast(paths.length === 1 ? 'Removed the file again.' : `Removed ${paths.length} files again.`);
  } catch (error) {
    toast((error as Error).message, { tone: 'error' });
  }
}

/** What a plan says in one line, for the sheet. */
export const wordsOf = planWords;

// ---- The hook of a surface --------------------------------------------------------------------

/** True when the drag carries files from Finder (not a row of the tree). */
const isFiles = (e: DragEvent) => [...(e.dataTransfer?.types ?? [])].includes('Files');

export interface DropTarget {
  folder: string;
  /** The line under the folder name on the target: "next to Header.tsx". */
  note: string;
}

/**
 * The handlers of a surface that takes files from Finder. `resolve` finds the
 * target folder from the pointer (a folder row of the tree) or ignores the
 * pointer (Orbit and Blueprint use the folder of the file in view).
 */
export function useFileDrop(
  repoId: string,
  resolve: (e: DragEvent) => DropTarget | null,
): {
  over: { folder: string; note: string; count: number } | null;
  props: {
    onDragEnter: (e: DragEvent) => void;
    onDragOver: (e: DragEvent) => void;
    onDragLeave: (e: DragEvent) => void;
    onDrop: (e: DragEvent) => void;
  };
} {
  const [over, setOver] = useState<{ folder: string; note: string; count: number } | null>(null);
  const depth = useRef(0);

  const track = useCallback(
    (e: DragEvent) => {
      if (!isFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      const t = resolve(e);
      if (!t) return;
      const count = e.dataTransfer?.items.length ?? 0;
      setOver((cur) =>
        cur && cur.folder === t.folder && cur.note === t.note && cur.count === count
          ? cur
          : { ...t, count },
      );
    },
    [resolve],
  );

  return {
    over,
    props: {
      onDragEnter: (e) => {
        if (!isFiles(e)) return;
        depth.current++;
        track(e);
      },
      onDragOver: track,
      onDragLeave: (e) => {
        if (!isFiles(e)) return;
        depth.current = Math.max(0, depth.current - 1);
        if (depth.current === 0) setOver(null);
      },
      onDrop: (e) => {
        if (!isFiles(e) || !e.dataTransfer) return;
        e.preventDefault();
        depth.current = 0;
        const t = resolve(e);
        setOver(null);
        if (!t) return;
        // The files are read inside the event: the browser clears them after it.
        const dropped = readDrop(e.dataTransfer);
        void handleDrop(repoId, t.folder, dropped);
      },
    },
  };
}
