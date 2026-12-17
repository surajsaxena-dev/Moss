/**
 * The color themes of Moss. A theme is data: the colors of the editor
 * (CodeMirror), of the parts of an IDE around it (the chrome), and of its
 * terminals. Each IDE keeps its own choice.
 *
 * Threadwork, the first look, gives each IDE its own hue in two finishes:
 * Dark (ink) and Pastel (paper with a wash of the hue). Soul is mint, Atman
 * peach, Zeal lavender and Gusto apricot; Moss Home is periwinkle. The choice
 * "auto" follows the Rumi desktop: Midnight gives Dark, Pastel gives Pastel.
 *
 * The eight named themes stay as extras for every IDE. They have the names
 * of places where moss grows. All are Rumi's own colors: no palette of
 * another editor.
 *
 * | Theme  | Light or dark | Its idea |
 * |--------|---------------|----------|
 * | Grove  | dark  | A forest floor at dusk: green-black, a fern-green accent |
 * | Glade  | light | A clearing at noon: soft white, a deep green accent |
 * | Cove   | dark  | A sea cave with a teal glow, from the colors of Midnight |
 * | Heath  | light | Heather on a hill: lavender paper, from the colors of Pastel |
 * | Basalt | dark  | Cool volcanic stone: blue-black, a coral accent |
 * | Pumice | light | Pale volcanic stone: warm white, a red-coral accent |
 * | Tarn   | dark  | A still lake in the hills: low glare for long sessions |
 * | Lichen | dark  | Bright lichen on dark rock: strong, clear colors |
 *
 * Each text color has a contrast of 4.5:1 or more on the editor. Line
 * numbers have 3:1 or more; the number of the line with the caret uses the
 * ink of the theme. A test checks it (test/moss-looks.test.ts).
 */
import type { ITheme } from '@xterm/xterm';
import type { EditorPalette } from './theme.ts';

/** The colors of the parts of an IDE around the editor. They become --moss-* properties. */
export interface ChromeColors {
  /** The deepest layer: the frame of the window. */
  bedrock: string;
  /** The editor and the main content. */
  surface: string;
  /** The layers over the surface: panes, sheets, slabs, menus. */
  raised: string;
  raised2: string;
  raised3: string;
  /** Small floating parts (the blur of the glass comes from the CSS). */
  glass: string;
  glassStrong: string;
  /** Hairlines. */
  line: string;
  line2: string;
  /** Text: main, second, third, and the faint ink of line numbers. */
  ink: string;
  ink2: string;
  ink3: string;
  ink4: string;
  /** The accent: the color of the focus, of the caret and of the marks of the theme. */
  accent: string;
  /** The text on the accent. */
  accentInk: string;
  accentSoft: string;
  accentLine: string;
  /** A filled control or a selected row: a deeper accent with white text. */
  accentFill: string;
  accentFillInk: string;
  /** The selection of the editor. */
  sel: string;
  ok: string;
  warn: string;
  err: string;
  info: string;
  /** The color of a changed file. */
  mod: string;
  shadow: string;
  /** Threadwork: a selection or a pick is a pastel fill of the hue with dark ink. */
  hueFill: string;
  hueFillInk: string;
  /** The page behind the window, and the lines of a hatch (stale or skipped). */
  page: string;
  hatch: string;
}

export interface IdeThemeDef {
  id: ThemeId;
  label: string;
  dark: boolean;
  /** One sentence, for the theme list and Moss Home. */
  idea: string;
  editor: EditorPalette;
  chrome: ChromeColors;
  /** The colors of the cells of a script, for the run river and the cell bars. */
  cells: readonly string[];
  terminal: ITheme;
}

/**
 * The hues of Threadwork: one for each IDE, one for Moss Home, and the sky
 * of Pulse (the room of web requests).
 */
export const THREAD_HUES = ['soul', 'atman', 'zeal', 'gusto', 'home', 'pulse'] as const;
export type ThreadHue = (typeof THREAD_HUES)[number];
export type ThreadMode = 'dark' | 'pastel';

/** The Threadwork themes: each hue in Dark and in Pastel. */
export const THREAD_THEME_IDS = [
  'soul-dark',
  'soul-pastel',
  'atman-dark',
  'atman-pastel',
  'zeal-dark',
  'zeal-pastel',
  'gusto-dark',
  'gusto-pastel',
  'home-dark',
  'home-pastel',
  'pulse-dark',
  'pulse-pastel',
] as const;

/** The eight named themes, the extras of every IDE. */
export const NAMED_THEME_IDS = [
  'grove',
  'glade',
  'cove',
  'heath',
  'basalt',
  'pumice',
  'tarn',
  'lichen',
] as const;

export const THEME_IDS = [...THREAD_THEME_IDS, ...NAMED_THEME_IDS] as const;
export type MossThemeId = (typeof THEME_IDS)[number];
/** A theme of Moss, or a color theme of an extension ("ext:publisher.name/path"). */
export type ThemeId = MossThemeId | `ext:${string}`;

/** The theme choice of an IDE: a theme, or "auto" (Dark or Pastel, as the desktop is). */
export type ThemeChoice = ThemeId | 'auto';

/** The old theme ids of Moss (before its own themes) and the theme that takes their place. */
export const OLD_THEMES: Readonly<Record<string, MossThemeId>> = {
  'dark-modern': 'grove',
  'light-modern': 'glade',
  'dark-plus': 'cove',
  'light-plus': 'heath',
  'spyder-dark': 'basalt',
  'spyder-light': 'pumice',
  monokai: 'lichen',
  zenburn: 'tarn',
};

/** The colors that a theme starts from. */
export interface ThemeSpec {
  label: string;
  dark: boolean;
  idea: string;
  /** Threadwork only: the fill and the ink of a pick, the page and the hatch. */
  hueFill?: string;
  hueFillInk?: string;
  accentFillInk?: string;
  page?: string;
  bedrock: string;
  surface: string;
  raised: string;
  raised2: string;
  raised3: string;
  ink: string;
  ink2: string;
  ink3: string;
  ink4: string;
  accent: string;
  accentInk: string;
  accentFill: string;
  sel: string;
  ok: string;
  warn: string;
  err: string;
  info: string;
  mod: string;
  kw: string;
  str: string;
  num: string;
  fn: string;
  type: string;
  prop: string;
  com: string;
  self: string;
  builtin: string;
}

/** The tokens of each hue of Threadwork, in Dark and in Pastel. */
const HUES: Record<
  ThreadHue,
  Record<ThreadMode, { hue: string; fill: string; ink: string; wash: string }> & { name: string }
> = {
  soul: {
    name: 'Soul',
    dark: { hue: '#52D69C', fill: '#C9F2DE', ink: '#0B3624', wash: '#0C1013' },
    pastel: { hue: '#178A5C', fill: '#D7F4E6', ink: '#0C3A27', wash: '#EEF6F2' },
  },
  atman: {
    name: 'Atman',
    dark: { hue: '#FF9579', fill: '#FFD9CD', ink: '#47190D', wash: '#110E10' },
    pastel: { hue: '#C4532F', fill: '#FFE3DA', ink: '#4D1B0E', wash: '#FAF1EE' },
  },
  zeal: {
    name: 'Zeal',
    dark: { hue: '#A897FF', fill: '#DED7FF', ink: '#221A58', wash: '#0E0D16' },
    pastel: { hue: '#6650E2', fill: '#E8E2FF', ink: '#23195F', wash: '#F2EFFC' },
  },
  gusto: {
    name: 'Gusto',
    dark: { hue: '#F2B066', fill: '#FFE2BB', ink: '#432805', wash: '#110F0C' },
    pastel: { hue: '#A3610F', fill: '#FDEAD0', ink: '#462805', wash: '#F9F3EA' },
  },
  home: {
    name: 'Moss',
    dark: { hue: '#9FB4FF', fill: '#DBE3FF', ink: '#18224A', wash: '#0D0F15' },
    pastel: { hue: '#4F63D8', fill: '#E2E7FF', ink: '#18224A', wash: '#F2F1F9' },
  },
  // Pulse: a sky thread, apart from the four IDEs and Home.
  pulse: {
    name: 'Pulse',
    dark: { hue: '#6CC9E6', fill: '#CDEEF8', ink: '#06313E', wash: '#0B0F13' },
    pastel: { hue: '#1A85A8', fill: '#D4F0F8', ink: '#06323F', wash: '#F1F4F9' },
  },
};

/** A Threadwork theme: ink or paper, with the hue of its IDE. */
function threadSpec(hue: ThreadHue, mode: ThreadMode): ThemeSpec {
  const h = HUES[hue][mode];
  const label = mode === 'dark' ? 'Dark' : 'Pastel';
  const idea =
    mode === 'dark'
      ? `Threadwork ink, with the ${hue === 'home' ? 'periwinkle of Moss' : `hue of ${HUES[hue].name}`}.`
      : `Threadwork paper, washed with the ${hue === 'home' ? 'periwinkle of Moss' : `hue of ${HUES[hue].name}`}.`;
  if (mode === 'dark')
    return {
      label,
      dark: true,
      idea,
      hueFill: h.fill,
      hueFillInk: h.ink,
      accentFillInk: h.ink,
      page: '#06070B',
      bedrock: h.wash,
      surface: '#13161F',
      raised: '#181C27',
      raised2: '#1E2230',
      raised3: '#252A39',
      ink: '#ECEEF5',
      ink2: '#A2A7BC',
      ink3: '#8B90A8',
      ink4: '#6A6F88',
      accent: h.hue,
      accentInk: h.ink,
      accentFill: h.fill,
      sel: rgba(h.hue, 0.22),
      ok: '#5FD39B',
      warn: '#F5C56B',
      err: '#FF7B7B',
      info: '#8FCFFF',
      mod: '#F5C56B',
      kw: '#C4B6FF',
      str: '#9FE0BF',
      num: '#FFC39F',
      fn: '#8FCFFF',
      type: '#F3D38A',
      prop: '#B9C1FF',
      com: '#80869F',
      self: '#C4B6FF',
      builtin: '#8FCFFF',
    };
  return {
    label,
    dark: false,
    idea,
    hueFill: h.fill,
    hueFillInk: h.ink,
    accentFillInk: '#FFFFFF',
    page: '#E7E3F0',
    bedrock: h.wash,
    surface: '#FFFFFF',
    raised: '#FBFAFF',
    raised2: '#F4F2F9',
    raised3: '#EBE7F3',
    ink: '#1B1928',
    ink2: '#5D596F',
    ink3: '#625E77',
    ink4: '#8F8AA4',
    accent: h.hue,
    accentInk: '#FFFFFF',
    accentFill: h.hue,
    sel: rgba(h.hue, 0.16),
    ok: '#167A4A',
    warn: '#8A5F00',
    err: '#B83232',
    info: '#2070B6',
    mod: '#8A5F00',
    kw: '#6A4FD8',
    str: '#1A7D51',
    num: '#B44F1C',
    fn: '#2070B6',
    type: '#8A6000',
    prop: '#4F5FC4',
    com: '#736E85',
    self: '#6A4FD8',
    builtin: '#2070B6',
  };
}

const THREAD_SPECS = Object.fromEntries(
  THREAD_HUES.flatMap((hue) =>
    (['dark', 'pastel'] as const).map((mode) => [`${hue}-${mode}`, threadSpec(hue, mode)]),
  ),
) as Record<(typeof THREAD_THEME_IDS)[number], ThemeSpec>;

const SPECS: Record<MossThemeId, ThemeSpec> = {
  ...THREAD_SPECS,
  grove: {
    label: 'Grove',
    dark: true,
    idea: 'A forest floor at dusk: green-black, with a fern-green accent.',
    bedrock: '#0A0D0C',
    surface: '#0F1312',
    raised: '#151A18',
    raised2: '#1B211F',
    raised3: '#222927',
    ink: '#E4EAE6',
    ink2: '#A3AEA8',
    ink3: '#7F8B85',
    ink4: '#66726C',
    accent: '#5EDB9C',
    accentInk: '#04190F',
    accentFill: '#1F7A52',
    sel: 'rgba(94, 219, 156, 0.2)',
    ok: '#5EDB9C',
    warn: '#F2C14E',
    err: '#FF6B81',
    info: '#6CC4F0',
    mod: '#E8B65A',
    kw: '#C4A8FF',
    str: '#EDC98F',
    num: '#FF9E7D',
    fn: '#7FE0B5',
    type: '#74CCF0',
    prop: '#B6CABF',
    com: '#76877E',
    self: '#C4A8FF',
    builtin: '#74CCF0',
  },
  glade: {
    label: 'Glade',
    dark: false,
    idea: 'A clearing at noon: soft white, with a deep green accent.',
    bedrock: '#EEF1ED',
    surface: '#FBFCFA',
    raised: '#FFFFFF',
    raised2: '#F4F6F3',
    raised3: '#E9EDE8',
    ink: '#1B2420',
    ink2: '#4F5C55',
    ink3: '#636F69',
    ink4: '#87918C',
    accent: '#12784B',
    accentInk: '#FFFFFF',
    accentFill: '#12784B',
    sel: 'rgba(23, 138, 87, 0.17)',
    ok: '#178A57',
    warn: '#A86B00',
    err: '#C8334F',
    info: '#1F6FA8',
    mod: '#A86B00',
    kw: '#7442D0',
    str: '#9A5B0B',
    num: '#C2410C',
    fn: '#0D7650',
    type: '#0B6AA0',
    prop: '#3C5A4C',
    com: '#64736B',
    self: '#7442D0',
    builtin: '#0B6AA0',
  },
  cove: {
    label: 'Cove',
    dark: true,
    idea: 'A sea cave with a teal glow. Its colors come from Midnight.',
    bedrock: '#07080E',
    surface: '#0B0C14',
    raised: '#12131D',
    raised2: '#181A26',
    raised3: '#1F2130',
    ink: '#ECEAF6',
    ink2: '#A7A3B8',
    ink3: '#88849D',
    ink4: '#67637B',
    accent: '#3FE0C5',
    accentInk: '#03201B',
    accentFill: '#127A69',
    sel: 'rgba(155, 123, 255, 0.24)',
    ok: '#2EE6A8',
    warn: '#FFC845',
    err: '#FB5C8C',
    info: '#38BDF8',
    mod: '#FFC845',
    kw: '#A68BFF',
    str: '#FFD27A',
    num: '#FF7FA6',
    fn: '#3FE0C5',
    type: '#5CC8FA',
    prop: '#C9C4E0',
    com: '#827E9A',
    self: '#A68BFF',
    builtin: '#5CC8FA',
  },
  heath: {
    label: 'Heath',
    dark: false,
    idea: 'Heather on a hill: lavender paper. Its colors come from Pastel.',
    bedrock: '#F3EBF2',
    surface: '#FDF9FC',
    raised: '#FFFFFF',
    raised2: '#F8F1F7',
    raised3: '#EFE5EE',
    ink: '#231D2E',
    ink2: '#57506A',
    ink3: '#6A6380',
    ink4: '#958CA5',
    accent: '#7C4FD6',
    accentInk: '#FFFFFF',
    accentFill: '#6B40C4',
    sel: 'rgba(201, 58, 108, 0.15)',
    ok: '#1E8A69',
    warn: '#9A6B00',
    err: '#C93A6C',
    info: '#2A78C4',
    mod: '#9A6B00',
    kw: '#B0367A',
    str: '#2C7A5D',
    num: '#B4531F',
    fn: '#5A46D0',
    type: '#1F6FA8',
    prop: '#5B4A72',
    com: '#736A86',
    self: '#B0367A',
    builtin: '#1F6FA8',
  },
  basalt: {
    label: 'Basalt',
    dark: true,
    idea: 'Cool volcanic stone: blue-black, with a coral accent.',
    bedrock: '#0A0C10',
    surface: '#101319',
    raised: '#161A21',
    raised2: '#1C2129',
    raised3: '#232933',
    ink: '#E6E9EF',
    ink2: '#A2A9B6',
    ink3: '#808797',
    ink4: '#646B79',
    accent: '#FF8A70',
    accentInk: '#2B0C05',
    accentFill: '#B54632',
    sel: 'rgba(142, 201, 255, 0.22)',
    ok: '#7FE2B0',
    warn: '#FFC778',
    err: '#FF6B81',
    info: '#8EC9FF',
    mod: '#FFC778',
    kw: '#FF9DB8',
    str: '#9FE5C8',
    num: '#FFC778',
    fn: '#8EC9FF',
    type: '#CBB5FF',
    prop: '#C9D2E0',
    com: '#7D8599',
    self: '#FF9DB8',
    builtin: '#7FE2DF',
  },
  pumice: {
    label: 'Pumice',
    dark: false,
    idea: 'Pale volcanic stone: warm white, with a red-coral accent.',
    bedrock: '#EFEEEA',
    surface: '#FCFBF8',
    raised: '#FFFFFF',
    raised2: '#F5F4F0',
    raised3: '#EBE9E3',
    ink: '#22201C',
    ink2: '#57534B',
    ink3: '#6C675D',
    ink4: '#958F84',
    accent: '#BD442B',
    accentInk: '#FFFFFF',
    accentFill: '#B13F28',
    sel: 'rgba(47, 99, 184, 0.15)',
    ok: '#2E7D5B',
    warn: '#9A6100',
    err: '#C23452',
    info: '#2F63B8',
    mod: '#9A6100',
    kw: '#B03A62',
    str: '#2E7D5B',
    num: '#A85B00',
    fn: '#2F63B8',
    type: '#7046C2',
    prop: '#4D4A44',
    com: '#736E66',
    self: '#B03A62',
    builtin: '#0E7C86',
  },
  tarn: {
    label: 'Tarn',
    dark: true,
    idea: 'A still lake in the hills. Low glare for long sessions.',
    bedrock: '#151B1E',
    surface: '#1B2326',
    raised: '#212A2E',
    raised2: '#273136',
    raised3: '#2E393E',
    ink: '#D3DCDA',
    ink2: '#9AA7A4',
    ink3: '#82918D',
    ink4: '#6B7976',
    accent: '#82C9B7',
    accentInk: '#0E2420',
    accentFill: '#3A7366',
    sel: 'rgba(156, 198, 230, 0.18)',
    ok: '#A9CFA4',
    warn: '#E3C79B',
    err: '#E8958F',
    info: '#9CC6E6',
    mod: '#E3C79B',
    kw: '#C4B5E8',
    str: '#A9CFA4',
    num: '#E7A98C',
    fn: '#9CC6E6',
    type: '#E3C79B',
    prop: '#BFCAC7',
    com: '#84948F',
    self: '#C4B5E8',
    builtin: '#8FD0C9',
  },
  lichen: {
    label: 'Lichen',
    dark: true,
    idea: 'Bright lichen on dark rock. Strong, clear colors.',
    bedrock: '#0E0D09',
    surface: '#14130E',
    raised: '#1B1A14',
    raised2: '#22211A',
    raised3: '#2A2920',
    ink: '#F1EFE4',
    ink2: '#B0AD9C',
    ink3: '#8C8976',
    ink4: '#6E6B57',
    accent: '#D4EE5E',
    accentInk: '#1B2104',
    accentFill: '#5F7313',
    sel: 'rgba(242, 179, 61, 0.22)',
    ok: '#B8E86A',
    warn: '#F2B33D',
    err: '#FF6F91',
    info: '#6FE3C4',
    mod: '#F2B33D',
    kw: '#F2B33D',
    str: '#D4EE5E',
    num: '#FF7A9C',
    fn: '#6FE3C4',
    type: '#B79CFF',
    prop: '#D9D6C6',
    com: '#8E8B77',
    self: '#F2B33D',
    builtin: '#6FE3C4',
  },
};

/** A hex color with an alpha, as rgba(). */
export function rgba(hex: string, alpha: number): string {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

function chromeOf(s: ThemeSpec): ChromeColors {
  const d = s.dark;
  return {
    bedrock: s.bedrock,
    surface: s.surface,
    raised: s.raised,
    raised2: s.raised2,
    raised3: s.raised3,
    glass: rgba(s.raised, d ? 0.72 : 0.74),
    glassStrong: rgba(s.raised2, 0.94),
    line: d ? 'rgba(255, 255, 255, 0.07)' : rgba(s.ink, 0.08),
    line2: d ? 'rgba(255, 255, 255, 0.12)' : rgba(s.ink, 0.14),
    ink: s.ink,
    ink2: s.ink2,
    ink3: s.ink3,
    ink4: s.ink4,
    accent: s.accent,
    accentInk: s.accentInk,
    accentSoft: rgba(s.accent, d ? 0.15 : 0.12),
    accentLine: rgba(s.accent, d ? 0.5 : 0.45),
    accentFill: s.accentFill,
    accentFillInk: s.accentFillInk ?? '#FFFFFF',
    sel: s.sel,
    ok: s.ok,
    warn: s.warn,
    err: s.err,
    info: s.info,
    mod: s.mod,
    shadow: d
      ? '0 18px 40px -12px rgba(0, 0, 0, 0.62), 0 2px 8px rgba(0, 0, 0, 0.3)'
      : `0 18px 40px -14px ${rgba(s.ink, 0.24)}, 0 2px 8px ${rgba(s.ink, 0.08)}`,
    hueFill: s.hueFill ?? s.accentFill,
    hueFillInk: s.hueFillInk ?? '#FFFFFF',
    page: s.page ?? s.bedrock,
    hatch: d ? 'rgba(255, 255, 255, 0.05)' : rgba(s.ink, 0.06),
  };
}

function editorOf(s: ThemeSpec): EditorPalette {
  const d = s.dark;
  return {
    bg: s.surface,
    gutter: s.surface,
    gutterInk: s.ink4,
    ink: s.ink,
    inkDim: s.ink3,
    line: d ? 'rgba(255, 255, 255, 0.032)' : rgba(s.ink, 0.035),
    selection: s.sel,
    cursor: s.accent,
    border: d ? 'rgba(255, 255, 255, 0.12)' : rgba(s.ink, 0.14),
    tooltip: s.raised2,
    panel: s.raised,
    field: s.surface,
    button: s.raised3,
    match: rgba(s.warn, d ? 0.26 : 0.22),
    matchOn: rgba(s.warn, d ? 0.5 : 0.4),
    selectionMatch: rgba(s.info, d ? 0.16 : 0.14),
    bracket: rgba(s.ok, d ? 0.22 : 0.18),
    cellMark: s.accent,
    shadow: d ? '0 18px 40px -12px rgba(0, 0, 0, 0.62)' : `0 18px 40px -14px ${rgba(s.ink, 0.24)}`,
    error: s.err,
    warn: s.warn,
    info: s.info,
    syntax: {
      keyword: s.kw,
      control: s.kw,
      string: s.str,
      regexp: s.str,
      number: s.num,
      literal: s.num,
      fn: s.fn,
      definition: s.fn,
      definitionBold: false,
      type: s.type,
      variable: s.ink,
      builtin: s.builtin,
      self: s.self,
      property: s.prop,
      comment: s.com,
      commentItalic: true,
      meta: s.num,
      tag: s.kw,
      attribute: s.prop,
      heading: s.accent,
      link: s.info,
      inserted: s.ok,
      deleted: s.err,
    },
  };
}

/** The ANSI colors of a terminal: the colors of the theme, with the surface behind them. */
function terminalOf(s: ThemeSpec): ITheme {
  const d = s.dark;
  return {
    background: s.surface,
    foreground: s.ink,
    cursor: s.accent,
    cursorAccent: s.surface,
    selectionBackground: s.sel,
    black: d ? s.raised3 : s.ink,
    red: s.err,
    green: s.ok,
    yellow: s.warn,
    blue: s.info,
    magenta: s.kw,
    cyan: s.fn,
    white: d ? s.ink2 : s.ink3,
    brightBlack: s.ink3,
    brightRed: s.err,
    brightGreen: s.ok,
    brightYellow: s.warn,
    brightBlue: s.type,
    brightMagenta: s.kw,
    brightCyan: s.fn,
    brightWhite: d ? s.ink : s.ink2,
    scrollbarSliderBackground: d ? 'rgba(255, 255, 255, 0.18)' : rgba(s.ink, 0.18),
    scrollbarSliderHoverBackground: d ? 'rgba(255, 255, 255, 0.3)' : rgba(s.ink, 0.3),
    scrollbarSliderActiveBackground: d ? 'rgba(255, 255, 255, 0.4)' : rgba(s.ink, 0.4),
  };
}

/** A whole theme from its colors. */
export function buildTheme(id: ThemeId, s: ThemeSpec): IdeThemeDef {
  return {
    id,
    label: s.label,
    dark: s.dark,
    idea: s.idea,
    editor: editorOf(s),
    chrome: chromeOf(s),
    cells: [s.info, s.accent, s.type, s.str, s.num, s.kw],
    terminal: terminalOf(s),
  };
}

/** All themes of Moss, by id. */
export const IDE_THEMES = Object.fromEntries(
  THEME_IDS.map((id) => [id, buildTheme(id, SPECS[id])]),
) as unknown as Record<MossThemeId, IdeThemeDef>;

/** The color themes of your extensions (extensions/themes.ts sets them). */
let added: ReadonlyMap<string, IdeThemeDef> = new Map();

export function setAddedThemes(themes: readonly IdeThemeDef[]): void {
  added = new Map(themes.map((t) => [t.id, t]));
}

export function isThemeId(id: string): id is ThemeId {
  return (THEME_IDS as readonly string[]).includes(id) || added.has(id);
}

/** The theme of an id; an unknown id gives the Dark of Moss Home. */
export function themeDef(id: string): IdeThemeDef {
  return added.get(id) ?? IDE_THEMES[id as MossThemeId] ?? IDE_THEMES['home-dark'];
}

export const DEFAULT_THEME = IDE_THEMES['home-dark'];

/** The hue of an IDE in Threadwork. An IDE with no hue of its own takes the hue of Moss Home. */
export function hueOf(ide: string): ThreadHue {
  return (THREAD_HUES as readonly string[]).includes(ide) ? (ide as ThreadHue) : 'home';
}

/** The Threadwork theme of an IDE in a finish. */
export function threadTheme(ide: string, mode: ThreadMode): MossThemeId {
  return `${hueOf(ide)}-${mode}` as MossThemeId;
}

/** The themes of the list of an IDE: its Dark and Pastel, the named themes, then those of your extensions. */
export function themesFor(ide: string): ThemeId[] {
  return [
    threadTheme(ide, 'dark'),
    threadTheme(ide, 'pastel'),
    ...NAMED_THEME_IDS,
    ...([...added.keys()] as ThemeId[]),
  ];
}

/** The colors of Moss Home and of the room of your VS Code: the periwinkle of Moss, as the desktop is. */
export function homeChrome(mode: ThreadMode): ChromeColors {
  return IDE_THEMES[threadTheme('home', mode)].chrome;
}

export const HOME_CHROME: ChromeColors = IDE_THEMES['home-dark'].chrome;

/** The CSS custom properties of chrome colors, for the root of Moss (CSSOM, which the CSP allows). */
export function chromeVars(c: ChromeColors): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(c)) {
    out[`--moss-${k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`] = v;
  }
  return out;
}

/** The colors of a terminal in an IDE. */
export function terminalColors(id: string): ITheme {
  return themeDef(id).terminal;
}
