/**
 * The keys of the bottom bar. Most features have their key already (the keys of each IDE); the bar
 * binds the keys of board 39 that no other command uses (BOUND in model.ts). They work in every room.
 *
 * A key does nothing while the question sheet shows, while the start screen or Settings shows, or in a
 * terminal (Control and a letter belong to the shell there; Command keys still work).
 */
import { useAsk } from '../../kernel/access.ts';
import { ideDef, isIde } from '../ides.ts';
import { useMoss } from '../moss.ts';
import { settingsShow } from '../settings/state.ts';
import { useStart } from '../start/store.ts';
import { useCode } from '../store.ts';
import { runItem } from './items.ts';
import { BOUND, type BoundKey } from './model.ts';

/** True when a keyboard event is this key. The modifiers must be the same. */
export function matches(
  e: Pick<KeyboardEvent, 'code' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>,
  b: BoundKey,
): boolean {
  return (
    e.code === b.code &&
    !!b.meta === e.metaKey &&
    !!b.ctrl === e.ctrlKey &&
    !!b.shift === e.shiftKey &&
    !!b.alt === e.altKey
  );
}

/** The feature that a key opens in an IDE's keymap, or null. */
export function itemOfKey(
  e: Pick<KeyboardEvent, 'code' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>,
  keymap: string,
): BoundKey['id'] | null {
  for (const b of BOUND)
    if (matches(e, b) && (b.keymaps as readonly string[]).includes(keymap)) return b.id;
  return null;
}

let started = false;

/** Start the keys of the bar once, on the window, before the keys of the rooms. */
export function startBarKeys(): void {
  if (started) return;
  started = true;
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.defaultPrevented || !document.hasFocus()) return;
      if (useAsk.getState().queue.length > 0 || useStart.getState().open || settingsShow()) return;
      const room = useMoss.getState().room;
      const def = ideDef(isIde(room) ? room : useCode.getState().ide);
      const id = itemOfKey(e, def.keymap);
      if (!id) return;
      // In a terminal the shell owns Control and a letter.
      const target = (e.composedPath?.()[0] ?? e.target) as HTMLElement | null;
      if (!e.metaKey && target?.closest?.('.xterm')) return;
      e.preventDefault();
      e.stopPropagation();
      runItem(id);
    },
    true,
  );
}
