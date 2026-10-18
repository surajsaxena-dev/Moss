/**
 * The changes of Settings: a choice applies at once and goes on the stack of
 * Undo; "Back to the defaults" is one change; Undo takes back the last one.
 * The old value of each row stays known for its dashed ring (state.ts).
 */
import { applyChoice, applyDefaults, type Change, undoChange } from './model.ts';
import { useSettings } from './state.ts';

export {
  closeSettings,
  openSettings,
  settingsShow,
  showSheet,
  toggleSheet,
  useSettings,
} from './state.ts';

function push(change: Change | null): void {
  if (!change) return;
  useSettings.setState((s) => {
    const was = { ...s.was };
    for (const step of change.steps) if (!(step.row in was)) was[step.row] = step.before;
    return { done: [...s.done, change], was, n: s.n + 1 };
  });
}

/** Choose a value of a row: it applies at once, and Undo takes it back. */
export function choose(rowId: string, value: string): void {
  push(applyChoice(rowId, value));
}

/** Every choice back to its value for a new person, as one change (one Undo takes it back). */
export function backToDefaults(): void {
  push(applyDefaults());
}

/** Take back the last change of this visit. False when there is none. */
export function undo(): boolean {
  const s = useSettings.getState();
  const last = s.done[s.done.length - 1];
  if (!last) return false;
  undoChange(last);
  useSettings.setState({ done: s.done.slice(0, -1), n: s.n + 1 });
  return true;
}
