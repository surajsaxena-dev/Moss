/**
 * A color theme of VS Code as a theme of Moss.
 *
 * The colors of the code stay as the theme has them. The parts around the editor take its surfaces
 * and its accent; a text color that does not read on its surface moves to black or to white, because
 * Moss draws text in places where VS Code has none.
 */
import type { ITheme } from '@xterm/xterm';
import { buildTheme, type IdeThemeDef, type ThemeId, type ThemeSpec } from '../themes.ts';
import {
  BLACK,
  contrast,
  hexOf,
  mix,
  parseHex,
  type Rgb,
  readable,
  strength,
  WHITE,
} from './color.ts';

/** What `ext.theme` gives. */
export interface VsCodeTheme {
  label: string;
  dark: boolean;
  colors: Record<string, unknown>;
  tokenColors: unknown[];
}

interface Rule {
  scope: string;
  color: string;
}

/** The rules of a theme, one scope in each. A rule with more than one part ("source.css support") is for a place, not for a kind. */
function rulesOf(tokenColors: readonly unknown[]): Rule[] {
  const out: Rule[] = [];
  for (const r of tokenColors as Array<{ scope?: unknown; settings?: { foreground?: unknown } }>) {
    const color = parseHex(r?.settings?.foreground);
    if (!color) continue;
    const scopes = Array.isArray(r.scope)
      ? r.scope
      : typeof r.scope === 'string'
        ? r.scope.split(',')
        : [];
    for (const s of scopes) {
      const scope = String(s).trim();
      if (scope && !/\s/.test(scope)) out.push({ scope, color: hexOf(color.rgb) });
    }
  }
  return out;
}

/** The color of a kind of token: the longest rule that fits it, and the last one of two equal rules. */
function tokenColor(rules: readonly Rule[], ...kinds: string[]): string | null {
  for (const kind of kinds) {
    let best: Rule | null = null;
    for (const r of rules)
      if (
        (kind === r.scope || kind.startsWith(`${r.scope}.`)) &&
        (!best || r.scope.length >= best.scope.length)
      )
        best = r;
    if (best) return best.color;
  }
  return null;
}

const ANSI = [
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite',
] as const;

export function themeOfVsCode(id: ThemeId, t: VsCodeTheme, from: string): IdeThemeDef {
  const dark = t.dark;
  const get = (...keys: string[]) => {
    for (const k of keys) {
      const c = parseHex(t.colors[k]);
      if (c) return c;
    }
    return null;
  };
  const surface: Rgb = get('editor.background')?.rgb ?? (dark ? [30, 30, 30] : WHITE);
  /** A color of the theme, flat on the surface. */
  const flat = (fallback: Rgb, ...keys: string[]): Rgb => {
    const c = get(...keys);
    return c ? mix(surface, c.rgb, c.alpha) : fallback;
  };
  const text = flat(dark ? [212, 212, 212] : [40, 40, 40], 'editor.foreground', 'foreground');
  const step = (part: number): Rgb => mix(surface, text, part);

  const raised = flat(step(0.03), 'sideBar.background', 'panel.background');
  const raised2 = flat(step(0.06), 'editorWidget.background', 'menu.background');
  const raised3 = flat(step(0.11), 'input.background', 'dropdown.background');
  const bedrock = flat(raised, 'activityBar.background', 'titleBar.activeBackground');
  const grounds = [surface, raised, raised2, bedrock];
  const ink = readable(text, grounds, 7);

  const rules = rulesOf(t.tokenColors);
  const kw =
    tokenColor(rules, 'keyword.control', 'keyword', 'storage.type', 'storage') ?? hexOf(ink);
  const token = (fallback: string, ...kinds: string[]) => tokenColor(rules, ...kinds) ?? fallback;

  // The accent: the first strong color of the theme that shows on its surface.
  const candidates = [
    get('activityBarBadge.background'),
    get('button.background'),
    get('focusBorder'),
    get('textLink.foreground'),
    get('editorCursor.foreground'),
    parseHex(kw),
  ].flatMap((c) => (c && c.alpha > 0.6 ? [c.rgb] : []));
  const accent = readable(
    candidates.find((c) => strength(c) > 0.25 && contrast(c, surface) >= 3) ??
      parseHex(kw)?.rgb ??
      ink,
    grounds,
    3.2,
  );
  const onAccent = contrast(BLACK, accent) >= contrast(WHITE, accent) ? BLACK : WHITE;

  const state = (fallback: Rgb, ...keys: string[]) =>
    hexOf(readable(flat(fallback, ...keys), grounds, 4.5));
  const err = state(
    dark ? [255, 123, 123] : [184, 50, 50],
    'editorError.foreground',
    'errorForeground',
    'terminal.ansiRed',
  );
  const warn = state(
    dark ? [245, 197, 107] : [138, 95, 0],
    'editorWarning.foreground',
    'terminal.ansiYellow',
  );
  const ok = state(
    dark ? [95, 211, 155] : [22, 122, 74],
    'terminal.ansiGreen',
    'gitDecoration.addedResourceForeground',
  );
  const info = state(
    dark ? [143, 207, 255] : [32, 112, 182],
    'editorInfo.foreground',
    'terminal.ansiBlue',
  );
  const chosen = get('editor.selectionBackground');
  const sel = chosen
    ? `rgba(${chosen.rgb.join(', ')}, ${Math.round(chosen.alpha * 100) / 100})`
    : `rgba(${accent.map(Math.round).join(', ')}, 0.22)`;

  // A pick (the row of the file in front, an icon that is on) is calm: the list color of the theme.
  const listPick = flat(mix(raised, accent, 0.3), 'list.activeSelectionBackground');
  const pick = contrast(listPick, raised) >= 1.2 ? listPick : mix(raised, accent, 0.3);

  const spec: ThemeSpec = {
    label: t.label,
    dark,
    idea: `From the extension ${from}.`,
    bedrock: hexOf(bedrock),
    surface: hexOf(surface),
    raised: hexOf(raised),
    raised2: hexOf(raised2),
    raised3: hexOf(raised3),
    ink: hexOf(ink),
    ink2: hexOf(readable(mix(ink, surface, 0.25), grounds, 4.5)),
    ink3: hexOf(readable(mix(ink, surface, 0.4), grounds, 4.5)),
    ink4: hexOf(
      readable(flat(mix(ink, surface, 0.5), 'editorLineNumber.foreground'), [surface], 3),
    ),
    accent: hexOf(accent),
    accentInk: hexOf(onAccent),
    accentFill: hexOf(accent),
    accentFillInk: hexOf(onAccent),
    hueFill: hexOf(pick),
    hueFillInk: hexOf(readable(ink, [pick], 7)),
    sel,
    ok,
    warn,
    err,
    info,
    mod: state(parseHex(warn)?.rgb ?? ink, 'gitDecoration.modifiedResourceForeground'),
    kw,
    str: token(ok, 'string.quoted.double', 'string'),
    num: token(warn, 'constant.numeric', 'constant'),
    fn: token(info, 'entity.name.function', 'support.function'),
    type: token(warn, 'entity.name.type', 'entity.name.class', 'support.type', 'support.class'),
    prop: token(
      hexOf(ink),
      'variable.other.property',
      'support.type.property-name',
      'variable.other',
      'variable',
    ),
    com: token(hexOf(mix(ink, surface, 0.45)), 'comment.line', 'comment'),
    self: token(kw, 'variable.language.this', 'variable.language'),
    builtin: token(info, 'support.function', 'entity.name.function'),
  };
  const def = buildTheme(id, spec);
  const ansi: ITheme = {};
  for (const name of ANSI) {
    const c = get(`terminal.ansi${name[0]?.toUpperCase()}${name.slice(1)}`);
    if (c) ansi[name] = hexOf(mix(surface, c.rgb, c.alpha));
  }
  return { ...def, terminal: { ...def.terminal, ...ansi } };
}
