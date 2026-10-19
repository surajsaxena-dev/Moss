/**
 * The key of the Git sheet: ⌃⌘G opens or closes it for the repo in front. It
 * works in every room and every look, as the keys of Pulse do. The keys
 * inside the sheet (⌘↩ commits, ⇧⌘↩ commits and pushes, Esc closes) belong
 * to the sheet.
 */
import { useCode } from '../store.ts';
import { closeGit, openGit, useGit } from './store.ts';

/** The key handler of the Git sheet (on the window, before the keys of the rooms). */
export function gitKey(e: KeyboardEvent): boolean {
  if (
    e.ctrlKey &&
    e.metaKey &&
    !e.altKey &&
    !e.shiftKey &&
    (e.key.toLowerCase() === 'g' || e.code === 'KeyG')
  ) {
    const repoId = useCode.getState().repoId;
    if (!repoId) return false;
    if (useGit.getState().openFor) closeGit();
    else openGit(repoId);
    return true;
  }
  return false;
}

let started = false;

/** Start the key of the sheet once. */
export function startGitKeys(): void {
  if (started) return;
  started = true;
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.defaultPrevented || !document.hasFocus()) return;
      if (gitKey(e)) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true,
  );
}
