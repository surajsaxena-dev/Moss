/**
 * The view of Gusto: its launch path or its code. The bottom bar and the
 * launch path share it.
 */
import { create } from 'zustand';

export type GustoView = 'launch' | 'code';

export const useGustoView = create<{
  view: GustoView;
  /** The local cloud of step 5 is open. */
  cloud: boolean;
  setView(view: GustoView): void;
  openCloud(): void;
}>((set) => ({
  view: 'launch',
  cloud: false,
  setView: (view) => set({ view, cloud: false }),
  openCloud: () => set({ view: 'launch', cloud: true }),
}));

/** Open a file of the repo in the code view, at its line. */
export function openInCode(repoId: string, path: string, line: number | null): void {
  useGustoView.getState().setView('code');
  // The editor loads on demand: this small store stays light for the bar and the tests.
  void import('../docs.ts').then((d) => d.openFile(repoId, path, line ?? undefined));
}
