/**
 * The sheen: when you open an IDE, a band of glass in its hue sweeps once
 * over the window (760 ms). It tells you that the room changed, and to
 * which hue. It shows only on a change of room, never at the start of Moss.
 *
 * With "reduce motion", the band does not move: the room changes with a
 * short fade of its hue. The sheen takes no pointer: it never blocks a click.
 */
import { useEffect, useRef, useState } from 'react';
import { isIde } from '../ides.ts';
import type { Room } from '../moss.ts';

/** True when a change from one room to another shows the sheen: the new room is an IDE. */
export function sweepsTo(from: Room | null, to: Room): boolean {
  return from !== null && from !== to && isIde(to);
}

export function Sheen({ room }: { room: Room }) {
  const before = useRef<Room | null>(null);
  const [sweep, setSweep] = useState(0);

  useEffect(() => {
    if (sweepsTo(before.current, room)) setSweep((n) => n + 1);
    before.current = room;
  }, [room]);

  if (sweep === 0) return null;
  // A new key starts the band again for each change of room.
  return (
    <div
      key={sweep}
      className="tw-sheen"
      aria-hidden
      onAnimationEnd={(e) => {
        if (e.target === e.currentTarget) setSweep(0);
      }}
    >
      <i />
    </div>
  );
}
