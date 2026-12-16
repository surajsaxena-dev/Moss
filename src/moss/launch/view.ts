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
