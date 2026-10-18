/**
 * Rail breath, the third style of the switcher (⌃⌘M), as the rail of the
 * rooms (thread/Window.tsx) sees it. While the switcher is open, the rail
 * takes a breath and grows from its top edge, the keys 1 to 4 take the place
 * of the marks of the IDEs, and the pill goes to the target in its hue; the
 * room in front keeps a small dot. Pointing at an IDE moves the target; a
 * click changes to it. After a change, the rail of the new room breathes out.
 *
 * The rest of the style (the tag that hangs from the pill, the wash of the
 * window, and a rail of its own for a look with no rail) is RailBreath.tsx.
 */
import type { ButtonHTMLAttributes, CSSProperties } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { IDES } from '../ides.ts';
import { openRoom, type Room, switcherStyleOf, useMoss } from '../moss.ts';
import { hueVars } from '../thread/parts.tsx';
import { useFinish } from './parts.tsx';
import { cancelSwitch, commitSwitch, pointAt, useSwitcher } from './state.ts';

type RailButton = ButtonHTMLAttributes<HTMLButtonElement> & {
  'data-key'?: string;
  'data-to'?: string;
};

export interface RailBreath {
  /** "is-breath" while the rail is the switcher, "is-exhale" while it breathes out. */
  className: string;
  /** The room of the pill while the rail is the switcher, or null: the room in front. */
  pill: string | null;
  /** The hue of the pill. */
  style: CSSProperties | undefined;
  /** What the button of a room adds while the rail breathes. */
  button(id: string): RailButton | undefined;
}

/** The rail of the rooms while the switcher breathes on it, or null while it is only the rail. */
export function useRailBreath(): RailBreath | null {
  const style = useMoss((s) => switcherStyleOf(s));
  const mode = useFinish();
  const s = useSwitcher(
    useShallow((x) => ({
      open: x.open,
      exhale: x.exhale,
      rail: x.rail,
      pill: x.pill,
      breath: x.breath,
    })),
  );
  if (style !== 'rail-breath' || s.rail !== 'real' || !(s.open || s.exhale)) return null;
  const pill = s.open ? (IDES[s.pill]?.id ?? null) : null;
  return {
    className: s.open ? 'is-breath' : 'is-exhale',
    pill,
    style: {
      ...(pill ? hueVars(pill, mode) : {}),
      '--sw-breath': String(s.breath),
    } as CSSProperties,
    button(id) {
      const i = IDES.findIndex((d) => d.id === id);
      const d = IDES[i];
      // Moss Home (and any room that is not an IDE) is not a target: a click goes there.
      if (!d)
        return s.open
          ? {
              onClick: () => {
                cancelSwitch();
                openRoom(id as Room);
              },
            }
          : undefined;
      const base: RailButton = { 'data-key': String(i + 1), style: hueVars(id, mode) };
      if (!s.open) return base;
      return {
        ...base,
        'data-to': i === s.pill ? '' : undefined,
        'aria-label': `${d.name}: ${d.way}. Control-Command-${i + 1}.`,
        onPointerMove: (e) => pointAt(i, e),
        onClick: () => commitSwitch(i),
      };
    },
  };
}
