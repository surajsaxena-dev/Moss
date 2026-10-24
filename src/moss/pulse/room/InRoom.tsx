/**
 * A sheet that a part of the page opens (Accept a place, Restore a
 * snapshot) shows over the whole room, as the sheets of the room do: its
 * parts go into the root of the room, so the scroll of the page never moves
 * it out of the window.
 */
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';

export function InRoom({ children }: { children: ReactNode }) {
  const room = document.querySelector('.pr-room');
  return room ? createPortal(children, room) : children;
}
