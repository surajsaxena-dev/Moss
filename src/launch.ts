/**
 * The start of the page, and where Moss was.
 *
 * - At its first "online", Moss asks Enigma where it was (`app.ready`). The
 *   answer `{ open }` holds the project and the room of the last session, and
 *   Moss opens them like any other params. The IDEs wait for the answer, so
 *   they do not open the wrong place first.
 * - Enigma can also tell Moss to open something later (the event `app.open`).
 * - When the project or the room in front changes, Moss tells Enigma
 *   (`app.remember`), so the next start opens there.
 */
import { kernel } from '@engine';
import { create } from 'zustand';
import { setParams } from './nav.ts';

interface LaunchStore {
  /** `app.ready` answered (or failed): the IDEs may show. */
  ready: boolean;
}

export const useLaunch = create<LaunchStore>(() => ({ ready: false }));

/** The first start: ask where Moss was, and open it. */
export async function launch(): Promise<void> {
  try {
    const { open } = await kernel.call<{ open?: Record<string, unknown> | null }>(
      'app.ready',
      {},
      8000,
    );
    if (open) setParams(open);
  } catch {
    // An engine without `app.ready` just opens Moss at its start screen.
  } finally {
    useLaunch.setState({ ready: true });
  }
}

/** Start `launch` at the first "online", and listen to `app.open`. */
export function watchLaunch(): void {
  let first = true;
  kernel.onState((s) => {
    if (s === 'online' && first) {
      first = false;
      void launch();
    }
  });
  kernel.onEvent((e) => {
    if (e.event === 'app.open') setParams(e.data);
  });
}
