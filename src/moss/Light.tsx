/**
 * The light of a change of room (light.ts has its rules, moss-light.css its
 * colors, sizes and motion). It replaces the band of glass that swept the
 * window before.
 *
 * The light lies in the frame of the room in front: the root of Threadwork
 * (.tw) or of another look (.rumi-look). The frame isolates its layers, so
 * the fan of Lamp under the panels lights the ground of the frame (the top
 * bar, the gaps, the status line), and the layers over the panels stay under
 * the menus and sheets. Each new room and each new look puts a new frame in
 * the window: the light follows it.
 *
 * Each layer holds a fixed gradient with a fixed mask; only its opacity, its
 * scale and its turn move, so the gradients are painted once. The light takes
 * no pointer and makes no layout.
 */
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  endOf,
  type LightPart,
  type LightPlay,
  type LightScene,
  NO_PLAY,
  partsOf,
  playOf,
} from './light.ts';
import { lightColorsOf, lightStyleOf, type Room, useMoss } from './moss.ts';

/** The frame of the room in front, in the root of Moss. */
function stageIn(root: HTMLElement | null): HTMLElement | null {
  return root?.querySelector<HTMLElement>(':scope > .tw, :scope > .rumi-look') ?? null;
}

/**
 * The time after the start of Moss with no light. The room that Moss shows
 * at the start (also one that the params of the window open) comes with no
 * motion.
 */
const START_MS = 600;

export function RoomLight({ room, root }: { room: Room; root: RefObject<HTMLElement | null> }) {
  const style = useMoss((s) => lightStyleOf(s));
  const colors = useMoss((s) => lightColorsOf(s));
  const [play, setPlay] = useState<LightPlay>(NO_PLAY);
  const [stage, setStage] = useState<HTMLElement | null>(null);
  const seen = useRef<LightScene | null>(null);
  const started = useRef(false);

  useEffect(() => {
    const t = window.setTimeout(() => {
      started.current = true;
    }, START_MS);
    return () => window.clearTimeout(t);
  }, []);

  // A new room or a new choice: the light plays in the same frame as the new room.
  useLayoutEffect(() => {
    const before = seen.current;
    const now = { room, style, colors };
    seen.current = now;
    if (before && started.current) setPlay((p) => playOf(p, before, now));
  }, [room, style, colors]);

  // The frame in front: after a new room or a new look, the light moves to the new frame.
  useLayoutEffect(() => {
    const next = stageIn(root.current);
    setStage((s) => (s === next ? s : next));
  });

  const parts = partsOf(play, { room, style, colors });
  if (!stage || parts.length === 0) return null;
  return createPortal(
    parts.map((p) => (
      <Light key={p.key} part={p} onEnd={() => setPlay((q) => endOf(q, p.n, p.state))} />
    )),
    stage,
  );
}

function Light({ part, onEnd }: { part: LightPart; onEnd: () => void }) {
  return (
    <div
      className={`moss-light is-${part.style} is-${part.state} from-${part.corner} set-${part.set}`}
      aria-hidden
      data-testid="moss-light"
      onAnimationEnd={(e) => {
        // The light ends with the life of its main layer, the first one: the others end with it or before it.
        if (part.state !== 'rest' && e.target === e.currentTarget.firstElementChild) onEnd();
      }}
    >
      {part.layers.map((layer) => (
        <span key={layer} className={`moss-light-layer is-${layer}`}>
          <span className="moss-light-source" />
        </span>
      ))}
    </div>
  );
}
