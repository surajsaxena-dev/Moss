/**
 * The keys of Settings: ⌘, opens it from any room; while it shows, Esc goes
 * back to the room before and ⌘Z undoes the last change.
 */
import { useEffect } from 'react';
import { closeSettings, openSettings, useSettings } from './state.ts';
import { undo } from './store.ts';

/** A key, as Settings reads it. */
export interface KeyLike {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/** What a key does, with Settings open or not. Null: nothing. */
export function settingsKey(e: KeyLike, open: boolean): 'open' | 'close' | 'undo' | null {
  const cmd = e.metaKey && !e.ctrlKey && !e.altKey;
  if (cmd && !e.shiftKey && (e.key === ',' || e.code === 'Comma')) return open ? null : 'open';
  if (!open) return null;
  if (e.key === 'Escape' && !e.metaKey && !e.ctrlKey && !e.altKey) return 'close';
  if (cmd && !e.shiftKey && (e.key.toLowerCase() === 'z' || e.code === 'KeyZ')) return 'undo';
  return null;
}

/** True when a key goes to a field of text: there ⌘Z undoes the typing, not a choice. */
function inText(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  return (
    t.isContentEditable ||
    t.tagName === 'INPUT' ||
    t.tagName === 'TEXTAREA' ||
    t.tagName === 'SELECT'
  );
}

/**
 * The keys of Settings, on the window. ⌘, goes first (an editor keeps no
 * such key); Esc and ⌘Z come last, after a menu or a sheet took its own Esc.
 */
export function useSettingsKeys(): void {
  useEffect(() => {
    const first = (e: KeyboardEvent) => {
      if (settingsKey(e, useSettings.getState().open) !== 'open') return;
      e.preventDefault();
      e.stopPropagation();
      openSettings();
    };
    const last = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const what = settingsKey(e, useSettings.getState().open);
      if (what === 'close') {
        e.preventDefault();
        closeSettings();
      } else if (what === 'undo' && !inText(e.target)) {
        e.preventDefault();
        undo();
      }
    };
    window.addEventListener('keydown', first, true);
    window.addEventListener('keydown', last);
    return () => {
      window.removeEventListener('keydown', first, true);
      window.removeEventListener('keydown', last);
    };
  }, []);
}
