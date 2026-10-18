/**
 * The place and the size of the window. Moss opens where you left it, when
 * that place is still on a screen. Otherwise it opens in the middle of the
 * main screen, with the size of the window of Moss in Rumi (1280 × 800).
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const DEFAULT_SIZE = Object.freeze({ width: 1280, height: 800 });
export const MIN_SIZE = Object.freeze({ width: 820, height: 540 });

/**
 * @typedef {{ x: number, y: number, width: number, height: number }} Rect
 */

/**
 * True when at least 120 × 80 points of a rect are on one of the screens.
 * @param {Rect} r
 * @param {readonly Rect[]} areas
 */
export function onScreen(r, areas) {
  return areas.some((a) => {
    const w = Math.min(r.x + r.width, a.x + a.width) - Math.max(r.x, a.x);
    const h = Math.min(r.y + r.height, a.y + a.height) - Math.max(r.y, a.y);
    return w >= 120 && h >= 80;
  });
}

/**
 * The rect for the window: the saved one when it is still on a screen, or a
 * rect in the middle of the main screen.
 * @param {unknown} saved
 * @param {readonly Rect[]} areas the work areas of the screens
 * @param {Rect} main the work area of the main screen
 * @returns {Rect & { maximized: boolean }}
 */
export function fitBounds(saved, areas, main) {
  const s = /** @type {Record<string, unknown>} */ (saved ?? {});
  const num = (v) => typeof v === 'number' && Number.isFinite(v);
  if (num(s.x) && num(s.y) && num(s.width) && num(s.height)) {
    const r = {
      x: Math.round(Number(s.x)),
      y: Math.round(Number(s.y)),
      width: Math.max(MIN_SIZE.width, Math.round(Number(s.width))),
      height: Math.max(MIN_SIZE.height, Math.round(Number(s.height))),
    };
    if (onScreen(r, areas)) return { ...r, maximized: s.maximized === true };
  }
  const width = Math.min(DEFAULT_SIZE.width, main.width);
  const height = Math.min(DEFAULT_SIZE.height, main.height);
  return {
    x: Math.round(main.x + (main.width - width) / 2),
    y: Math.round(main.y + (main.height - height) / 2),
    width,
    height,
    maximized: false,
  };
}

/** @param {string} file */
export function loadBounds(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * @param {string} file
 * @param {Rect & { maximized: boolean }} value
 */
export function saveBounds(file, value) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}
