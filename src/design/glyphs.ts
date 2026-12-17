/**
 * The interface icons of Moss (glyphs): one stroke weight, one size (20 x 20),
 * one perspective, round caps and joins. Moss draws them itself. They follow
 * the Apple Human Interface Guidelines for interface icons, but they use no
 * Apple asset. The Glyph component (ui/icons.tsx) draws this data.
 */

/** The glyph set (interface icons) on a 20 x 20 grid. */
export type GlyphName =
  | 'appearance'
  | 'seek'
  | 'zoom-in'
  | 'zoom-out'
  | 'fit'
  | 'look'
  | 'download'
  | 'close'
  | 'minimize'
  | 'map'
  | 'district'
  | 'consent'
  | 'stop'
  | 'send'
  | 'sparkle'
  | 'cube'
  | 'layers'
  | 'sun'
  | 'moon'
  | 'code'
  | 'check'
  | 'refresh'
  | 'island'
  | 'lock'
  | 'unlock'
  | 'power'
  | 'settings'
  | 'logout'
  | 'clock'
  | 'fullscreen'
  | 'fullscreen-exit'
  | 'zoom-window'
  | 'tile-left'
  | 'tile-right'
  | 'tile-fill'
  | 'upload'
  | 'folder'
  | 'chevron-down'
  | 'expand'
  | 'shrink'
  | 'index'
  | 'prism'
  | 'minimap'
  | 'flow'
  | 'tour'
  | 'theater'
  | 'help'
  | 'play'
  | 'pause'
  | 'prev'
  | 'next'
  | 'copy'
  | 'ripple'
  | 'path'
  | 'compare'
  | 'video'
  | 'image'
  | 'plus'
  | 'terminal'
  | 'split'
  | 'branch'
  | 'commit'
  | 'save'
  | 'trash'
  | 'undo'
  | 'stash'
  | 'file'
  | 'edit'
  | 'history'
  | 'format'
  | 'chevron-right'
  | 'database'
  | 'container'
  | 'book'
  | 'chart'
  | 'table'
  | 'sidebar'
  | 'panel'
  | 'command'
  | 'variable'
  | 'files'
  | 'problems'
  | 'outline'
  | 'run-file'
  | 'run-cell'
  | 'run-next'
  | 'run-line'
  | 'kernel'
  | 'pin'
  | 'more'
  | 'orbit'
  | 'stack'
  | 'river'
  | 'chevron-up'
  | 'chevron-left'
  | 'cards'
  | 'list'
  | 'bug'
  | 'gauge'
  | 'flame'
  | 'flask'
  | 'blueprint'
  | 'step-over'
  | 'step-into'
  | 'step-out'
  | 'bulb'
  | 'pulse'
  | 'shield'
  | 'notebook'
  | 'breakpoint'
  | 'switch'
  | 'wrench';

export interface GlyphDef {
  /** Stroked paths. */
  lines: readonly string[];
  /** Filled paths. */
  fills?: readonly string[];
}

export const GLYPH_STROKE = 1.6;

export const GLYPHS_UI: Record<GlyphName, GlyphDef> = {
  seek: { lines: ['M9 4a5 5 0 1 1 0 10a5 5 0 1 1 0-10z', 'M12.6 12.6L16.5 16.5'] },
  'zoom-in': {
    lines: [
      'M9 4a5 5 0 1 1 0 10a5 5 0 1 1 0-10z',
      'M12.6 12.6L16.5 16.5',
      'M9 6.6v4.8',
      'M6.6 9h4.8',
    ],
  },
  'zoom-out': {
    lines: ['M9 4a5 5 0 1 1 0 10a5 5 0 1 1 0-10z', 'M12.6 12.6L16.5 16.5', 'M6.6 9h4.8'],
  },
  fit: {
    lines: [
      'M3.5 7.5V5A1.5 1.5 0 0 1 5 3.5h2.5',
      'M12.5 3.5H15A1.5 1.5 0 0 1 16.5 5v2.5',
      'M16.5 12.5V15a1.5 1.5 0 0 1-1.5 1.5h-2.5',
      'M7.5 16.5H5A1.5 1.5 0 0 1 3.5 15v-2.5',
    ],
  },
  look: {
    lines: ['M10 3.5a6.5 6.5 0 1 1 0 13a6.5 6.5 0 1 1 0-13z'],
    fills: ['M10 3.5a6.5 6.5 0 0 1 0 13z'],
  },
  download: {
    lines: [
      'M10 3.5v8.5',
      'M6.5 8.6L10 12.1l3.5-3.5',
      'M4 13.5V15a1.5 1.5 0 0 0 1.5 1.5h9A1.5 1.5 0 0 0 16 15v-1.5',
    ],
  },
  close: { lines: ['M5.5 5.5l9 9', 'M14.5 5.5l-9 9'] },
  minimize: { lines: ['M5 10h10'] },
  map: {
    lines: ['M3 5.6L7.5 3.6l5 2 4.5-2v10.8l-4.5 2-5-2-4.5 2z', 'M7.5 3.6v10.8', 'M12.5 5.6v10.8'],
  },
  district: {
    lines: [
      'M4.5 3.5h3a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1h-3a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1z',
      'M12.5 3.5h3a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1h-3a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1z',
      'M4.5 11.5h3a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1h-3a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1z',
      'M12.5 11.5h3a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1h-3a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1z',
    ],
  },
  consent: {
    lines: [
      'M10 2.6l6 2.2v4.5c0 3.7-2.6 6.4-6 7.6-3.4-1.2-6-3.9-6-7.6V4.8z',
      'M7.3 9.8l1.9 1.9 3.6-3.7',
    ],
  },
  stop: {
    lines: [],
    fills: [
      'M7.2 5.5h5.6a1.7 1.7 0 0 1 1.7 1.7v5.6a1.7 1.7 0 0 1-1.7 1.7H7.2a1.7 1.7 0 0 1-1.7-1.7V7.2a1.7 1.7 0 0 1 1.7-1.7z',
    ],
  },
  send: { lines: ['M10 16V4.5', 'M5.5 9L10 4.5L14.5 9'] },
  sparkle: { lines: [], fills: ['M10 2.5l1.7 5 5 1.7-5 1.7-1.7 5.1-1.7-5.1-5-1.7 5-1.7z'] },
  cube: {
    lines: ['M10 2.8l6.2 3.6v7.2L10 17.2l-6.2-3.6V6.4z', 'M3.8 6.4L10 10l6.2-3.6', 'M10 10v7.2'],
  },
  layers: { lines: ['M10 3.5l7 3.8-7 3.8-7-3.8z', 'M3 11.2l7 3.8 7-3.8'] },
  sun: {
    lines: [
      'M10 6.6a3.4 3.4 0 1 1 0 6.8a3.4 3.4 0 1 1 0-6.8z',
      'M10 2.2v1.6',
      'M10 16.2v1.6',
      'M2.2 10h1.6',
      'M16.2 10h1.6',
      'M4.5 4.5l1.1 1.1',
      'M14.4 14.4l1.1 1.1',
      'M4.5 15.5l1.1-1.1',
      'M14.4 5.6l1.1-1.1',
    ],
  },
  moon: { lines: ['M15.8 12.4A6.6 6.6 0 0 1 7.6 4.2a6.6 6.6 0 1 0 8.2 8.2z'] },
  /** The theme that matches the Mac: a circle, half dark. */
  appearance: {
    lines: ['M10 3.4a6.6 6.6 0 1 1 0 13.2a6.6 6.6 0 1 1 0-13.2z'],
    fills: ['M10 3.4a6.6 6.6 0 0 1 0 13.2z'],
  },
  code: { lines: ['M7 6l-4 4 4 4', 'M13 6l4 4-4 4'] },
  check: { lines: ['M4.5 10.5l3.5 3.5 7.5-8'] },
  refresh: { lines: ['M16 10a6 6 0 1 1-1.8-4.3', 'M16 3.8v3.4h-3.4'] },
  island: {
    lines: [
      'M3.5 10.5h13c0 3-3.2 5.5-6.5 6.5-3.3-1-6.5-3.5-6.5-6.5z',
      'M10 4a2.5 2.5 0 1 1 0 5a2.5 2.5 0 1 1 0-5z',
    ],
  },
  lock: {
    lines: [
      'M5.8 9h8.4a1.3 1.3 0 0 1 1.3 1.3v5a1.3 1.3 0 0 1-1.3 1.3H5.8a1.3 1.3 0 0 1-1.3-1.3v-5A1.3 1.3 0 0 1 5.8 9z',
      'M7 9V6.8a3 3 0 0 1 6 0V9',
    ],
    fills: ['M10 11.6a1.1 1.1 0 1 1 0 2.2a1.1 1.1 0 1 1 0-2.2z'],
  },
  unlock: {
    lines: [
      'M5.8 9h8.4a1.3 1.3 0 0 1 1.3 1.3v5a1.3 1.3 0 0 1-1.3 1.3H5.8a1.3 1.3 0 0 1-1.3-1.3v-5A1.3 1.3 0 0 1 5.8 9z',
      'M7 9V6.3a3 3 0 0 1 5.9-.8',
    ],
    fills: ['M10 11.6a1.1 1.1 0 1 1 0 2.2a1.1 1.1 0 1 1 0-2.2z'],
  },
  power: { lines: ['M6.3 5.9a6 6 0 1 0 7.4 0', 'M10 3.4v6.2'] },
  // Three sliders.
  settings: {
    lines: ['M3.5 6h13', 'M3.5 10h13', 'M3.5 14h13'],
    fills: [
      'M7.5 4.2a1.8 1.8 0 1 1 0 3.6a1.8 1.8 0 1 1 0-3.6z',
      'M12.5 8.2a1.8 1.8 0 1 1 0 3.6a1.8 1.8 0 1 1 0-3.6z',
      'M9 12.2a1.8 1.8 0 1 1 0 3.6a1.8 1.8 0 1 1 0-3.6z',
    ],
  },
  // An arrow that goes out of a door.
  logout: {
    lines: [
      'M8.5 4H5.6a1.1 1.1 0 0 0-1.1 1.1v9.8A1.1 1.1 0 0 0 5.6 16h2.9',
      'M12.5 6.8 15.7 10l-3.2 3.2',
      'M15.5 10H8.5',
    ],
  },
  clock: { lines: ['M10 3.5a6.5 6.5 0 1 1 0 13a6.5 6.5 0 1 1 0-13z', 'M10 6.5V10l2.6 1.6'] },
  // Two corners that point out: the window fills the screen.
  fullscreen: { lines: [], fills: ['M5.4 5.4h5.4L5.4 10.8z', 'M14.6 14.6H9.2l5.4-5.4z'] },
  // Two corners that point in: the window leaves the full screen.
  'fullscreen-exit': { lines: [], fills: ['M9.4 9.4H4.4l5-5z', 'M10.6 10.6h5l-5 5z'] },
  'zoom-window': { lines: ['M10 5v10', 'M5 10h10'] },
  // A screen with the half or the full area that the window takes.
  'tile-left': {
    lines: ['M3.6 4.6h12.8a1 1 0 0 1 1 1v8.8a1 1 0 0 1-1 1H3.6a1 1 0 0 1-1-1V5.6a1 1 0 0 1 1-1z'],
    fills: ['M4.6 6.6h4.8v6.8H4.6z'],
  },
  'tile-right': {
    lines: ['M3.6 4.6h12.8a1 1 0 0 1 1 1v8.8a1 1 0 0 1-1 1H3.6a1 1 0 0 1-1-1V5.6a1 1 0 0 1 1-1z'],
    fills: ['M10.6 6.6h4.8v6.8h-4.8z'],
  },
  'tile-fill': {
    lines: ['M3.6 4.6h12.8a1 1 0 0 1 1 1v8.8a1 1 0 0 1-1 1H3.6a1 1 0 0 1-1-1V5.6a1 1 0 0 1 1-1z'],
    fills: ['M4.6 6.6h10.8v6.8H4.6z'],
  },
  // An arrow that goes up out of a tray.
  upload: {
    lines: [
      'M10 12.6V3.8',
      'M6.6 7.2 10 3.8l3.4 3.4',
      'M3.8 12.2v2.6a1.2 1.2 0 0 0 1.2 1.2h10a1.2 1.2 0 0 0 1.2-1.2v-2.6',
    ],
  },
  folder: {
    lines: [
      'M2.8 6v8.6a1.2 1.2 0 0 0 1.2 1.2h12a1.2 1.2 0 0 0 1.2-1.2V8a1.2 1.2 0 0 0-1.2-1.2h-5.8L8.4 4.8H4a1.2 1.2 0 0 0-1.2 1.2z',
    ],
  },
  'chevron-down': { lines: ['M6 8.2l4 4 4-4'] },
  // Two arrows that point to the corners: fill the screen.
  expand: { lines: ['M4 8.4V4h4.4', 'M4 4l4.6 4.6', 'M16 11.6V16h-4.4', 'M16 16l-4.6-4.6'] },
  // Two arrows that point to the middle: leave the full screen.
  shrink: {
    lines: ['M8.6 4v4.6H4', 'M8.6 8.6 4 4', 'M11.4 16v-4.6H16', 'M11.4 11.4 16 16'],
  },
  // The viewer tools of the maps.
  index: {
    lines: ['M7.6 5.5h8.9', 'M7.6 10h8.9', 'M7.6 14.5h8.9'],
    fills: [
      'M4 4.5a1 1 0 1 1 0 2a1 1 0 1 1 0-2z',
      'M4 9a1 1 0 1 1 0 2a1 1 0 1 1 0-2z',
      'M4 13.5a1 1 0 1 1 0 2a1 1 0 1 1 0-2z',
    ],
  },
  prism: {
    lines: [
      'M10 3.6l6.4 11.6H3.6z',
      'M1.8 11.6l5.6-1.4',
      'M12.8 9.4l5.4-2',
      'M13.4 11l4.8.4',
      'M12.8 12.6l5 2.4',
    ],
  },
  minimap: {
    lines: [
      'M3.6 5h12.8a1.1 1.1 0 0 1 1.1 1.1v7.8a1.1 1.1 0 0 1-1.1 1.1H3.6a1.1 1.1 0 0 1-1.1-1.1V6.1A1.1 1.1 0 0 1 3.6 5z',
      'M5.6 7.6h4.6v4.8H5.6z',
    ],
  },
  flow: {
    lines: ['M2.8 10h12.4', 'M12.2 6.8l3.4 3.2-3.4 3.2'],
    fills: [
      'M5.2 8.7a1.3 1.3 0 1 1 0 2.6a1.3 1.3 0 1 1 0-2.6z',
      'M8.8 8.7a1.3 1.3 0 1 1 0 2.6a1.3 1.3 0 1 1 0-2.6z',
    ],
  },
  tour: { lines: ['M5.2 17V3.4', 'M5.2 4.2h9.4l-2.2 3.1 2.2 3.1H5.2'] },
  theater: {
    lines: [
      'M3.2 4.2h13.6a1.1 1.1 0 0 1 1.1 1.1v8.2a1.1 1.1 0 0 1-1.1 1.1H3.2a1.1 1.1 0 0 1-1.1-1.1V5.3a1.1 1.1 0 0 1 1.1-1.1z',
      'M7 17.2h6',
    ],
    fills: ['M8.5 6.9l4 2.5-4 2.5z'],
  },
  help: {
    lines: [
      'M10 2.8a7.2 7.2 0 1 1 0 14.4a7.2 7.2 0 1 1 0-14.4z',
      'M7.9 7.8a2.2 2.2 0 1 1 3.1 2c-.7.4-1 .9-1 1.6',
    ],
    fills: ['M10 13.25a0.95 0.95 0 1 1 0 1.9a0.95 0.95 0 1 1 0-1.9z'],
  },
  play: { lines: [], fills: ['M6.8 4.6l8.4 5.4-8.4 5.4z'] },
  pause: { lines: [], fills: ['M5.6 4.6h3v10.8h-3z', 'M11.4 4.6h3v10.8h-3z'] },
  prev: { lines: ['M12.4 4.8L7.2 10l5.2 5.2'] },
  next: { lines: ['M7.6 4.8l5.2 5.2-5.2 5.2'] },
  copy: {
    lines: [
      'M7.4 6.8h8a1.1 1.1 0 0 1 1.1 1.1v8.3a1.1 1.1 0 0 1-1.1 1.1h-8a1.1 1.1 0 0 1-1.1-1.1V7.9a1.1 1.1 0 0 1 1.1-1.1z',
      'M13.4 4.2V3.9a1.1 1.1 0 0 0-1.1-1.1H4.6a1.1 1.1 0 0 0-1.1 1.1v8.2a1.1 1.1 0 0 0 1.1 1.1h.7',
    ],
  },
  ripple: {
    lines: [
      'M10 8.6a1.4 1.4 0 1 1 0 2.8a1.4 1.4 0 1 1 0-2.8z',
      'M6.3 6.3a5.2 5.2 0 0 0 0 7.4',
      'M13.7 6.3a5.2 5.2 0 0 1 0 7.4',
      'M3.7 3.7a8.9 8.9 0 0 0 0 12.6',
      'M16.3 3.7a8.9 8.9 0 0 1 0 12.6',
    ],
  },
  path: {
    lines: ['M5 15.2c0-4.6 10-5.6 10-10.4'],
    fills: [
      'M5 13.4a1.8 1.8 0 1 1 0 3.6a1.8 1.8 0 1 1 0-3.6z',
      'M15 3.0a1.8 1.8 0 1 1 0 3.6a1.8 1.8 0 1 1 0-3.6z',
    ],
  },
  compare: { lines: ['M3.4 4.4h5v11.2h-5z', 'M11.6 4.4h5v11.2h-5z'] },
  video: {
    lines: [
      'M3.1 6h9.4a1.1 1.1 0 0 1 1.1 1.1v5.8a1.1 1.1 0 0 1-1.1 1.1H3.1A1.1 1.1 0 0 1 2 12.9V7.1A1.1 1.1 0 0 1 3.1 6z',
      'M13.6 9l4.4-2.4v6.8L13.6 11',
    ],
  },
  image: {
    lines: [
      'M3.6 4h12.8a1.1 1.1 0 0 1 1.1 1.1v9.8a1.1 1.1 0 0 1-1.1 1.1H3.6a1.1 1.1 0 0 1-1.1-1.1V5.1A1.1 1.1 0 0 1 3.6 4z',
      'M3 13.4l4-4 3.2 3.2 2.3-2.3 4.6 4.4',
    ],
    fills: ['M13.4 6.2a1.2 1.2 0 1 1 0 2.4a1.2 1.2 0 1 1 0-2.4z'],
  },
  plus: { lines: ['M10 4.5v11', 'M4.5 10h11'] },
  terminal: { lines: ['M3.5 4.5h13v11h-13z', 'M6.5 8l2.2 2-2.2 2', 'M10.5 12.5h3'] },
  split: { lines: ['M3.5 4.5h13v11h-13z', 'M10 4.5v11'] },
  branch: {
    lines: ['M6.5 6.5v7', 'M13.5 6.5c0 3.4-7 2.6-7 6'],
    fills: [
      'M6.5 3a1.8 1.8 0 1 1 0 3.6a1.8 1.8 0 1 1 0-3.6z',
      'M6.5 13.4a1.8 1.8 0 1 1 0 3.6a1.8 1.8 0 1 1 0-3.6z',
      'M13.5 3a1.8 1.8 0 1 1 0 3.6a1.8 1.8 0 1 1 0-3.6z',
    ],
  },
  commit: {
    lines: ['M3 10h4.2', 'M12.8 10H17', 'M10 7.2a2.8 2.8 0 1 1 0 5.6a2.8 2.8 0 1 1 0-5.6z'],
  },
  save: { lines: ['M10 3.5v8.5', 'M6.5 8.5L10 12l3.5-3.5', 'M4 13.5v2.5h12v-2.5'] },
  trash: { lines: ['M4.5 6h11', 'M8 6V4.5h4V6', 'M6 6l.8 10h6.4L14 6'] },
  undo: { lines: ['M7.5 6.5l-3 3 3 3', 'M4.5 9.5h7a3.5 3.5 0 0 1 0 7H9'] },
  stash: { lines: ['M3.5 9.5h13v6.5h-13z', 'M10 3.5v6.5', 'M7.5 7.5L10 10l2.5-2.5'] },
  file: { lines: ['M5.5 3.5h6l3 3v10h-9z', 'M11.5 3.5v3h3'] },
  edit: { lines: ['M4.5 15.5l.8-3.3 7.9-7.9 2.5 2.5-7.9 7.9z', 'M11.6 5.9l2.5 2.5'] },
  history: { lines: ['M4 10a6 6 0 1 0 1.8-4.3', 'M4 3.8v3.4h3.4', 'M10 6.8V10l2.2 1.4'] },
  format: { lines: ['M4 5.5h12', 'M4 9h8', 'M4 12.5h12', 'M4 16h8'] },
  'chevron-right': { lines: ['M8.2 6l4 4-4 4'] },
  database: {
    lines: [
      'M4.5 5.2c0-1.2 2.5-2 5.5-2s5.5.8 5.5 2-2.5 2-5.5 2-5.5-.8-5.5-2z',
      'M4.5 5.2v9.6c0 1.2 2.5 2 5.5 2s5.5-.8 5.5-2V5.2',
      'M4.5 10c0 1.2 2.5 2 5.5 2s5.5-.8 5.5-2',
    ],
  },
  container: {
    lines: ['M3.5 6.5h13v9h-13z', 'M3.5 6.5l2-2.5h9l2 2.5', 'M7 9v4', 'M10 9v4', 'M13 9v4'],
  },
  book: {
    lines: [
      'M10 5.4C8.4 4.2 6 3.9 3.8 4.3v10.8c2.2-.4 4.6-.1 6.2 1.1',
      'M10 5.4c1.6-1.2 4-1.5 6.2-1.1v10.8c-2.2-.4-4.6-.1-6.2 1.1z',
    ],
  },
  chart: { lines: ['M3.5 16.5h13', 'M4.5 13.5l3.6-4 3 2.4 4.4-6'] },
  table: { lines: ['M3.5 4.5h13v11h-13z', 'M3.5 8.2h13', 'M3.5 11.9h13', 'M8.2 4.5v11'] },
  sidebar: { lines: ['M3.5 4.5h13v11h-13z', 'M7.8 4.5v11'] },
  panel: { lines: ['M3.5 4.5h13v11h-13z', 'M3.5 11.6h13'] },
  command: {
    lines: [
      'M7.4 7.4V5.6a1.8 1.8 0 1 0-1.8 1.8h1.8z',
      'M12.6 7.4V5.6a1.8 1.8 0 1 1 1.8 1.8h-1.8z',
      'M7.4 12.6v1.8a1.8 1.8 0 1 1-1.8-1.8h1.8z',
      'M12.6 12.6v1.8a1.8 1.8 0 1 0 1.8-1.8h-1.8z',
      'M7.4 7.4h5.2v5.2H7.4z',
    ],
  },
  variable: {
    lines: [
      'M6.2 4.5C4.6 6 4 8 4 10s.6 4 2.2 5.5',
      'M13.8 4.5C15.4 6 16 8 16 10s-.6 4-2.2 5.5',
      'M8 7.6l4 4.8',
      'M12 7.6l-4 4.8',
    ],
  }, // The glyphs of Moss (2026-10-12): views, run keys and the parts of its looks.
  files: { lines: ['M7 3.5h5.2l3.3 3.3v8.7H7z', 'M12.2 3.5v3.3h3.3', 'M4.5 6.5v10h7.5'] },
  problems: {
    lines: ['M10 3.6a6.4 6.4 0 1 1 0 12.8a6.4 6.4 0 1 1 0-12.8z', 'M10 6.7v4'],
    fills: ['M10 12.4a1 1 0 1 1 0 2a1 1 0 1 1 0-2z'],
  },
  outline: {
    lines: [
      'M4 5.5h1.6',
      'M8 5.5h8',
      'M6.4 10h1.6',
      'M10.4 10h5.6',
      'M6.4 14.5h1.6',
      'M10.4 14.5h5.6',
    ],
  },
  'run-file': { lines: ['M6.2 4.2l9 5.8-9 5.8z'] },
  'run-cell': {
    lines: ['M5.2 4.5H3.8v11h1.4', 'M14.8 4.5h1.4v11h-1.4', 'M8.4 7.2l4.2 2.8-4.2 2.8z'],
  },
  'run-next': { lines: ['M4.6 4.6l5.2 3.2-5.2 3.2z', 'M14.6 8.6v7', 'M12.2 13.4l2.4 2.4 2.4-2.4'] },
  'run-line': {
    lines: ['M4.6 4.2l5.2 3.2-5.2 3.2z', 'M4.6 15h10.8', 'M12.6 12.2l2.8 2.8-2.8 2.8'],
  },
  kernel: {
    lines: [
      'M10 7.6a2.4 2.4 0 1 1 0 4.8a2.4 2.4 0 1 1 0-4.8z',
      'M3.4 10c0-1.9 3-3.5 6.6-3.5s6.6 1.6 6.6 3.5-3 3.5-6.6 3.5-6.6-1.6-6.6-3.5z',
    ],
  },
  pin: { lines: ['M7.6 3.8h4.8', 'M8.4 3.8v4.4L6 11h8l-2.4-2.8V3.8', 'M10 11v5.2'] },
  more: {
    lines: [],
    fills: [
      'M5 8.8a1.2 1.2 0 1 1 0 2.4a1.2 1.2 0 1 1 0-2.4z',
      'M10 8.8a1.2 1.2 0 1 1 0 2.4a1.2 1.2 0 1 1 0-2.4z',
      'M15 8.8a1.2 1.2 0 1 1 0 2.4a1.2 1.2 0 1 1 0-2.4z',
    ],
  },
  orbit: {
    lines: ['M10 3.5a6.5 6.5 0 1 1 0 13a6.5 6.5 0 1 1 0-13z'],
    fills: [
      'M10 8.3a1.7 1.7 0 1 1 0 3.4a1.7 1.7 0 1 1 0-3.4z',
      'M15.3 4.9a1.5 1.5 0 1 1 0 3a1.5 1.5 0 1 1 0-3z',
    ],
  },
  stack: { lines: ['M4 8.5l6-3.4 6 3.4-6 3.4z', 'M4 11.6l6 3.4 6-3.4'] },
  river: { lines: ['M3 12c2.4 0 2.4-3 4.7-3s2.3 3 4.6 3 2.3-3 4.7-3'] },
  'chevron-up': { lines: ['M6 12.2l4-4 4 4'] },
  'chevron-left': { lines: ['M11.8 6l-4 4 4 4'] },
  cards: {
    lines: [
      'M3.5 4.5h5.5v5h-5.5z',
      'M11 4.5h5.5v5H11z',
      'M3.5 11.5h5.5v4h-5.5z',
      'M11 11.5h5.5v4H11z',
    ],
  },
  list: {
    lines: ['M7 5.5h9', 'M7 10h9', 'M7 14.5h9'],
    fills: [
      'M4 4.6a.9.9 0 1 1 0 1.8a.9.9 0 1 1 0-1.8z',
      'M4 9.1a.9.9 0 1 1 0 1.8a.9.9 0 1 1 0-1.8z',
      'M4 13.6a.9.9 0 1 1 0 1.8a.9.9 0 1 1 0-1.8z',
    ],
  },
  bug: {
    lines: [
      'M10 6.5c2.2 0 3.6 1.9 3.6 4.6S12.2 15.8 10 15.8 6.4 13.8 6.4 11.1 7.8 6.5 10 6.5z',
      'M10 9.2v6.4',
      'M6.4 10.6H3.8',
      'M16.2 10.6h-2.6',
      'M6.8 13.6l-2.2 1.4',
      'M13.2 13.6l2.2 1.4',
      'M6.9 8.2l-2-1.3',
      'M13.1 8.2l2-1.3',
      'M8.5 6.8l-.9-2.2',
      'M11.5 6.8l.9-2.2',
    ],
  },
  gauge: {
    lines: ['M3.6 13.6a6.6 6.6 0 1 1 12.8 0', 'M10 11.6l3.2-3.4'],
    fills: ['M10 10.3a1.3 1.3 0 1 1 0 2.6a1.3 1.3 0 1 1 0-2.6z'],
  },
  flame: {
    lines: [
      'M10 3.6c.6 2.4 3.8 4 3.8 7.6a3.8 3.8 0 1 1-7.6 0c0-1.6.8-2.8 1.8-3.6.2 1.2.8 1.9 1.6 2.2-.4-2.2.1-4.4.4-6.2z',
    ],
  },
  flask: {
    lines: [
      'M8 3.8h4',
      'M8.6 3.8v4.4l-3.8 6.4a1.2 1.2 0 0 0 1 1.8h8.4a1.2 1.2 0 0 0 1-1.8l-3.8-6.4V3.8',
      'M6.6 12h6.8',
    ],
  },
  blueprint: { lines: ['M4 4.5h12v11H4z', 'M4 8h12', 'M6.5 10.6h4', 'M6.5 13h6'] },
  'step-over': {
    lines: ['M4.4 10.6a5.6 5.6 0 0 1 11 0', 'M15.4 10.6l-2.4-.6', 'M15.4 10.6l.8-2.3'],
    fills: ['M10 13.4a1.5 1.5 0 1 1 0 3a1.5 1.5 0 1 1 0-3z'],
  },
  'step-into': {
    lines: ['M10 3.6v7', 'M7.2 8l2.8 2.8L12.8 8'],
    fills: ['M10 13.6a1.5 1.5 0 1 1 0 3a1.5 1.5 0 1 1 0-3z'],
  },
  'step-out': {
    lines: ['M10 11V3.8', 'M7.2 6.6L10 3.8l2.8 2.8'],
    fills: ['M10 13.6a1.5 1.5 0 1 1 0 3a1.5 1.5 0 1 1 0-3z'],
  },
  bulb: {
    lines: [
      'M7.4 13.4c0-1.6-1.8-2.6-1.8-5a4.4 4.4 0 0 1 8.8 0c0 2.4-1.8 3.4-1.8 5z',
      'M7.8 15.6h4.4',
      'M8.6 17.6h2.8',
    ],
  },
  pulse: { lines: ['M3 10.5h3l1.8-4.2 2.8 8 2-5.2 1 1.4H17'] },
  shield: {
    lines: [
      'M10 3.4l5.6 2v4.4c0 3.4-2.4 5.8-5.6 6.8-3.2-1-5.6-3.4-5.6-6.8V5.4z',
      'M7.6 10l1.7 1.7 3.2-3.4',
    ],
  },
  notebook: {
    lines: [
      'M5.5 3.8h9a1 1 0 0 1 1 1v10.4a1 1 0 0 1-1 1h-9z',
      'M3.8 6.6h3.4',
      'M3.8 10h3.4',
      'M3.8 13.4h3.4',
      'M9.4 7.4h4',
      'M9.4 10h4',
    ],
  },
  breakpoint: { lines: [], fills: ['M10 5.6a4.4 4.4 0 1 1 0 8.8a4.4 4.4 0 1 1 0-8.8z'] },
  switch: {
    lines: [
      'M5.4 4h5.2A1.4 1.4 0 0 1 12 5.4v5.2a1.4 1.4 0 0 1-1.4 1.4H5.4A1.4 1.4 0 0 1 4 10.6V5.4A1.4 1.4 0 0 1 5.4 4z',
      'M14.6 8.4h0a1.4 1.4 0 0 1 1.4 1.4v4.8a1.4 1.4 0 0 1-1.4 1.4H9.8a1.4 1.4 0 0 1-1.4-1.4',
    ],
  },
  wrench: {
    lines: [
      'M12.6 4.2a3.4 3.4 0 0 0-4.2 4.4L4 13a1.4 1.4 0 0 0 2 2l4.4-4.4a3.4 3.4 0 0 0 4.4-4.2l-2 2-1.8-.4-.4-1.8z',
    ],
  },
};

/**
 * The icons of the bottom bar, on a 24 x 24 grid with the stroke of the
 * glyphs. The bar has the same icon for each feature in each IDE. Each one is
 * a list of stroked paths.
 */
export type BarGlyphName =
  | 'files'
  | 'search'
  | 'blueprint'
  | 'orbit'
  | 'run'
  | 'debug'
  | 'tests'
  | 'terminal'
  | 'problems'
  | 'git'
  | 'gauge'
  | 'security'
  | 'pulse'
  | 'cloud'
  | 'languages'
  | 'extensions'
  | 'variables'
  | 'plots'
  | 'cells'
  | 'launch'
  | 'runsettings'
  | 'layouts'
  | 'settings'
  | 'assistant'
  | 'more'
  | 'chevron';

export const BAR_GLYPHS: Record<BarGlyphName, readonly string[]> = {
  files: [
    'M4 5.5A1.5 1.5 0 0 1 5.5 4H10l2 2h6.5A1.5 1.5 0 0 1 20 7.5v11a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5z',
  ],
  search: ['M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13zM15.5 15.5 20 20'],
  blueprint: ['M12 4 3 9l9 5 9-5-9-5zM3 14l9 5 9-5'],
  orbit: ['M12 14a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM5 12a7 3.5 0 1 0 14 0a7 3.5 0 1 0-14 0'],
  run: ['M8 5.5v13l10.5-6.5z'],
  debug: [
    'M9 9a3 3 0 0 1 6 0v1H9zM8 10h8v4a4 4 0 0 1-8 0zM12 14v4M4 13h4M16 13h4M5 8l3 2M19 8l-3 2M5 19l3-2M19 19l-3-2',
  ],
  tests: ['M9 4h6M10 4v6l-5 8.5A1 1 0 0 0 5.9 20h12.2a1 1 0 0 0 .9-1.5L14 10V4M7.5 15h9'],
  terminal: [
    'M4 6.5A1.5 1.5 0 0 1 5.5 5h13A1.5 1.5 0 0 1 20 6.5v11a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5zM8 10l3 2-3 2M13 15h3',
  ],
  problems: ['M12 4 2.8 19.5h18.4zM12 10v4.5M12 17v.01'],
  git: ['M6 4.5v15M18 9a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM18 9c0 5-12 2.5-12 7.5'],
  gauge: ['M4.5 17a8 8 0 1 1 15 0M12 13l3.5-4'],
  security: ['M12 3.5 5 6.5v5c0 4.4 3 7.6 7 9 4-1.4 7-4.6 7-9v-5zM9 12l2 2 4-4'],
  pulse: ['M3 12h4l2.5-6 4 12 2.5-6H21'],
  cloud: ['M7 18.5a4.5 4.5 0 0 1-.5-8.97A6 6 0 0 1 18 9.5a4.5 4.5 0 0 1 .5 9z'],
  languages: ['M4 6h9M8.5 4v2M6 6c0 4 3 7 6 8M11 6c0 3-2.5 7-6.5 9M13 20l3.5-8 3.5 8M14 17.5h5'],
  // A piece, and one more to add.
  extensions: [
    'M5.5 8h7A1.5 1.5 0 0 1 14 9.5v8a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 4 17.5v-8A1.5 1.5 0 0 1 5.5 8zM18 3.5v6M15 6.5h6',
  ],
  // The extras of the IDEs: the values of a kernel, its plots, the cells of a notebook, the
  // launch path of Gusto and its run settings.
  variables: [
    'M8.5 4.5H7A2 2 0 0 0 5 6.5v11a2 2 0 0 0 2 2h1.5M15.5 4.5H17a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-1.5M9.5 9.5l5 5M14.5 9.5l-5 5',
  ],
  plots: ['M4 4.5V20h16M7.5 15.5l3.5-4.5 3 2.5 4.5-6'],
  cells: [
    'M5 4h14a1.5 1.5 0 0 1 1.5 1.5v3A1.5 1.5 0 0 1 19 10H5A1.5 1.5 0 0 1 3.5 8.5v-3A1.5 1.5 0 0 1 5 4zM5 14h14a1.5 1.5 0 0 1 1.5 1.5v3A1.5 1.5 0 0 1 19 20H5a1.5 1.5 0 0 1-1.5-1.5v-3A1.5 1.5 0 0 1 5 14zM12 10v4',
  ],
  launch: [
    'M6 20a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM18 8a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM8 18h5a3.5 3.5 0 0 0 0-7h-2a3.5 3.5 0 0 1 0-7h5',
  ],
  runsettings: ['M6.5 5v9l7-4.5zM4 19h8M16 19h4M14 17v4'],
  layouts: [
    'M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5zM10 4v16M10 13h10',
  ],
  settings: ['M4 7h10M18 7h2M4 17h4M12 17h8M16 5v4M10 15v4'],
  assistant: [
    'M12 3.5l1.8 4.7 4.7 1.8-4.7 1.8-1.8 4.7-1.8-4.7-4.7-1.8 4.7-1.8zM18.5 15.5l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z',
  ],
  more: [
    'M6 12.9a.9.9 0 1 0 0-1.8.9.9 0 0 0 0 1.8zM12 12.9a.9.9 0 1 0 0-1.8.9.9 0 0 0 0 1.8zM18 12.9a.9.9 0 1 0 0-1.8.9.9 0 0 0 0 1.8z',
  ],
  chevron: ['M7 10l5 5 5-5'],
};
