/**
 * The light of a change of room: when you go to an IDE, a soft light of four
 * colors comes from a corner of the window and flows a little, as the glow at
 * the edge of a window. It tells you that the room changed, and to which one.
 * Light.tsx draws it; moss-light.css has its colors, its sizes and its motion.
 *
 * - Bevel, the first choice: only the edge of the window glows, a sharp line
 *   of color with a soft glow inside it. It is born on the round of the top
 *   left corner and runs along the top and the left edge. One layer.
 * - Lamp: a soft fan of the colors opens in the top left corner and goes
 *   away. Most of it lies under the panels, on the frame of the window; over
 *   the panels it is only a faint wash. Two layers.
 * - Corners: each IDE owns a corner, clockwise in the order of the rail. The
 *   colors of the new room glow along the two edges of its corner, then a
 *   faint glow stays there, still. Two layers.
 *
 * The colors: each room its own four colors (By room), or one named set for
 * all rooms. Each set has a Dark version (bright colors, added as light) and
 * a Pastel version (pale tints that multiply on the paper).
 *
 * The light shows on a change of room to an IDE, and when you choose a light
 * or its colors (so you see the choice). Never at the start of Moss: then
 * Corners shows only its still glow. It takes no pointer, and it lasts
 * 700 ms at most; with "reduce motion" it only fades.
 */
import { IDES, type IdeId, isIde } from './ides.ts';
import type { LightColorsId, LightStyleId, Room } from './moss.ts';

/** The names of the lights, for the palette and the settings. */
export const LIGHT_STYLE_NAMES: Record<LightStyleId, string> = {
  bevel: 'Bevel',
  lamp: 'Lamp',
  corners: 'Corners',
};

/** The names of the color sets: each room its own, or one set for all rooms. */
export const LIGHT_COLOR_NAMES: Record<LightColorsId, string> = {
  room: 'By room',
  pearl: 'Pearl',
  daybreak: 'Daybreak',
  lagoon: 'Lagoon',
  nightfall: 'Nightfall',
  frost: 'Frost',
};

/** A corner of the window: top left, top right, bottom right, bottom left. */
export type Corner = 'tl' | 'tr' | 'br' | 'bl';

/** The corners in the order of the rail: clockwise from the top left. */
const CLOCKWISE: readonly Corner[] = ['tl', 'tr', 'br', 'bl'];

/** The corner of an IDE for the light Corners: Soul top left, Atman top right, Zeal bottom right, Gusto bottom left. */
export function cornerOf(ide: IdeId): Corner {
  const i = Math.max(
    0,
    IDES.findIndex((d) => d.id === ide),
  );
  return CLOCKWISE[i % CLOCKWISE.length] as Corner;
}

/** The corner a light comes from: the top left for Bevel and Lamp, the corner of the room for Corners. */
export function sourceOf(style: LightStyleId, ide: IdeId): Corner {
  return style === 'corners' ? cornerOf(ide) : 'tl';
}

/** The rooms with colors of their own (By room). */
const ROOM_SETS: readonly string[] = ['soul', 'atman', 'zeal', 'gusto'];

/** The color set of the light in an IDE: its own (By room), or the named set for all rooms. */
export function setOf(colors: LightColorsId, ide: IdeId): string {
  if (colors !== 'room') return colors;
  // An IDE with no colors of its own takes Pearl, the calmest set.
  return ROOM_SETS.includes(ide) ? ide : 'pearl';
}

/** True when a change from one room to another lights the new room: it is an IDE. At the start (null), never. */
export function lightsUp(from: Room | null, to: Room): boolean {
  return from !== null && from !== to && isIde(to);
}

/** A layer of a light: the edge of the window (edge), a fan under the panels (back) or over them (air). */
export type LightLayer = 'edge' | 'back' | 'air';

/** What a light does: it comes on (go), it stays still (rest, Corners), or it goes out (out, Corners). */
export type LightState = 'go' | 'rest' | 'out';

/** The layers of a light, the main one first: the light ends with its main layer. */
export function layersOf(style: LightStyleId, state: LightState): readonly LightLayer[] {
  if (style === 'bevel') return ['edge'];
  if (style === 'lamp') return ['back', 'air'];
  // Corners: the fan over the room shows only while the corner comes on.
  return state === 'go' ? ['edge', 'air'] : ['edge'];
}

/** The room in front and the choice of light: what the light depends on. */
export interface LightScene {
  room: Room;
  style: LightStyleId;
  colors: LightColorsId;
}

/** What plays now. */
export interface LightPlay {
  /** The number of the change: a new number starts the light again. */
  n: number;
  /** The scene whose light comes on now, or null. */
  go: LightScene | null;
  /** Corners: the scene whose corner goes out now, or null. */
  out: LightScene | null;
}

/** At the start nothing plays (Corners shows its still glow). */
export const NO_PLAY: LightPlay = { n: 0, go: null, out: null };

/**
 * The light of a change of the scene. A new room lights up when it is an
 * IDE; a new choice of light or colors lights the room in front, so you see
 * it. In Corners the glow that stood still goes out at the same time: the
 * corner you leave, or the glow of the choice before.
 */
export function playOf(play: LightPlay, before: LightScene, now: LightScene): LightPlay {
  const newRoom = before.room !== now.room;
  const newChoice = before.style !== now.style || before.colors !== now.colors;
  if (!newRoom && !newChoice) return play;
  const lit = newRoom ? lightsUp(before.room, now.room) : isIde(now.room);
  const glowed = before.style === 'corners' && isIde(before.room);
  return { n: play.n + 1, go: lit ? now : null, out: glowed ? before : null };
}

/** The light after the motion of change n ended: the light that came on rests or is gone; the corner that went out is gone. */
export function endOf(play: LightPlay, n: number, state: LightState): LightPlay {
  if (play.n !== n) return play;
  if (state === 'go' && play.go) return { ...play, go: null };
  if (state === 'out' && play.out) return { ...play, out: null };
  return play;
}

/** One light in the window. */
export interface LightPart {
  /** The key of the part: the light that comes on keeps its key when it comes to rest. */
  key: string;
  /** The change that made it. */
  n: number;
  style: LightStyleId;
  state: LightState;
  corner: Corner;
  /** The color set: an IDE id (By room) or a named set. */
  set: string;
  layers: readonly LightLayer[];
}

function partOf(n: number, key: string, scene: LightScene, state: LightState): LightPart {
  return {
    key,
    n,
    style: scene.style,
    state,
    corner: sourceOf(scene.style, scene.room),
    set: setOf(scene.colors, scene.room),
    layers: layersOf(scene.style, state),
  };
}

/**
 * The lights that the window shows now: the corner that goes out, then the
 * light of the room in front (coming on, or still in Corners).
 */
export function partsOf(play: LightPlay, now: LightScene): LightPart[] {
  const parts: LightPart[] = [];
  if (play.out) parts.push(partOf(play.n, `out-${play.n}`, play.out, 'out'));
  if (play.go) parts.push(partOf(play.n, `on-${play.n}`, play.go, 'go'));
  else if (now.style === 'corners' && isIde(now.room))
    parts.push(partOf(play.n, `on-${play.n}`, now, 'rest'));
  return parts;
}
