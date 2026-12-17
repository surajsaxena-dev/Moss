/**
 * What extensions draw in an editor: their decorations, and the hints, colors and lenses that they give
 * for a text. Each comes for the text that the extension had; the history of the state moves it to the
 * text of now.
 */
import {
  type EditorState,
  type Extension,
  type Range,
  RangeSet,
  StateEffect,
  StateField,
  type Text,
} from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  GutterMarker,
  gutter,
  hoverTooltip,
  type Tooltip,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from '@codemirror/view';
import { docNode } from '../assist.ts';
import { offsetOf, positionOf } from '../convert.ts';
import { themeDef } from '../themes.ts';
import { changedSince, history } from './history.ts';
import { canOf, hostAsk, hostFlush, isOpenInHost, textAt, useHomes } from './host.ts';
import { type Attached, type Compiled, compile, type DecorKind } from './look.ts';

// ---- What is drawn ---------------------------------------------------------------------------------------------

interface Paint {
  key: string;
  /** Null takes it away. */
  marks: DecorationSet | null;
  gutter?: RangeSet<GutterMarker>;
}

const paint = StateEffect.define<Paint>();

interface Painted {
  marks: ReadonlyMap<string, DecorationSet>;
  gutter: ReadonlyMap<string, RangeSet<GutterMarker>>;
}

const painted = StateField.define<Painted>({
  create: () => ({ marks: new Map(), gutter: new Map() }),
  update(value, tr) {
    const own = tr.effects.filter((e) => e.is(paint));
    if (!tr.docChanged && !own.length) return value;
    const marks = new Map([...value.marks].map(([k, s]) => [k, s.map(tr.changes)]));
    const icons = new Map([...value.gutter].map(([k, s]) => [k, s.map(tr.changes)]));
    for (const { value: p } of own) {
      if (p.marks) marks.set(p.key, p.marks);
      else marks.delete(p.key);
      if (p.gutter?.size) icons.set(p.key, p.gutter);
      else icons.delete(p.key);
    }
    return { marks, gutter: icons };
  },
  provide: (f) => EditorView.decorations.computeN([f], (s) => [...s.field(f).marks.values()]),
});

class After extends WidgetType {
  readonly look: Attached;
  readonly side: 'before' | 'after';
  constructor(look: Attached, side: 'before' | 'after') {
    super();
    this.look = look;
    this.side = side;
  }
  override eq(o: After): boolean {
    return (
      o.side === this.side &&
      o.look.text === this.look.text &&
      o.look.image === this.look.image &&
      o.look.style === this.look.style
    );
  }
  override toDOM(): HTMLElement {
    const el = document.createElement('span');
    el.className = `cm-ext-${this.side}`;
    el.style.cssText = this.look.style;
    if (this.look.image) {
      const img = document.createElement('img');
      img.src = this.look.image;
      img.alt = '';
      el.append(img);
    } else el.textContent = this.look.text;
    return el;
  }
  override ignoreEvent(): boolean {
    return false;
  }
}

class Picture extends GutterMarker {
  readonly src: string;
  constructor(src: string) {
    super();
    this.src = src;
  }
  override eq(o: Picture): boolean {
    return o.src === this.src;
  }
  override toDOM(): Node {
    const img = document.createElement('img');
    img.src = this.src;
    img.alt = '';
    return img;
  }
}

// ---- The decorations of an extension --------------------------------------------------------------------------

export interface DecorItem {
  /** The first line and character, and the last ones. */
  r: [number, number, number, number];
  hover?: string;
  look?: DecorKind;
}

/** The looks of the extensions that run, by "repoId:key". */
const kinds = new Map<string, DecorKind>();
export function keepKind(repoId: string, key: string, kind: DecorKind | null): void {
  if (kind) kinds.set(`${repoId}:${key}`, kind);
  else kinds.delete(`${repoId}:${key}`);
}

/** The effect that takes the drawings of a kind away. */
export const wipe = (key: string): StateEffect<Paint> => paint.of({ key, marks: null });

/** Take everything away: the extensions ended. */
export function wipeAll(state: EditorState): StateEffect<Paint>[] {
  const p = state.field(painted, false);
  return p ? [...p.marks.keys()].map(wipe) : [];
}

/**
 * The effect that draws the places of one kind. `doc` is the text that the places are for. Null: the text
 * is too old, and the extension draws again after the change that came since.
 */
export function drawn(
  state: EditorState,
  o: {
    repoId: string;
    key: string;
    items: readonly DecorItem[];
    doc: Text | null;
    theme: string;
  },
): StateEffect<Paint> | null {
  const since = changedSince(state, o.doc);
  if (!since) return null;
  if (!o.items.length) return wipe(o.key);
  const dark = themeDef(o.theme).dark;
  const kind = kinds.get(`${o.repoId}:${o.key}`);
  const plain = compile(dark, kind);
  const doc = o.doc ?? state.doc;
  const marks: Range<Decoration>[] = [];
  const icons: Range<GutterMarker>[] = [];
  for (const item of o.items) {
    const look = item.look ? compile(dark, kind, item.look) : plain;
    const [l1, c1, l2, c2] = item.r;
    const from = since.mapPos(offsetOf(doc, { line: l1, character: c1 }), 1);
    const to = Math.max(from, since.mapPos(offsetOf(doc, { line: l2, character: c2 }), -1));
    place(state.doc, look, from, to, item.hover, marks);
    if (look.gutter) icons.push(new Picture(look.gutter).range(state.doc.lineAt(from).from));
  }
  return paint.of({
    key: o.key,
    marks: Decoration.set(marks, true),
    gutter: RangeSet.of(icons, true),
  });
}

function place(
  doc: Text,
  look: Compiled,
  from: number,
  to: number,
  hover: string | undefined,
  out: Range<Decoration>[],
): void {
  if (look.wholeLine && look.style) {
    const last = doc.lineAt(to).number;
    for (let n = doc.lineAt(from).number; n <= last; n++)
      out.push(Decoration.line({ attributes: { style: look.style } }).range(doc.line(n).from));
  }
  if (from < to && (hover || (look.style && !look.wholeLine)))
    out.push(
      Decoration.mark({
        ...(look.style && !look.wholeLine ? { attributes: { style: look.style } } : {}),
        ...(look.ink ? { class: 'cm-ext-ink' } : {}),
        hover,
      }).range(from, to),
    );
  if (look.before)
    out.push(
      Decoration.widget({ widget: new After(look.before, 'before'), side: -1, hover }).range(from),
    );
  if (look.after) {
    const at = look.wholeLine ? doc.lineAt(to).to : to;
    out.push(
      Decoration.widget({ widget: new After(look.after, 'after'), side: 1, hover }).range(at),
    );
  }
}

/** The words of a decoration under the pointer. */
const decorHover = hoverTooltip(
  (view, pos): Tooltip | null => {
    const texts = new Set<string>();
    const line = view.state.doc.lineAt(pos);
    for (const set of view.state.field(painted).marks.values())
      set.between(pos, pos, (_from, _to, d) => {
        const h = (d.spec as { hover?: string }).hover;
        // What stands after the line belongs to the end of it.
        if (h && (d.spec.widget === undefined || pos === line.to)) texts.add(h);
      });
    if (!texts.size) return null;
    const text = [...texts].join('\n\n');
    return { pos, above: true, create: () => ({ dom: docNode(text) }) };
  },
  { hoverTime: 350 },
);

// ---- Hints, colors and lenses ------------------------------------------------------------------------------------

class Hint extends WidgetType {
  readonly text: string;
  constructor(text: string) {
    super();
    this.text = text;
  }
  override eq(o: Hint): boolean {
    return o.text === this.text;
  }
  override toDOM(): HTMLElement {
    const el = document.createElement('span');
    el.className = 'cm-ext-hint';
    el.textContent = this.text;
    return el;
  }
}

class Swatch extends WidgetType {
  readonly color: string;
  constructor(color: string) {
    super();
    this.color = color;
  }
  override eq(o: Swatch): boolean {
    return o.color === this.color;
  }
  override toDOM(): HTMLElement {
    const el = document.createElement('span');
    el.className = 'cm-ext-swatch';
    el.style.backgroundColor = this.color;
    return el;
  }
}

interface Lens {
  title: string;
  /** The key of its command, or null for words only. */
  key: string | null;
}

class Lenses extends WidgetType {
  readonly list: readonly Lens[];
  readonly repoId: string;
  readonly indent: number;
  constructor(list: readonly Lens[], repoId: string, indent: number) {
    super();
    this.list = list;
    this.repoId = repoId;
    this.indent = indent;
  }
  override eq(o: Lenses): boolean {
    return o.indent === this.indent && JSON.stringify(o.list) === JSON.stringify(this.list);
  }
  override toDOM(): HTMLElement {
    const el = document.createElement('div');
    el.className = 'cm-ext-lens';
    el.style.paddingLeft = `calc(8px + ${this.indent}ch)`;
    for (const l of this.list) {
      const b = document.createElement(l.key ? 'button' : 'span');
      b.textContent = l.title;
      if (l.key) {
        b.setAttribute('type', 'button');
        b.addEventListener('mousedown', (e) => e.preventDefault());
        b.addEventListener('click', () => {
          void hostAsk(this.repoId, 'moss/accept', { key: l.key }, 900_000).catch(() => {});
        });
      }
      el.append(b);
    }
    return el;
  }
  override get estimatedHeight(): number {
    return 18;
  }
}

interface LspRange {
  start: { line: number; character: number };
  end: { line: number; character: number };
}

type Give = (repoId: string, path: string, view: EditorView) => Promise<Range<Decoration>[] | null>;

const GIVES: ReadonlyArray<[feature: string, key: string, give: Give]> = [
  [
    'InlayHints',
    'hints',
    async (repoId, path, view) => {
      const doc = view.state.doc;
      const r = await hostAsk<
        Array<{
          position: LspRange['start'];
          label: string;
          paddingLeft?: boolean;
          paddingRight?: boolean;
        }>
      >(repoId, 'textDocument/inlayHint', {
        textDocument: { path, external: null },
        range: {
          start: positionOf(doc, view.viewport.from),
          end: positionOf(doc, view.viewport.to),
        },
      });
      return (r ?? []).map((h) =>
        Decoration.widget({
          widget: new Hint(
            `${h.paddingLeft ? ' ' : ''}${h.label.slice(0, 80)}${h.paddingRight ? ' ' : ''}`,
          ),
          side: 1,
        }).range(offsetOf(doc, h.position)),
      );
    },
  ],
  [
    'Color',
    'colors',
    async (repoId, path, view) => {
      const doc = view.state.doc;
      const r = await hostAsk<
        Array<{
          range: LspRange;
          color: { red: number; green: number; blue: number; alpha: number };
        }>
      >(repoId, 'textDocument/documentColor', { textDocument: { path, external: null } });
      const part = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 255);
      return (r ?? []).map(({ range, color: c }) =>
        Decoration.widget({
          widget: new Swatch(`rgba(${part(c.red)}, ${part(c.green)}, ${part(c.blue)}, ${c.alpha})`),
          side: -1,
        }).range(offsetOf(doc, range.start)),
      );
    },
  ],
  [
    'CodeLens',
    'lenses',
    async (repoId, path, view) => {
      const doc = view.state.doc;
      const r = await hostAsk<
        Array<{
          range: LspRange;
          command?: { title: string; command: string; arguments?: string[] };
        }>
      >(repoId, 'textDocument/codeLens', { textDocument: { path, external: null } });
      const lines = new Map<number, Lens[]>();
      for (const l of r ?? []) {
        if (!l.command?.title) continue;
        const n = Math.min(doc.lines, l.range.start.line + 1);
        const key = l.command.command ? (l.command.arguments?.[0] ?? null) : null;
        lines.set(n, [...(lines.get(n) ?? []), { title: l.command.title.slice(0, 120), key }]);
      }
      return [...lines].map(([n, list]) => {
        const line = doc.line(n);
        const indent = line.text.length - line.text.trimStart().length;
        return Decoration.widget({
          widget: new Lenses(list.slice(0, 8), repoId, indent),
          side: -1,
          block: true,
        }).range(line.from);
      });
    },
  ],
];

/** Asks for the hints, the colors and the lenses of a text, a moment after each change of it. */
function gives(repoId: string, path: string): Extension {
  return ViewPlugin.fromClass(
    class {
      timer: number | undefined;
      seq = 0;
      readonly view: EditorView;
      readonly off: () => void;
      constructor(view: EditorView) {
        this.view = view;
        this.off = useHomes.subscribe((s, before) => {
          const [now, was] = [s.homes[repoId]?.can[path], before.homes[repoId]?.can[path]];
          if (now !== was) this.soon(120);
        });
        this.soon(200);
      }
      update(u: ViewUpdate): void {
        if (u.docChanged) this.soon(500);
        else if (u.viewportChanged && canOf(repoId, path)?.InlayHints) this.soon(250);
      }
      soon(ms: number): void {
        window.clearTimeout(this.timer);
        this.timer = window.setTimeout(() => void this.run(), ms);
      }
      async run(): Promise<void> {
        const can = isOpenInHost(repoId, path) ? canOf(repoId, path) : null;
        const have = this.view.state.field(painted, false)?.marks;
        const seq = ++this.seq;
        for (const [feature, key, give] of GIVES) {
          if (!can?.[feature]) {
            if (have?.has(key)) this.view.dispatch({ effects: wipe(key) });
            continue;
          }
          hostFlush(repoId, path);
          const doc = this.view.state.doc;
          const list = await give(repoId, path, this.view).catch(() => null);
          // A newer change asks again.
          if (seq !== this.seq || !list || this.view.state.doc !== doc) return;
          this.view.dispatch({
            effects: paint.of({ key, marks: list.length ? Decoration.set(list, true) : null }),
          });
        }
      }
      destroy(): void {
        this.seq++;
        window.clearTimeout(this.timer);
        this.off();
      }
    },
  );
}

// ---- The editor tells ---------------------------------------------------------------------------------------------

export type How = 'keys' | 'mouse' | 'command';
let moved: (repoId: string, how: How) => void = () => {};
/** Hear when the caret, the selection or the part on the screen of an editor changes. */
export function onMoved(fn: typeof moved): void {
  moved = fn;
}

const styles = EditorView.baseTheme({
  // The color of an extension stands above the colors of the language, as in VS Code.
  '.cm-ext-ink :not([style])': { color: 'inherit !important' },
  '.cm-ext-before img, .cm-ext-after img': { height: '1em', verticalAlign: '-0.12em' },
  '.cm-ext-gutter .cm-gutterElement': { display: 'grid', placeItems: 'center', width: '16px' },
  '.cm-ext-gutter img': { width: '12px', height: '12px' },
  '.cm-ext-hint': {
    padding: '0 3px',
    margin: '0 1px',
    borderRadius: '4px',
    backgroundColor: 'var(--vscode-editorInlayHint-background)',
    color: 'var(--vscode-editorInlayHint-foreground)',
    fontSize: '0.86em',
    whiteSpace: 'pre',
  },
  '.cm-ext-swatch': {
    display: 'inline-block',
    width: '0.78em',
    height: '0.78em',
    marginRight: '0.3em',
    borderRadius: '3px',
    boxShadow: 'inset 0 0 0 1px rgba(128, 128, 128, 0.5)',
    verticalAlign: '-0.06em',
  },
  '.cm-ext-lens': {
    display: 'flex',
    gap: '12px',
    height: '18px',
    alignItems: 'center',
    color: 'var(--vscode-editorCodeLens-foreground)',
    fontFamily: 'system-ui, sans-serif',
    fontSize: '10.5px',
    lineHeight: '18px',
  },
  '.cm-ext-lens > *': {
    border: '0',
    padding: '0',
    background: 'transparent',
    color: 'inherit',
    font: 'inherit',
    whiteSpace: 'nowrap',
  },
  '.cm-ext-lens > button': { cursor: 'pointer' },
  '.cm-ext-lens > button:hover': { color: 'var(--vscode-textLink-foreground)' },
});

/** The part of the extensions in the editor of a file. */
export function hostMarks(tab: { repoId: string; path: string }): Extension[] {
  const { repoId, path } = tab;
  return [
    history,
    painted,
    decorHover,
    gutter({
      class: 'cm-ext-gutter',
      markers: (v) => [...v.state.field(painted).gutter.values()],
    }),
    gives(repoId, path),
    EditorView.updateListener.of((u) => {
      if (!u.selectionSet && !u.viewportChanged && !u.focusChanged && !u.docChanged) return;
      const mouse = u.transactions.some((tr) => tr.isUserEvent('select.pointer'));
      moved(repoId, mouse ? 'mouse' : 'keys');
    }),
    styles,
  ];
}

/** The last text that the extensions had of a file. */
export const lastGiven = (repoId: string, path: string): Text | null => textAt(repoId, path);
