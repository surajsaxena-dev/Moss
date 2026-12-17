/**
 * The motion of Moss (src/ui/fx, board 43): which orb each activity has, the hue of each IDE for the
 * beam, what each effect does with "reduce motion" and "reduce transparency", and a guard that the
 * libraries of libraries.dev keep the strict CSP of Moss (no inline style, no innerHTML).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { stepActivity, turnActivity } from '../src/moss/ai/activity.ts';
import { gitActivity } from '../src/moss/git/model.ts';
import { THREAD_HUES, type ThreadHue } from '../src/moss/themes.ts';
import {
  ACTIVITIES,
  beamCss,
  beamHue,
  beamInk,
  colorsIn,
  fxChoice,
  hueDegrees,
  isDarkColor,
  orbName,
  orbState,
  parseColor,
  surfaceColor,
} from '../src/ui/fx/model.ts';

describe('the orb of each activity', () => {
  it('follows board 43', () => {
    expect(orbState('reading')).toBe('searching');
    expect(orbState('thinking')).toBe('working');
    expect(orbState('writing')).toBe('composing');
    expect(orbState('running')).toBe('solving');
    expect(orbState('proving')).toBe('solving');
    expect(orbState('signin')).toBe('connecting');
    expect(orbState('relay')).toBe('weaving');
    expect(orbState('duet')).toBe('weaving');
    expect(orbState('opening')).toBe('connecting');
  });

  it('has a state and a name for every activity', () => {
    const states = new Set([
      'working',
      'searching',
      'solving',
      'connecting',
      'weaving',
      'composing',
    ]);
    for (const a of ACTIVITIES) {
      expect(states.has(orbState(a))).toBe(true);
      expect(orbName(a).length).toBeGreaterThan(2);
    }
    expect(new Set(ACTIVITIES).size).toBe(9);
  });

  it('follows what the assistant does', () => {
    expect(stepActivity('Read')).toBe('reading');
    expect(stepActivity('Grep')).toBe('reading');
    expect(stepActivity('mcp__moss__suggest_change')).toBe('writing');
    expect(stepActivity('Edit')).toBe('writing');
    expect(stepActivity('Bash')).toBe('running');
    const turn = { state: 'running' as const, text: '', waiting: null, steps: [] };
    expect(turnActivity(turn)).toBe('thinking');
    expect(turnActivity({ ...turn, text: 'Here is' })).toBe('writing');
    expect(turnActivity({ ...turn, steps: [{ tool: 'Grep', state: 'running' }] })).toBe('reading');
    expect(
      turnActivity({
        ...turn,
        text: 'x',
        steps: [
          { tool: 'Read', state: 'done' },
          { tool: 'Bash', state: 'running' },
        ],
      }),
    ).toBe('running');
    // A turn that is done rests; so does one that waits for you.
    expect(turnActivity({ ...turn, state: 'done' as never })).toBeNull();
    expect(turnActivity({ ...turn, waiting: { kind: 'approval' } as never })).toBeNull();
  });

  it('shows git as a remote that is talked to, or a repo that is written', () => {
    expect(gitActivity('Fetching')).toBe('running');
    expect(gitActivity('Pushing')).toBe('running');
    expect(gitActivity('Committing')).toBe('writing');
    expect(gitActivity('Staging')).toBe('writing');
  });
});

describe('the hue of the beam', () => {
  const expected: Record<ThreadHue, [number, number]> = {
    soul: [150, 160],
    atman: [5, 15],
    zeal: [245, 255],
    gusto: [30, 36],
    home: [222, 230],
    pulse: [190, 196],
  };

  it('is the Threadwork hue of each IDE', () => {
    for (const hue of THREAD_HUES) {
      const [lo, hi] = expected[hue];
      expect(beamHue(hue)).toBeGreaterThanOrEqual(lo);
      expect(beamHue(hue)).toBeLessThanOrEqual(hi);
    }
    expect(new Set(THREAD_HUES.map(beamHue)).size).toBe(THREAD_HUES.length);
  });

  it('reads the hue of a color', () => {
    expect(hueDegrees('#ff0000')).toBe(0);
    expect(hueDegrees('#00ff00')).toBe(120);
    expect(hueDegrees('#0000ff')).toBe(240);
    expect(hueDegrees('#808080')).toBe(0);
  });

  it('has an ink for each finish', () => {
    for (const hue of THREAD_HUES) {
      expect(beamInk(hue, true)).toMatch(/^#[0-9a-f]{6}$/i);
      expect(beamInk(hue, false)).toMatch(/^#[0-9a-f]{6}$/i);
      expect(beamInk(hue, true)).not.toBe(beamInk(hue, false));
    }
  });

  it('writes the css that paints the beam in the hue, with or without the glow', () => {
    const lit = beamCss(true, true);
    expect(lit).toContain('var(--fx-hue)');
    expect(lit).toContain('color-mix(in srgb, var(--fx-hue) 40%, #ffffff)');
    expect(lit).toContain('[data-beam="{id}"][data-active]::after');
    expect(lit).toContain('[data-beam="{id}"] [data-beam-bloom]{background:');
    expect(lit).not.toContain('display:none');
    const flat = beamCss(false, false);
    expect(flat).not.toContain('#ffffff');
    expect(flat).toContain('[data-beam="{id}"] [data-beam-bloom]{display:none !important;}');
    // {id} is where the library puts the id of the beam, in the angle that it turns too.
    expect(flat).toContain('var(--beam-angle-{id})');
  });
});

describe('the choice of each effect', () => {
  const ok = { reduceMotion: false, reduceTransparency: false, sheets: true };

  it('moves everything when nothing is asked', () => {
    expect(fxChoice(ok)).toEqual({
      orb: 'live',
      beam: 'live',
      glow: true,
      goo: true,
      metal: 'live',
    });
  });

  it('shows still frames with "reduce motion"', () => {
    const c = fxChoice({ ...ok, reduceMotion: true });
    expect(c.orb).toBe('still');
    expect(c.beam).toBe('still');
    expect(c.goo).toBe(false);
    expect(c.metal).toBe('still');
  });

  it('takes the glow away with "reduce transparency"', () => {
    const c = fxChoice({ ...ok, reduceTransparency: true });
    expect(c.glow).toBe(false);
    // The light and the pill still move: nothing about them is see-through.
    expect(c.beam).toBe('live');
    expect(c.goo).toBe(true);
  });

  it('keeps a plain button and a calm ring where the page has no constructable stylesheets', () => {
    const c = fxChoice({ ...ok, sheets: false });
    expect(c.metal).toBe('plain');
    expect(c.beam).toBe('still');
    expect(c.orb).toBe('live');
  });
});

describe('colors of the page', () => {
  it('reads computed colors', () => {
    expect(parseColor('rgb(10, 20, 30)')).toEqual({ r: 10, g: 20, b: 30, a: 1 });
    expect(parseColor('rgba(10, 20, 30, 0.5)')).toEqual({ r: 10, g: 20, b: 30, a: 0.5 });
    expect(parseColor('rgb(10 20 30 / 25%)')).toEqual({ r: 10, g: 20, b: 30, a: 0.25 });
    expect(parseColor('color(srgb 0.5 0 1 / 0.4)')).toEqual({ r: 127.5, g: 0, b: 255, a: 0.4 });
    expect(parseColor('transparent')).toBeNull();
    expect(parseColor('color-mix(in srgb, red, blue)')).toBeNull();
  });

  it('finds the colors of a gradient, and the surface of a part', () => {
    const grad = 'linear-gradient(color(srgb 0.958196 0.745961 0.508), rgb(242, 176, 102))';
    expect(colorsIn(grad)).toHaveLength(2);
    // A fill of a gradient: light ink would not read on it, so the surface is light.
    const lit = surfaceColor('rgba(0, 0, 0, 0)', grad);
    expect(lit && isDarkColor(lit)).toBe(false);
    expect(surfaceColor('rgba(0, 0, 0, 0)', 'none')).toBeNull();
    expect(surfaceColor('rgb(19, 22, 31)', 'none')).toEqual({ r: 19, g: 22, b: 31, a: 1 });
    // A color that is mostly see-through is no surface.
    expect(surfaceColor('rgba(0, 0, 0, 0.2)', 'none')).toBeNull();
  });

  it('says which surfaces are dark, so the orb takes light ink on them', () => {
    expect(isDarkColor({ r: 19, g: 22, b: 31, a: 1 })).toBe(true);
    expect(isDarkColor({ r: 255, g: 255, b: 255, a: 1 })).toBe(false);
    // The pastel fills of the hues are light in both finishes.
    expect(isDarkColor({ r: 255, g: 226, b: 187, a: 1 })).toBe(false);
    // The deep accent of a Pastel button is dark.
    expect(isDarkColor({ r: 23, g: 138, b: 92, a: 1 })).toBe(true);
  });
});

describe('the libraries keep the CSP of Moss', () => {
  const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

  it('adds no <style> element: border beam and metal fx use constructable stylesheets (patches/)', () => {
    const beam = read('node_modules/border-beam/dist/index.es.js');
    expect(beam).toContain('adoptedStyleSheets');
    expect(beam).not.toMatch(/\("style"/);
    const metal = read('node_modules/metal-fx/dist/index.es.js');
    expect(metal).toContain('adoptedStyleSheets');
    expect(metal).not.toContain('createElement("style")');
    expect(metal).not.toContain('innerHTML');
  });

  it('never uses what the CSP forbids, in any of the four', () => {
    for (const file of [
      'node_modules/thinking-orbs/dist/index.es.js',
      'node_modules/border-beam/dist/index.es.js',
      'node_modules/liquid-gooey/dist/index.js',
      'node_modules/metal-fx/dist/index.es.js',
    ]) {
      const code = read(file);
      expect(code, file).not.toMatch(/\beval\(|new Function\(|new Worker\(|fetch\(|XMLHttpRequest/);
      expect(code, file).not.toMatch(/document\.write|insertAdjacentHTML/);
    }
  });

  it('never hides the button of the metal: it shows before the light of WebGL draws, or if it never does', () => {
    // The library hides its root until the first frame of WebGL; Moss keeps the button on screen.
    const metal = read('node_modules/metal-fx/dist/index.es.js');
    expect(metal).toContain('visibility: nt ? "visible" : "hidden"');
    const css = read('src/styles/moss-fx.css').replace(/\/\*[\s\S]*?\*\//g, '');
    const rule = css.match(/\.fx-metal \.metal-fx-root \{([^}]*)\}/)?.[1] ?? '';
    expect(rule).toContain('visibility: visible !important');
    expect(rule).toContain('opacity: 1 !important');
  });

  it('never gives the orb a gravity: that is the only way it adds a <style>', () => {
    const orb = read('src/ui/fx/Orb.tsx');
    expect(orb).not.toMatch(/gravity/i);
    // And no part of Moss passes the customFilter of the gooey library (it is an innerHTML).
    const slide = read('src/ui/fx/Slide.tsx');
    expect(slide).not.toContain('customFilter');
    expect(slide).not.toMatch(/\bfilter=/);
  });
});
