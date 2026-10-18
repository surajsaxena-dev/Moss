/**
 * The light of a change of room (moss/light.ts, Light.tsx, moss-light.css).
 *
 * - Which light: Bevel for a new person, or the choice that stays (Lamp,
 *   Corners). Which colors: each room its own, or one named set.
 * - When it plays: on a change of room to an IDE, and on a new choice of
 *   light or colors; never at the start of Moss, never for Moss Home or the
 *   room of your VS Code. Corners keeps a still glow in the corner of the
 *   room, and its corner goes out when you leave the room.
 * - The corner of each IDE in Corners: clockwise in the order of the rail.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { IDES } from '../src/moss/ides.ts';
import {
  cornerOf,
  endOf,
  LIGHT_COLOR_NAMES,
  LIGHT_STYLE_NAMES,
  type LightScene,
  layersOf,
  lightsUp,
  NO_PLAY,
  partsOf,
  playOf,
  setOf,
  sourceOf,
} from '../src/moss/light.ts';
import {
  LIGHT_COLOR_IDS,
  LIGHT_STYLE_IDS,
  lightColorsOf,
  lightStyleOf,
  setLightColors,
  setLightStyle,
  useMoss,
} from '../src/moss/moss.ts';

const scene = (room: string, style = 'bevel', colors = 'room'): LightScene =>
  ({ room, style, colors }) as LightScene;

describe('the choice of light and colors', () => {
  it('names each light and each color set in plain words', () => {
    expect(LIGHT_STYLE_IDS.map((id) => LIGHT_STYLE_NAMES[id])).toEqual([
      'Bevel',
      'Lamp',
      'Corners',
    ]);
    expect(LIGHT_COLOR_IDS.map((id) => LIGHT_COLOR_NAMES[id])).toEqual([
      'By room',
      'Pearl',
      'Daybreak',
      'Lagoon',
      'Nightfall',
      'Frost',
    ]);
  });

  it('keeps the choices in the store of Moss: Bevel and By room for a new person', () => {
    expect(useMoss.getState().lightStyle).toBeNull();
    expect(useMoss.getState().lightColors).toBeNull();
    expect(lightStyleOf()).toBe('bevel');
    expect(lightColorsOf()).toBe('room');
    setLightStyle('corners');
    setLightColors('lagoon');
    expect(lightStyleOf()).toBe('corners');
    expect(lightColorsOf()).toBe('lagoon');
    // An unknown id changes nothing.
    setLightStyle('sheen');
    setLightColors('neon');
    expect(lightStyleOf()).toBe('corners');
    expect(lightColorsOf()).toBe('lagoon');
    setLightStyle('lamp');
    setLightColors('room');
    expect(lightStyleOf()).toBe('lamp');
    expect(lightColorsOf()).toBe('room');
    setLightStyle('bevel');
    expect(lightStyleOf()).toBe('bevel');
  });

  it('gives each IDE its own colors By room, and one named set to all rooms', () => {
    for (const d of IDES) expect(setOf('room', d.id)).toBe(d.id);
    for (const d of IDES) expect(setOf('nightfall', d.id)).toBe('nightfall');
    // An IDE with no colors of its own takes Pearl.
    expect(setOf('room', 'new-ide')).toBe('pearl');
  });

  it('has the four colors of each set in Dark and in a light finish', () => {
    const css = readFileSync(new URL('../src/styles/moss-light.css', import.meta.url), 'utf8');
    const sets = [...IDES.map((d) => d.id), ...LIGHT_COLOR_IDS.filter((c) => c !== 'room')];
    for (const finish of ['is-dark', 'is-light']) {
      for (const set of sets) {
        const rule = css.match(
          new RegExp(`\\.rumi-moss\\.${finish} \\.moss-light\\.set-${set} \\{([^}]*)\\}`),
        );
        expect(rule, `${finish} ${set}`).not.toBeNull();
        for (const c of [1, 2, 3, 4]) expect(rule?.[1]).toMatch(`--light-c${c}: oklch(`);
      }
    }
  });
});

describe('the corner of the light', () => {
  it('gives each IDE a corner in Corners, clockwise in the order of the rail', () => {
    expect(IDES.map((d) => [d.id, cornerOf(d.id)])).toEqual([
      ['soul', 'tl'],
      ['atman', 'tr'],
      ['zeal', 'br'],
      ['gusto', 'bl'],
    ]);
  });

  it('comes from the top left in Bevel and Lamp, from the corner of the room in Corners', () => {
    for (const d of IDES) {
      expect(sourceOf('bevel', d.id)).toBe('tl');
      expect(sourceOf('lamp', d.id)).toBe('tl');
      expect(sourceOf('corners', d.id)).toBe(cornerOf(d.id));
    }
  });

  it('has one layer for Bevel and two for Lamp and Corners, the main one first', () => {
    expect(layersOf('bevel', 'go')).toEqual(['edge']);
    expect(layersOf('lamp', 'go')).toEqual(['back', 'air']);
    expect(layersOf('corners', 'go')).toEqual(['edge', 'air']);
    // The glow that stays and the corner that goes out are only the edges.
    expect(layersOf('corners', 'rest')).toEqual(['edge']);
    expect(layersOf('corners', 'out')).toEqual(['edge']);
  });
});

describe('when the light plays', () => {
  it('lights up a change of room to an IDE, and only that', () => {
    expect(lightsUp('home', 'soul')).toBe(true);
    expect(lightsUp('soul', 'atman')).toBe(true);
    expect(lightsUp('vscode', 'gusto')).toBe(true);
    // At the start of Moss, the room in front shows with no light.
    expect(lightsUp(null, 'soul')).toBe(false);
    // The same room, Moss Home and the room of your VS Code: no light.
    expect(lightsUp('zeal', 'zeal')).toBe(false);
    expect(lightsUp('soul', 'home')).toBe(false);
    expect(lightsUp('soul', 'vscode')).toBe(false);
  });

  it('shows nothing at the start, and the still glow of the room in Corners', () => {
    expect(partsOf(NO_PLAY, scene('soul', 'bevel'))).toEqual([]);
    expect(partsOf(NO_PLAY, scene('soul', 'lamp'))).toEqual([]);
    const [rest, ...more] = partsOf(NO_PLAY, scene('zeal', 'corners'));
    expect(more).toEqual([]);
    expect(rest).toMatchObject({ state: 'rest', corner: 'br', set: 'zeal', layers: ['edge'] });
    // Moss Home has no corner.
    expect(partsOf(NO_PLAY, scene('home', 'corners'))).toEqual([]);
  });

  it('plays Bevel in the top left corner, in the colors of the new room, then nothing stays', () => {
    const play = playOf(NO_PLAY, scene('soul'), scene('atman'));
    const parts = partsOf(play, scene('atman'));
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({ state: 'go', style: 'bevel', corner: 'tl', set: 'atman' });
    const ended = endOf(play, play.n, 'go');
    expect(partsOf(ended, scene('atman'))).toEqual([]);
  });

  it('plays the named set in every room', () => {
    const now = scene('gusto', 'lamp', 'daybreak');
    const play = playOf(NO_PLAY, scene('zeal', 'lamp', 'daybreak'), now);
    expect(partsOf(play, now)[0]).toMatchObject({ style: 'lamp', set: 'daybreak', corner: 'tl' });
  });

  it('plays nothing on the way to Moss Home or your VS Code', () => {
    const toHome = playOf(NO_PLAY, scene('soul', 'lamp'), scene('home', 'lamp'));
    expect(partsOf(toHome, scene('home', 'lamp'))).toEqual([]);
    const toCode = playOf(NO_PLAY, scene('soul'), scene('vscode'));
    expect(partsOf(toCode, scene('vscode'))).toEqual([]);
  });

  it('in Corners, puts out the corner you leave and lights the corner of the new room, which stays', () => {
    const now = scene('atman', 'corners');
    const play = playOf(NO_PLAY, scene('soul', 'corners'), now);
    const [out, on] = partsOf(play, now);
    expect(out).toMatchObject({ state: 'out', corner: 'tl', set: 'soul', layers: ['edge'] });
    expect(on).toMatchObject({ state: 'go', corner: 'tr', set: 'atman', layers: ['edge', 'air'] });
    // The new corner comes to rest with the same key: the glow stays, with no new motion.
    const rested = endOf(endOf(play, play.n, 'out'), play.n, 'go');
    const parts = partsOf(rested, now);
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({ state: 'rest', corner: 'tr', key: on?.key });
    // On the way to Moss Home, only the corner you leave goes out.
    const home = playOf(rested, now, scene('home', 'corners'));
    expect(partsOf(home, scene('home', 'corners')).map((p) => [p.state, p.corner])).toEqual([
      ['out', 'tr'],
    ]);
  });

  it('plays the light in the room in front when you choose a light or its colors', () => {
    const lamp = playOf(NO_PLAY, scene('soul', 'bevel'), scene('soul', 'lamp'));
    expect(partsOf(lamp, scene('soul', 'lamp'))[0]).toMatchObject({ state: 'go', style: 'lamp' });
    // In Corners the glow of the colors before goes out while the new colors come on.
    const before = scene('gusto', 'corners', 'room');
    const now = scene('gusto', 'corners', 'frost');
    const parts = partsOf(playOf(NO_PLAY, before, now), now);
    expect(parts.map((p) => [p.state, p.corner, p.set])).toEqual([
      ['out', 'bl', 'gusto'],
      ['go', 'bl', 'frost'],
    ]);
    // From Corners to Bevel: the corner goes out, the edge lights up.
    const bevel = playOf(NO_PLAY, scene('zeal', 'corners'), scene('zeal', 'bevel'));
    expect(partsOf(bevel, scene('zeal', 'bevel')).map((p) => [p.state, p.style])).toEqual([
      ['out', 'corners'],
      ['go', 'bevel'],
    ]);
    // Nothing changed: nothing plays.
    expect(playOf(NO_PLAY, scene('soul'), scene('soul'))).toBe(NO_PLAY);
  });

  it('ends only the light of its own change', () => {
    const first = playOf(NO_PLAY, scene('soul'), scene('atman'));
    const second = playOf(first, scene('atman'), scene('zeal'));
    // The end of the first light comes late: the second one plays on.
    expect(endOf(second, first.n, 'go')).toBe(second);
    expect(endOf(second, second.n, 'go').go).toBeNull();
  });
});
