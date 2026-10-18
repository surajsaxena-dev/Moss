/**
 * The state of Settings while it shows: open or not, the changes of this
 * visit (the stack of Undo), the value of each row before its first change
 * (the dashed ring), and the IDE whose sheet shows in the margin.
 *
 * Settings shows over the room in front, which stays the room of Moss: Esc
 * (or closeSettings) shows that room again. A change of the room (the rail,
 * the switcher, ⌃⌘1 to ⌃⌘5) closes Settings too. A visit ends with its
 * stack: Undo works while Settings shows.
 *
 * This module has no rows in it (store.ts makes the changes), so the frame
 * of the rooms and the Moss menu can read it with no loop of imports.
 */
import { create } from 'zustand';
import type { IdeId } from '../ides.ts';
import { useMoss } from '../moss.ts';
import type { Change } from './model.ts';

export interface SettingsState {
  open: boolean;
  /** The changes of this visit, the last one at the end. */
  done: readonly Change[];
  /** The value of each changed row before its first change in this visit, by row id. */
  was: Readonly<Record<string, string>>;
  /** The IDE whose sheet shows in the margin, or null. */
  sheet: IdeId | null;
  /** The number of the last change or Undo: the line of the change shows it again. */
  n: number;
}

const CLOSED: SettingsState = { open: false, done: [], was: {}, sheet: null, n: 0 };

export const useSettings = create<SettingsState>(() => CLOSED);

/** Show Settings over the room in front. */
export function openSettings(): void {
  if (useSettings.getState().open) return;
  useSettings.setState({ ...CLOSED, open: true });
}

/** Go back to the room before. The stack of Undo and the dashed rings end with the visit. */
export function closeSettings(): void {
  if (!useSettings.getState().open) return;
  useSettings.setState(CLOSED);
}

/** True while Settings shows. */
export function settingsShow(): boolean {
  return useSettings.getState().open;
}

/** Show the sheet of an IDE in the margin (null: none). The same IDE again closes it. */
export function toggleSheet(ide: IdeId | null): void {
  useSettings.setState((s) => ({ sheet: ide === null || s.sheet === ide ? null : ide }));
}

/** Show the sheet of an IDE in the margin. */
export function showSheet(ide: IdeId): void {
  if (useSettings.getState().sheet !== ide) useSettings.setState({ sheet: ide });
}

// A change of the room closes Settings: the room comes in front.
useMoss.subscribe((s, before) => {
  if (s.room !== before.room) closeSettings();
});
