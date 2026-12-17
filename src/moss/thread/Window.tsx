/**
 * The frame of Threadwork: the hue of a room and its body, for Moss Home and for each IDE in the look
 * Threadwork.
 *
 * - The top bar and the bottom bar belong to Moss (bar/): the mark, the repo chip, the IDE pill and
 *   Search at the top; every feature as an icon at the bottom. They are the same in every room, so
 *   the frame has none.
 * - The frame gives the hue of the room in front to its parts (--hue…), from the theme of the room
 *   (themes.ts). Moss Home has a hue of its own.
 * - A room that has facts of its own (Moss Home, Pulse, Settings) gives them as a quiet line under its
 *   body.
 */
import type { ReactNode, RefObject } from 'react';

/** The frame of a room of Threadwork. */
export function TwFrame({
  hue,
  foot,
  footEnd,
  children,
  testId,
  className = '',
  bodyClassName = '',
  rootRef,
}: {
  /** The hue of the room: an IDE id, or "home". */
  hue: string;
  /** The facts of the room, at the start of its line. */
  foot?: ReactNode;
  /** The controls of the room, at the end of its line. */
  footEnd?: ReactNode;
  children: ReactNode;
  testId?: string;
  className?: string;
  bodyClassName?: string;
  /** The root of the frame, for the keys of a room that also work in the room (Zeal). */
  rootRef?: RefObject<HTMLDivElement | null>;
}) {
  return (
    <div ref={rootRef} className={`tw is-${hue} ${className}`} data-testid={testId} data-tw-root>
      <div className={`tw-body ${bodyClassName}`}>{children}</div>
      {foot || footEnd ? (
        <footer className="tw-status">
          {foot}
          {footEnd ? <span className="tw-status-end">{footEnd}</span> : null}
        </footer>
      ) : null}
    </div>
  );
}
