/**
 * The look of a decoration of an extension, as the text of a style.
 *
 * VS Code gives the properties of a decoration as they are to its own style sheet, and many extensions
 * put more than one property into "textDecoration" ("none; position: absolute"). Moss takes the
 * properties that change how text looks, and nothing that reaches out of the line of the text: no
 * address, no fixed place, no other selector.
 */

export interface DecorLook {
  readonly [name: string]: unknown;
}

/** What "moss/decoration" tells: the look, and what is other in a light or a dark theme. */
export interface DecorKind {
  base?: DecorLook;
  light?: DecorLook;
  dark?: DecorLook;
}

export interface Attached {
  text: string;
  /** A picture instead of the text. */
  image: string | null;
  style: string;
}

export interface Compiled {
  /** The style of the text in the range. */
  style: string;
  wholeLine: boolean;
  /** It gives the text its own color. */
  ink: boolean;
  before: Attached | null;
  after: Attached | null;
  /** A picture in the gutter. */
  gutter: string | null;
}

const PROPS = new Set(
  (
    'background background-color border border-bottom border-bottom-color border-bottom-style border-bottom-width border-color border-left border-left-color border-radius border-right ' +
    'border-right-color border-spacing border-style border-top border-top-color border-width box-shadow box-sizing color cursor display filter float font-family font-size font-style font-weight height left ' +
    'letter-spacing line-height margin margin-bottom margin-left margin-right margin-top max-height max-width min-height min-width opacity outline outline-color outline-offset outline-style outline-width ' +
    'overflow padding padding-bottom padding-left padding-right padding-top pointer-events position right text-align text-decoration text-decoration-color text-decoration-line text-decoration-style ' +
    'text-decoration-thickness text-overflow text-shadow text-transform text-underline-offset top bottom transform user-select vertical-align visibility white-space width word-spacing z-index'
  ).split(' '),
);

const SKIP = new Set([
  'contentText',
  'contentIconPath',
  'gutterIconPath',
  'gutterIconSize',
  'isWholeLine',
  'rangeBehavior',
  'overviewRulerColor',
  'overviewRulerLane',
  'before',
  'after',
]);

const kebab = (name: string) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/** One declaration, or nothing when it could reach out of its place. */
function declared(prop: string, value: string): string {
  const p = prop.trim().toLowerCase();
  const v = value.trim().replace(/\s*!important$/i, '');
  if (!PROPS.has(p) || !v || v.length > 300) return '';
  if (/[{}\\<>@]|\/\*|url\s*\(|image\s*\(|image-set\s*\(|expression\s*\(/i.test(v)) return '';
  if (p === 'position' && !/^(static|relative|absolute)$/i.test(v)) return '';
  if (p === 'z-index') return `z-index:${Math.max(-1, Math.min(9, Number.parseInt(v, 10) || 0))};`;
  return `${p}:${v};`;
}

/** The style of a look. A value can hold more declarations after a ";". */
export function styleOf(look: DecorLook | undefined): string {
  let out = '';
  for (const [name, raw] of Object.entries(look ?? {})) {
    if (SKIP.has(name) || (typeof raw !== 'string' && typeof raw !== 'number')) continue;
    const [first = '', ...more] = String(raw).split(';');
    out += declared(kebab(name), first);
    for (const m of more) {
      const at = m.indexOf(':');
      if (at > 0) out += declared(m.slice(0, at), m.slice(at + 1));
    }
  }
  return out;
}

/** A picture that Enigma made of a file of the extension: never an address. */
function pictureOf(v: unknown): string | null {
  const data = (v as { data?: unknown } | null)?.data;
  return typeof data === 'string' && /^data:image\//.test(data) ? data : null;
}

function attached(look: unknown): Attached | null {
  if (!look || typeof look !== 'object') return null;
  const l = look as DecorLook;
  const text = typeof l.contentText === 'string' ? l.contentText : '';
  const image = pictureOf(l.contentIconPath);
  if (!text && !image && !styleOf(l)) return null;
  return { text: text.slice(0, 2000), image, style: styleOf(l) };
}

/** The kind in this theme, with what one place adds to it. */
export function compile(dark: boolean, ...kinds: Array<DecorKind | undefined>): Compiled {
  let all: DecorLook = {};
  let before: DecorLook | undefined;
  let after: DecorLook | undefined;
  for (const k of kinds)
    for (const l of [k?.base, dark ? k?.dark : k?.light]) {
      if (!l) continue;
      all = { ...all, ...l };
      if (l.before) before = { ...before, ...(l.before as DecorLook) };
      if (l.after) after = { ...after, ...(l.after as DecorLook) };
    }
  const wholeLine = all.isWholeLine === true;
  const style = styleOf(all);
  return {
    // A border would make the line higher: an outline stands in the line.
    style: wholeLine
      ? style.replace(
          /(^|;)border(-style|-width|-color)?:/g,
          (_, end: string, part = '') => `${end}outline${part}:`,
        ) + (/(^|;)border(-width)?:/.test(style) ? 'outline-offset:-1px;' : '')
      : style,
    wholeLine,
    ink: /(^|;)color:/.test(style),
    before: attached(before),
    after: attached(after),
    gutter: pictureOf(all.gutterIconPath),
  };
}
