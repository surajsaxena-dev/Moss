/**
 * Gusto shows its launch path first. A part of the code view that you reach by
 * its old way (a file that opens, a key that shows the panel, a command of the
 * palette) brings the code view with it: the way still works. The side view is
 * not such a part: it stands beside the launch path too.
 */
import { useEffect } from 'react';
import { useCode } from '../store.ts';
import { useGustoView } from './view.ts';

/** The state of the workbench that only the code view shows. */
function mark(s: ReturnType<typeof useCode.getState>): string {
  return [s.active, s.panel, s.panelTab, s.split, s.tabs.length].join('|');
}

/** While the launch path shows, a change of the workbench opens the code view. */
export function useCodeFollow(on: boolean): void {
  useEffect(() => {
    if (!on) return;
    const t0 = Date.now();
    let last = mark(useCode.getState());
    return useCode.subscribe((s) => {
      const now = mark(s);
      if (now === last) return;
      last = now;
      // A room that has just opened sets up its view: that is not a choice of yours.
      if (Date.now() - t0 < 400) return;
      if (useGustoView.getState().view === 'launch') useGustoView.getState().setView('code');
    });
  }, [on]);
}

/** A file of the JVM that opens in Gusto needs the code view: say so before the room opens. */
export function showCode(): void {
  useGustoView.getState().setView('code');
}
