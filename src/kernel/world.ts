/**
 * World data for Moss: the islands (the mounted repos) with their top
 * folders. A repo without a scan gets one, so its folders show.
 *
 * Moss needs only the repos. The maps of the desktop stay out of this store.
 */
import { KernelCallError, kernel } from '@rumi/app-sdk';
import { create } from 'zustand';

/** A top folder of a repo, with its counts. */
export interface DistrictData {
  name: string;
  files: number;
  bytes: number;
  maps: number;
}

/** A repo of Rumi. */
export interface IslandData {
  repoId: string;
  name: string;
  state: 'ready' | 'missing';
  files: number;
  bytes: number;
  scannedAt: string | null;
  maps: number;
  districts: DistrictData[];
}

interface WorldStore {
  islands: IslandData[];
  loaded: boolean;
  error: string | null;
}

export const useWorld = create<WorldStore>(() => ({
  islands: [],
  loaded: false,
  error: null,
}));

const scanned = new Set<string>();
let timer = 0;

export async function refreshWorld(): Promise<void> {
  if (kernel.state !== 'online') return;
  try {
    const { islands } = await kernel.call<{ islands: IslandData[] }>('world.get');
    useWorld.setState({ islands, loaded: true, error: null });
    for (const island of islands) {
      if (island.state === 'ready' && island.scannedAt === null && !scanned.has(island.repoId)) {
        scanned.add(island.repoId);
        void kernel
          .call('job.submit', { kind: 'fs.scan', repoId: island.repoId })
          .catch(() => scanned.delete(island.repoId));
      }
    }
  } catch (e) {
    useWorld.setState({
      error: e instanceof KernelCallError ? e.message : 'The repos did not load.',
    });
  }
}

/** Refresh soon, once for a burst of events. */
function soon(): void {
  window.clearTimeout(timer);
  timer = window.setTimeout(() => void refreshWorld(), 150);
}

kernel.onState((s) => {
  if (s === 'online') soon();
  // A locked or closed desktop keeps no repo data in the page.
  else if (s === 'locked' || s === 'closed')
    useWorld.setState({ islands: [], loaded: false, error: null });
});

kernel.onEvent((e) => {
  if (e.event.startsWith('repo.')) soon();
  else if (e.event === 'job.done' && (e.data as { kind?: string }).kind === 'fs.scan') soon();
});
