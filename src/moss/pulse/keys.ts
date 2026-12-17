/**
 * The keys of Pulse. They work in every room and every look:
 *
 * - ⌘↩ sends the request in front (of the sheet, of the room, or the request
 *   page of the IDE in front); ⇧⌘↩ shows the plan of its set.
 * - While a plan shows: ↩ sends its requests, Esc puts it away.
 * - ⌃⌘R opens or closes the quick sheet; ⌃⌘5 opens the room of Pulse (also
 *   when it is not on the rail).
 *
 * A key in another text field (a terminal, the message of a commit) stays
 * with that field.
 */
import { openRoom, useMoss } from '../moss.ts';
import { useCode } from '../store.ts';
import { closeSheet, frontRequest, toggleSheet, usePulseUi } from './front.ts';
import { runSetFrom, sendFrom } from './Page.tsx';
import { cancelPlan, confirmPlan, shownPlan } from './plan.ts';
import { sendShown } from './room/act.ts';

/** True when the key comes from a field of text that is not a request of Pulse. */
function inOtherField(e: KeyboardEvent): boolean {
  const el = e.composedPath()[0] as HTMLElement | undefined;
  if (!el || typeof el.closest !== 'function') return false;
  if (el.closest('.pl-req, .pl-sheet')) return false;
  if (el.closest('.cm-editor')) return true;
  return el.closest('input, textarea, select, [contenteditable="true"], .xterm') !== null;
}

/** True when the key comes to a button that is not the default button of the plan. */
function onOtherButton(e: KeyboardEvent): boolean {
  const el = e.composedPath()[0] as HTMLElement | undefined;
  if (!el || typeof el.closest !== 'function') return false;
  const button = el.closest('button, a[href], [role="button"], summary');
  return button !== null && button.getAttribute('data-testid') !== 'pulse-plan-send';
}

/** The key handler of Pulse (on the window, before the keys of the rooms). */
export function pulseKey(e: KeyboardEvent): boolean {
  const k = e.key.toLowerCase();
  // A plan that shows waits for its answer: ↩ is yes, Esc is no (not in another field of text).
  if (shownPlan() && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.isComposing) {
    if (e.key === 'Escape') {
      cancelPlan();
      return true;
    }
    // A button with the focus (Cancel, a link) takes its own ↩.
    if (e.key === 'Enter' && !inOtherField(e) && !onOtherButton(e)) {
      void confirmPlan();
      return true;
    }
  }
  if (e.ctrlKey && e.metaKey && !e.altKey && !e.shiftKey && (k === 'r' || e.code === 'KeyR')) {
    toggleSheet();
    return true;
  }
  if (
    e.ctrlKey &&
    e.metaKey &&
    !e.altKey &&
    !e.shiftKey &&
    (e.key === '5' || e.code === 'Digit5')
  ) {
    closeSheet();
    openRoom('pulse');
    return true;
  }
  if (e.key === 'Escape' && usePulseUi.getState().sheet) {
    closeSheet();
    return true;
  }
  if (e.key === 'Enter' && e.metaKey && !e.ctrlKey && !e.altKey) {
    // The sheet of a pasted cURL sends its own request.
    if (inOtherField(e) || usePulseUi.getState().curl) return false;
    const front = frontRequest();
    if (!front) return false;
    if (e.shiftKey) runSetFrom(front.repoId, front.path);
    else if (useMoss.getState().room === 'pulse' && !usePulseUi.getState().sheet)
      void sendShown(front.repoId, front.path);
    else sendFrom(front.repoId, front.path);
    return true;
  }
  // The commands of Moss also in the room of Pulse.
  if (useMoss.getState().room === 'pulse' && e.metaKey && e.shiftKey && !e.ctrlKey && k === 'p') {
    useCode.setState({ palette: 'commands' });
    return true;
  }
  return false;
}

let started = false;
export function startKeys(): void {
  if (started) return;
  started = true;
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.defaultPrevented || !document.hasFocus()) return;
      if (pulseKey(e)) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true,
  );
}
