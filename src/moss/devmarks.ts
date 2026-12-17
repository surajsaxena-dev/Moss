/**
 * The marks of the debugger in the editor (CodeMirror 6, in a shadow root):
 *
 * - A gutter of breakpoints left of the line numbers. A click sets or
 *   removes a breakpoint. Option-click or the context menu opens a small
 *   popover for a condition or a log message (a text with {expressions}).
 *   A plain breakpoint is a dot, a breakpoint with a condition is a dot in
 *   the warn color, a log point is a diamond. A breakpoint that the debugger
 *   did not bind is hollow.
 * - The lines of the breakpoints move with your edits. A short time after
 *   your last edit, the new lines go to the store (moveBreakpoints).
 * - The line of the pause in front gets a calm band and a mark in the
 *   gutter. The values of its frame show after the lines that set them.
 * - The keys of the debugger run before the keys of the editor.
 *
 * The editor reads the debug store with a subscription and gets effects: no
 * React in the editor. The CSS is an editor theme here, because the editor
 * lives in a shadow root. The colors are the --moss-* properties of the IDE:
 * they go into the shadow root by inheritance.
 */
import {
  type ChangeSet,
  type EditorState,
  type Extension,
  Facet,
  Prec,
  type Range,
  type RangeSet,
  RangeSetBuilder,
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
  showTooltip,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from '@codemirror/view';
import { fonts } from '../design/index.ts';
import {
  type BreakpointResult,
  breakpointText,
  type DebugVariable,
  frontRun,
  isProblem,
  moveBreakpoints,
  removeBreakpoint,
  type SourceBreakpoint,
  setBreakpoint,
  toggleBreakpoint,
  useDebug,
  valueKind,
} from './debug.ts';
import { debugKey, keyAction } from './debugkeys.ts';
import { ideDef, isIde } from './ides.ts';
import { hasDebugger } from './launchjson.ts';
import { useMoss } from './moss.ts';
import type { CodeTab } from './store.ts';

// ---------------------------------------------------------------------------
// Pure parts (test/debug.test.ts checks them)

/** A breakpoint in the editor: its line in the store, and its line now (0: its line went away). */
export interface BpEntry {
  store: number;
  line: number;
}

/**
 * The lines of breakpoints after a change of the text.
 *
 * - A breakpoint moves with the text of its line.
 * - A breakpoint whose line goes away (the text and its line break) goes away.
 * - A change of the whole text (a reload from disk) keeps the line numbers.
 */
export function moveLines(
  entries: readonly BpEntry[],
  changes: ChangeSet,
  before: Text,
  after: Text,
): BpEntry[] {
  if (changes.empty) return [...entries];
  let whole = false;
  changes.iterChangedRanges((fromA, toA) => {
    if (fromA === 0 && toA === before.length && before.length > 0) whole = true;
  });
  return entries.map((e) => {
    if (e.line <= 0) return e;
    if (whole || e.line > before.lines)
      return { store: e.store, line: Math.min(e.line, after.lines) };
    const l = before.line(e.line);
    let gone = false;
    changes.iterChangedRanges((fromA, toA) => {
      if (toA > fromA && fromA <= l.from && toA >= l.to && (toA > l.to || fromA < l.from))
        gone = true;
    });
    if (gone) return { store: e.store, line: 0 };
    return { store: e.store, line: after.lineAt(changes.mapPos(l.from, 1)).number };
  });
}

/** The moves of a list of entries: line in the store to the line now (0: remove). */
export function movesOf(entries: readonly BpEntry[]): Map<number, number> {
  const out = new Map<number, number>();
  for (const e of entries) if (e.line !== e.store) out.set(e.store, e.line);
  return out;
}

const SKIP_NAMES = new Set([
  'this',
  'self',
  'arguments',
  'exports',
  'module',
  'require',
  '__dirname',
  '__filename',
]);
const MAX_VALUE = 40;
/** Lines longer than this get no inline values (the patterns of a line stay fast). */
const MAX_LINE = 1000;
const NAME = /^[A-Za-z_$][\w$]*$/;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A line that starts a function: "function f(", "def f(", "func f(", "(a) => {", a method. */
const HEADER =
  /\bfunction\b|\bdef\s+\w+|\bfunc\b|=>\s*\{?\s*$|^\s*(?:(?:public|private|protected|static|final|abstract|synchronized|async|get|set)\s+)*(?!(?:if|for|while|switch|catch|with|return|else|do|try|new)\b)[\w$<>[\],.?]+(?:\s+[\w$]+)?\s*\([^;]*\)\s*(?:throws\s+[\w.,\s]+)?\{\s*$/;

/** The code of a line without a comment at its end (a rough cut: "//" or " #"). */
function codeOf(text: string): string {
  const slash = text.indexOf('//');
  const hash = text.search(/(^|\s)#/);
  let end = text.length;
  if (slash >= 0 && !/:\/\/$/.test(text.slice(0, slash + 2))) end = Math.min(end, slash);
  if (hash >= 0) end = Math.min(end, hash);
  return text.slice(0, end);
}

/** True when a line of code gives a value to a name: "x = …", "x += …", "const x", "for x in". */
export function setsName(text: string, name: string): boolean {
  const n = escapeRe(name);
  const code = codeOf(text);
  return [
    `(?:^|[^\\w$.])${n}\\s*(?:\\*\\*|<<|>>>?|\\?\\?|&&|\\|\\||[-+*/%&|^])?=(?![=>])`,
    `\\b(?:const|let|var)\\s+${n}\\b`,
    `\\b(?:const|let|var)\\s*[{[][^=]*[{[,\\s]${n}\\s*[,}\\]:=]`,
    `(?:^|[^\\w$.])${n}\\s*:=`,
    `\\bfor\\s*\\(?\\s*(?:(?:const|let|var|final)\\s+)?(?:[\\w$<>[\\],.]+\\s+)?${n}\\s*(?:\\bof\\b|\\bin\\b|:(?!:))`,
    `\\bas\\s+${n}\\b`,
  ].some((re) => new RegExp(re).test(code));
}

/** True when a name is a parameter of a function header line. */
export function isParam(text: string, name: string): boolean {
  const n = escapeRe(name);
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open >= 0 && close > open && new RegExp(`\\b${n}\\b`).test(text.slice(open + 1, close)))
    return true;
  return new RegExp(`(?:^|[^\\w$.])${n}\\s*=>`).test(text);
}

const cut = (v: string) => {
  const one = v.replace(/\s+/g, ' ').trim();
  return one.length > MAX_VALUE ? `${one.slice(0, MAX_VALUE - 1)}…` : one;
};

/** The values to show after one line of code. */
export interface InlineSpot {
  line: number;
  items: Array<{ name: string; value: string }>;
}

/**
 * The values of a pause in the code, near the line of the pause. A value
 * shows after the line that last set its name before the pause. A parameter
 * shows after the line of its function. At most `max` values show, cut to
 * 40 characters. The line of the pause has not run yet: it gets no values.
 */
export function inlineSpots(
  lineText: (n: number) => string,
  lineCount: number,
  pauseLine: number,
  values: ReadonlyArray<Pick<DebugVariable, 'name' | 'value' | 'type'>>,
  max = 8,
): InlineSpot[] {
  if (pauseLine < 1 || pauseLine > lineCount) return [];
  const indent = (t: string) => /^\s*/.exec(t)?.[0].length ?? 0;
  const here = indent(lineText(pauseLine));
  let header = 0;
  const floor = Math.max(1, pauseLine - 80);
  for (let n = pauseLine - 1; n >= floor; n--) {
    const t = lineText(n);
    if (!t.trim() || t.length > MAX_LINE) continue;
    if (indent(t) < here && HEADER.test(t)) {
      header = n;
      break;
    }
  }
  const start = header || Math.max(1, pauseLine - 40);
  const left = values.filter(
    (v) =>
      NAME.test(v.name) &&
      !SKIP_NAMES.has(v.name) &&
      !v.name.startsWith('__') &&
      v.value.trim() !== '' &&
      valueKind(v.value, v.type) !== 'function',
  );
  const spots = new Map<number, InlineSpot>();
  let placed = 0;
  for (let n = pauseLine - 1; n >= start && placed < max && left.length > 0; n--) {
    const t = lineText(n);
    // A very long line (minified code) gets no values: the patterns stay fast.
    if (t.length > MAX_LINE) continue;
    for (let i = 0; i < left.length && placed < max; ) {
      const v = left[i] as (typeof left)[number];
      if (setsName(t, v.name) || (n === header && isParam(t, v.name))) {
        const spot = spots.get(n) ?? { line: n, items: [] };
        spot.items.push({ name: v.name, value: cut(v.value) });
        spots.set(n, spot);
        left.splice(i, 1);
        placed++;
      } else i++;
    }
  }
  return [...spots.values()].sort((a, b) => a.line - b.line);
}

// ---------------------------------------------------------------------------
// The state of the editor

/** The file of an editor state: its repo and its repo path. */
const fileFacet = Facet.define<
  { repoId: string; path: string },
  { repoId: string; path: string } | null
>({ combine: (v) => v[0] ?? null });

const NO_BREAKPOINTS: SourceBreakpoint[] = [];

function storeList(repoId: string, path: string, s = useDebug.getState()): SourceBreakpoint[] {
  return s.breakpoints[repoId]?.[path] ?? NO_BREAKPOINTS;
}

/** The breakpoints of a file in the editor, and the list of the store that they came from. */
interface BpState {
  from: SourceBreakpoint[];
  entries: BpEntry[];
}

const resetBp = StateEffect.define<BpState>();

const bpField = StateField.define<BpState>({
  create(state) {
    const f = state.facet(fileFacet);
    const from = f ? storeList(f.repoId, f.path) : NO_BREAKPOINTS;
    return { from, entries: from.map((b) => ({ store: b.line, line: b.line })) };
  },
  update(value, tr) {
    let v = value;
    for (const e of tr.effects) if (e.is(resetBp)) v = e.value;
    if (tr.docChanged)
      v = {
        from: v.from,
        entries: moveLines(v.entries, tr.changes, tr.startState.doc, tr.state.doc),
      };
    return v;
  },
});

/** What the debugger says about a file now. */
interface FileDebug {
  bps: SourceBreakpoint[];
  /** The answers of the debugger, while a run with the debugger is live. */
  verified: BreakpointResult[] | null;
  pause: { line: number; earlier: boolean; error: boolean } | null;
  /** The line of the frame that you chose in the call stack, when it is not the top frame. */
  frameLine: number | null;
  values: DebugVariable[];
}

const NO_INFO: FileDebug = {
  bps: NO_BREAKPOINTS,
  verified: null,
  pause: null,
  frameLine: null,
  values: [],
};

/** The debug state of a file, from the store. */
function fileInfo(
  s: ReturnType<typeof useDebug.getState>,
  repoId: string,
  path: string,
): FileDebug {
  const bps = storeList(repoId, path, s);
  const live = Object.values(s.runs).some(
    (r) =>
      r.repoId === repoId && r.mode === 'debug' && r.state !== 'ended' && r.state !== 'building',
  );
  const verified = live ? (s.verified[repoId]?.[path] ?? null) : null;
  const run = frontRun(repoId, s);
  let pause: FileDebug['pause'] = null;
  let frameLine: number | null = null;
  let values: DebugVariable[] = [];
  if (run) {
    const list = s.pauses[run.id] ?? [];
    const seq = s.shown[run.id] ?? null;
    const last = list.at(-1);
    const isLive = run.state === 'paused' && (seq === null || seq === last?.seq);
    const p = seq !== null ? list.find((x) => x.seq === seq) : isLive ? last : undefined;
    if (p && p.file === path && p.line > 0) {
      pause = { line: p.line, earlier: !isLive, error: isProblem(p) };
      // At the live pause, the values of the whole function; else the values that the record kept.
      const top = s.topValues[run.id];
      values = isLive && top && top.seq === p.seq ? top.values : p.values;
    }
    if (isLive) {
      const stack = s.stack[run.id] ?? [];
      const chosen = stack.find((f) => f.id === s.frame[run.id]);
      if (chosen && chosen !== stack[0] && chosen.file === path && chosen.line > 0)
        frameLine = chosen.line;
    }
  }
  return { bps, verified, pause, frameLine, values };
}

function sameInfo(a: FileDebug, b: FileDebug): boolean {
  return (
    a.bps === b.bps &&
    a.verified === b.verified &&
    a.frameLine === b.frameLine &&
    a.values === b.values &&
    a.pause?.line === b.pause?.line &&
    a.pause?.earlier === b.pause?.earlier &&
    a.pause?.error === b.pause?.error
  );
}

const setInfo = StateEffect.define<FileDebug>();

const infoField = StateField.define<FileDebug>({
  create(state) {
    const f = state.facet(fileFacet);
    return f ? fileInfo(useDebug.getState(), f.repoId, f.path) : NO_INFO;
  },
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setInfo)) return e.value;
    return value;
  },
});

// ---------------------------------------------------------------------------
// The marks

type BpKind = 'plain' | 'cond' | 'log';

class BpMark extends GutterMarker {
  readonly kind: BpKind | null;
  readonly hollow: boolean;
  readonly pause: 'live' | 'earlier' | 'error' | null;
  readonly title: string;
  constructor(
    kind: BpKind | null,
    hollow: boolean,
    pause: 'live' | 'earlier' | 'error' | null,
    title: string,
  ) {
    super();
    this.kind = kind;
    this.hollow = hollow;
    this.pause = pause;
    this.title = title;
  }
  override eq(o: BpMark): boolean {
    return (
      o.kind === this.kind &&
      o.hollow === this.hollow &&
      o.pause === this.pause &&
      o.title === this.title
    );
  }
  override toDOM(): Node {
    const el = document.createElement('span');
    const parts = this.kind
      ? ['cm-debug-bp', `is-${this.kind}`, this.hollow ? 'is-hollow' : '']
      : ['cm-debug-here'];
    if (this.pause) parts.push('is-pause', `is-${this.pause}`);
    el.className = parts.filter(Boolean).join(' ');
    el.title = this.title;
    return el;
  }
}

class InlineValues extends WidgetType {
  readonly items: ReadonlyArray<{ name: string; value: string }>;
  constructor(items: ReadonlyArray<{ name: string; value: string }>) {
    super();
    this.items = items;
  }
  override eq(o: InlineValues): boolean {
    return (
      o.items.length === this.items.length &&
      o.items.every((x, i) => x.name === this.items[i]?.name && x.value === this.items[i]?.value)
    );
  }
  toDOM(): HTMLElement {
    const box = document.createElement('span');
    box.className = 'cm-debug-inline';
    for (const it of this.items) {
      const chip = document.createElement('span');
      chip.className = 'cm-debug-chip';
      const name = document.createElement('b');
      name.textContent = it.name;
      chip.append(name, ` = ${it.value}`);
      box.append(chip);
    }
    return box;
  }
}

const pauseLine = Decoration.line({ class: 'cm-debug-pause-line' });
const earlierLine = Decoration.line({ class: 'cm-debug-pause-line is-earlier' });
const errorLine = Decoration.line({ class: 'cm-debug-pause-line is-error' });
const frameLine = Decoration.line({ class: 'cm-debug-frame-line' });

function kindOf(b: SourceBreakpoint | undefined): BpKind {
  return b?.logMessage ? 'log' : b?.condition ? 'cond' : 'plain';
}

function titleOf(b: SourceBreakpoint | undefined, r: BreakpointResult | undefined): string {
  const what =
    kindOf(b) === 'log'
      ? `A log point: it prints "${b?.logMessage}" and the program continues.`
      : kindOf(b) === 'cond'
        ? `A breakpoint: the program pauses here ${breakpointText(b as SourceBreakpoint)}.`
        : 'A breakpoint: the program pauses here.';
  const bound =
    r && !r.verified
      ? ` The debugger did not bind it${r.message ? `: ${r.message}` : '.'}`
      : r?.at
        ? ` The debugger put it on line ${r.at}.`
        : '';
  return `${what}${bound} Click to remove it. Option-click to change it.`;
}

interface Marks {
  gutter: RangeSet<GutterMarker>;
  deco: DecorationSet;
}

function buildMarks(state: EditorState): Marks {
  const doc = state.doc;
  const bp = state.field(bpField);
  const info = state.field(infoField);
  const byStore = new Map(info.bps.map((b) => [b.line, b]));
  const answers = new Map((info.verified ?? []).map((r) => [r.line, r]));
  const lines = new Map<number, BpMark>();
  const pause = info.pause && info.pause.line <= doc.lines ? info.pause : null;
  const pauseKind = pause ? (pause.error ? 'error' : pause.earlier ? 'earlier' : 'live') : null;
  for (const e of bp.entries) {
    if (e.line < 1 || e.line > doc.lines || lines.has(e.line)) continue;
    const b = byStore.get(e.store);
    const r = answers.get(e.store);
    lines.set(
      e.line,
      new BpMark(
        kindOf(b),
        r ? !r.verified : false,
        e.line === pause?.line ? pauseKind : null,
        titleOf(b, r),
      ),
    );
  }
  if (pause && !lines.has(pause.line))
    lines.set(
      pause.line,
      new BpMark(
        null,
        false,
        pauseKind,
        pause.earlier ? 'The line of an earlier pause.' : 'The program waits here.',
      ),
    );
  const g = new RangeSetBuilder<GutterMarker>();
  for (const n of [...lines.keys()].sort((a, b) => a - b)) {
    const from = doc.line(n).from;
    g.add(from, from, lines.get(n) as BpMark);
  }
  const deco: Range<Decoration>[] = [];
  if (pause)
    deco.push(
      (pause.error ? errorLine : pause.earlier ? earlierLine : pauseLine).range(
        doc.line(pause.line).from,
      ),
    );
  if (info.frameLine && info.frameLine <= doc.lines && info.frameLine !== pause?.line)
    deco.push(frameLine.range(doc.line(info.frameLine).from));
  if (pause && info.values.length) {
    for (const spot of inlineSpots((n) => doc.line(n).text, doc.lines, pause.line, info.values)) {
      const line = doc.line(spot.line);
      deco.push(
        Decoration.widget({ widget: new InlineValues(spot.items), side: 1 }).range(line.to),
      );
    }
  }
  return { gutter: g.finish(), deco: Decoration.set(deco, true) };
}

const marksField = StateField.define<Marks>({
  create: buildMarks,
  update(value, tr) {
    if (
      tr.docChanged ||
      tr.effects.some((e) => e.is(setInfo) || e.is(resetBp)) ||
      // An extension can bring a debugger to an open file: its state of before has no breakpoints.
      tr.startState.field(bpField, false) !== tr.state.field(bpField)
    )
      return buildMarks(tr.state);
    return value;
  },
  provide: (f) => EditorView.decorations.from(f, (m) => m.deco),
});

// ---------------------------------------------------------------------------
// The popover of a breakpoint: always, a condition, or a log message

/** The popover of a line, above or under the line, or no popover. */
interface PopAt {
  line: number;
  above: boolean;
}

const openPop = StateEffect.define<PopAt | null>();

const popField = StateField.define<PopAt | null>({
  create: () => null,
  update(value, tr) {
    let v = value;
    for (const e of tr.effects) if (e.is(openPop)) v = e.value;
    if (v !== null && tr.docChanged) v = null;
    return v;
  },
  provide: (f) =>
    showTooltip.compute([f], (state) => {
      const at = state.field(f);
      if (at === null || at.line > state.doc.lines) return null;
      return {
        pos: state.doc.line(at.line).from,
        above: at.above,
        strictSide: false,
        create: (view) => popover(view, at.line),
      };
    }),
});

function closePop(view: EditorView, focus = true): void {
  if (view.state.field(popField, false) === null) return;
  view.dispatch({ effects: openPop.of(null) });
  if (focus) view.focus();
}

function popover(view: EditorView, line: number) {
  const file = view.state.facet(fileFacet);
  const now = file ? storeList(file.repoId, file.path).find((b) => b.line === line) : undefined;
  let kind: BpKind = kindOf(now);
  const dom = document.createElement('div');
  dom.className = 'cm-debug-pop';
  dom.setAttribute('role', 'dialog');
  dom.setAttribute('aria-label', `The breakpoint on line ${line}`);
  dom.dataset.testid = 'debug-breakpoint-popover';

  const head = document.createElement('p');
  head.className = 'cm-debug-pop-head';
  head.textContent = `Line ${line}`;

  const kinds = document.createElement('div');
  kinds.className = 'cm-debug-pop-kinds';
  kinds.setAttribute('role', 'radiogroup');
  kinds.setAttribute('aria-label', 'What the breakpoint does');

  const input = document.createElement('input');
  input.className = 'cm-debug-pop-input';
  input.type = 'text';
  input.spellcheck = false;
  input.autocomplete = 'off';
  input.dataset.testid = 'debug-breakpoint-text';

  const hint = document.createElement('p');
  hint.className = 'cm-debug-pop-hint';

  const choices: Array<[BpKind, string]> = [
    ['plain', 'Always'],
    ['cond', 'If'],
    ['log', 'Log'],
  ];
  const buttons = choices.map(([k, label]) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.setAttribute('role', 'radio');
    b.dataset.testid = `debug-breakpoint-${k}`;
    b.addEventListener('click', () => {
      kind = k;
      show();
      if (k !== 'plain') input.focus();
    });
    kinds.append(b);
    return [k, b] as const;
  });

  const show = () => {
    for (const [k, b] of buttons) {
      b.setAttribute('aria-checked', String(k === kind));
      b.tabIndex = k === kind ? 0 : -1;
    }
    input.hidden = kind === 'plain';
    input.placeholder =
      kind === 'cond'
        ? 'Pause when this is true, for example total > 100'
        : 'Print this text, for example order {order.id}';
    input.setAttribute('aria-label', kind === 'cond' ? 'Condition' : 'Log message');
    input.value =
      kind === 'cond' ? (now?.condition ?? '') : kind === 'log' ? (now?.logMessage ?? '') : '';
    hint.textContent =
      kind === 'plain'
        ? 'The program pauses at this line each time.'
        : kind === 'cond'
          ? 'The program pauses only when the expression is true.'
          : 'The program prints the text and continues. Text in { } is a value.';
  };

  const commit = () => {
    if (!file) return;
    const text = input.value.trim();
    setBreakpoint(file.repoId, file.path, {
      line,
      ...(kind === 'cond' && text ? { condition: text } : {}),
      ...(kind === 'log' && text ? { logMessage: text } : {}),
    });
    closePop(view);
  };

  const actions = document.createElement('div');
  actions.className = 'cm-debug-pop-actions';
  if (now) {
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'cm-debug-pop-button';
    remove.textContent = 'Remove';
    remove.dataset.testid = 'debug-breakpoint-remove';
    remove.addEventListener('click', () => {
      if (file) removeBreakpoint(file.repoId, file.path, line);
      closePop(view);
    });
    actions.append(remove);
  }
  const ok = document.createElement('button');
  ok.type = 'button';
  ok.className = 'cm-debug-pop-button is-go';
  ok.textContent = now ? 'Save' : 'Add';
  ok.dataset.testid = 'debug-breakpoint-save';
  ok.addEventListener('click', commit);
  actions.append(ok);

  dom.append(head, kinds, input, hint, actions);
  // A click on the popover keeps the focus in it.
  dom.tabIndex = -1;
  dom.addEventListener('keydown', (e) => {
    const radio = (e.target as Element).getAttribute('role') === 'radio';
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closePop(view);
    } else if (e.key === 'Enter' && (e.target === input || radio)) {
      e.preventDefault();
      e.stopPropagation();
      commit();
    } else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && radio) {
      e.preventDefault();
      const i = choices.findIndex(([k]) => k === kind);
      const step = e.key === 'ArrowRight' ? 1 : choices.length - 1;
      const next = choices[(i + step) % choices.length];
      if (next) {
        kind = next[0];
        show();
        buttons.find(([k]) => k === kind)?.[1].focus();
      }
    }
  });
  // The focus goes out of the popover: it closes.
  dom.addEventListener('focusout', () => {
    window.setTimeout(() => {
      const active = (dom.getRootNode() as ShadowRoot | Document).activeElement;
      if (dom.isConnected && !(active && dom.contains(active))) closePop(view, false);
    }, 0);
  });
  show();
  return {
    dom,
    mount: () => {
      if (kind === 'plain') buttons.find(([k]) => k === kind)?.[1].focus();
      else input.focus();
    },
  };
}

/** Open the popover of the breakpoint of a line (a click, the context menu or a command). */
export function editBreakpoint(view: EditorView, line: number): void {
  if (!view.state.facet(fileFacet) || line < 1 || line > view.state.doc.lines) return;
  // A line in the lower half of the editor gets the popover above it, so the window does not cut it.
  const box = view.scrollDOM.getBoundingClientRect();
  const at = view.coordsAtPos(view.state.doc.line(line).from);
  const above = at !== null && at.top > box.top + box.height / 2;
  view.dispatch({ effects: openPop.of({ line, above }) });
}

// ---------------------------------------------------------------------------
// The views and the store

/** The editor views with the marks of the debugger. */
const views = new Set<EditorView>();

class MarksPlugin {
  timer = 0;
  readonly view: EditorView;
  constructor(view: EditorView) {
    this.view = view;
    views.add(view);
    // A state that comes back to a view can miss changes of the store.
    queueRefresh();
  }
  update(u: ViewUpdate) {
    if (u.docChanged && movesOf(u.state.field(bpField).entries).size > 0) {
      window.clearTimeout(this.timer);
      this.timer = window.setTimeout(() => this.flush(), 700);
    }
  }
  /** Write the moves of the breakpoints to the store now. */
  flush() {
    window.clearTimeout(this.timer);
    this.timer = 0;
    const f = this.view.state.facet(fileFacet);
    const state = this.view.state.field(bpField, false);
    if (!f || !state) return;
    const moves = movesOf(state.entries);
    if (moves.size > 0) moveBreakpoints(f.repoId, f.path, moves);
  }
  destroy() {
    if (this.timer) this.flush();
    views.delete(this.view);
  }
}

const marksPlugin = ViewPlugin.fromClass(MarksPlugin);

/** Bring the marks of a view up to date with the store. */
function refresh(view: EditorView): void {
  const f = view.state.facet(fileFacet);
  const bp = view.state.field(bpField, false);
  if (!f || !bp) return;
  const s = useDebug.getState();
  const list = storeList(f.repoId, f.path, s);
  const effects: StateEffect<unknown>[] = [];
  if (bp.from !== list) {
    // Moves that wait for the store stay: a breakpoint keeps its line now.
    const waiting = movesOf(bp.entries);
    effects.push(
      resetBp.of({
        from: list,
        entries: list.map((b) => ({ store: b.line, line: waiting.get(b.line) ?? b.line })),
      }),
    );
  }
  const info = fileInfo(s, f.repoId, f.path);
  if (!sameInfo(info, view.state.field(infoField))) effects.push(setInfo.of(info));
  if (effects.length > 0) view.dispatch({ effects });
}

let queued = false;

/** Many changes of the store in one task update the editors once. */
function queueRefresh(): void {
  if (queued) return;
  queued = true;
  queueMicrotask(() => {
    queued = false;
    for (const v of views) refresh(v);
  });
}

useDebug.subscribe((s, p) => {
  if (
    s.breakpoints !== p.breakpoints ||
    s.verified !== p.verified ||
    s.front !== p.front ||
    s.runs !== p.runs ||
    s.pauses !== p.pauses ||
    s.shown !== p.shown ||
    s.stack !== p.stack ||
    s.frame !== p.frame ||
    s.topValues !== p.topValues
  )
    queueRefresh();
});

/** The line of a block of the gutter. */
const lineOf = (view: EditorView, from: number) => view.state.doc.lineAt(from).number;

const breakpointGutter = gutter({
  class: 'cm-debug-gutter',
  markers: (view) => view.state.field(marksField).gutter,
  renderEmptyElements: true,
  domEventHandlers: {
    mousedown(view, block, event) {
      const e = event as MouseEvent;
      const f = view.state.facet(fileFacet);
      if (e.button !== 0 || !f) return false;
      const line = lineOf(view, block.from);
      view.plugin(marksPlugin)?.flush();
      if (e.altKey) editBreakpoint(view, line);
      else {
        closePop(view, false);
        toggleBreakpoint(f.repoId, f.path, line);
      }
      return true;
    },
    contextmenu(view, block) {
      view.plugin(marksPlugin)?.flush();
      editBreakpoint(view, lineOf(view, block.from));
      return true;
    },
  },
});

/** The keys of the debugger, before the keys of the editor (F9, F10, F12 in Atman, …). */
const debugKeys = Prec.highest(
  EditorView.domEventHandlers({
    keydown(e, view) {
      const room = useMoss.getState().room;
      if (!isIde(room)) return false;
      const def = ideDef(room);
      if (!keyAction(e, def.keymap)) return false;
      const f = view.state.facet(fileFacet);
      // A breakpoint that moved while you typed goes to the store first.
      view.plugin(marksPlugin)?.flush();
      const head = view.state.selection.main.head;
      return debugKey(e, def, f?.repoId ?? null, {
        path: f?.path ?? null,
        line: view.state.doc.lineAt(head).number,
      });
    },
  }),
);

const ink = 'var(--moss-ink)';

const debugTheme = EditorView.baseTheme({
  // The line numbers come closer to the gutter of the breakpoints.
  '&.cm-debug-on .cm-lineNumbers .cm-gutterElement': { paddingLeft: '4px' },
  '.cm-debug-gutter': { minWidth: '24px' },
  // Room on both sides of a mark, so the ring of a pause shows in full.
  '.cm-debug-gutter .cm-gutterElement': {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    padding: '0 4px 0 8px',
    cursor: 'pointer',
  },
  // A faint dot under the pointer: a click sets a breakpoint here.
  '.cm-debug-gutter .cm-gutterElement:empty:hover::before': {
    content: '""',
    display: 'block',
    width: '9px',
    height: '9px',
    borderRadius: '50%',
    backgroundColor: 'var(--moss-err)',
    opacity: '0.3',
  },
  '.cm-debug-bp': {
    display: 'block',
    width: '9px',
    height: '9px',
    flexShrink: '0',
    borderRadius: '50%',
    backgroundColor: 'var(--moss-err)',
    boxShadow: '0 0 0 2.5px color-mix(in srgb, var(--moss-err) 20%, transparent)',
  },
  '.cm-debug-bp.is-cond': {
    backgroundColor: 'var(--moss-warn)',
    boxShadow: '0 0 0 2.5px color-mix(in srgb, var(--moss-warn) 20%, transparent)',
  },
  '.cm-debug-bp.is-log': {
    width: '8px',
    height: '8px',
    borderRadius: '2px',
    backgroundColor: 'var(--moss-info)',
    boxShadow: '0 0 0 2.5px color-mix(in srgb, var(--moss-info) 20%, transparent)',
    transform: 'rotate(45deg)',
  },
  '.cm-debug-bp.is-hollow': {
    backgroundColor: 'transparent',
    boxShadow: 'inset 0 0 0 1.6px var(--moss-err)',
  },
  '.cm-debug-bp.is-cond.is-hollow': { boxShadow: 'inset 0 0 0 1.6px var(--moss-warn)' },
  '.cm-debug-bp.is-log.is-hollow': { boxShadow: 'inset 0 0 0 1.6px var(--moss-info)' },
  // The pause: a ring around the breakpoint, or a small arrow.
  '.cm-debug-bp.is-pause': {
    boxShadow: '0 0 0 2px var(--moss-surface), 0 0 0 3.6px var(--moss-warn)',
  },
  '.cm-debug-bp.is-pause.is-earlier': {
    boxShadow: '0 0 0 2px var(--moss-surface), 0 0 0 3.6px var(--moss-info)',
  },
  '.cm-debug-here': {
    display: 'block',
    width: '9px',
    height: '10px',
    marginRight: '1px',
    backgroundColor: 'var(--moss-warn)',
    clipPath: 'polygon(0 0, 100% 50%, 0 100%)',
    borderRadius: '1px',
  },
  '.cm-debug-here.is-earlier': { backgroundColor: 'var(--moss-info)' },
  '.cm-debug-here.is-error, .cm-debug-bp.is-pause.is-error': { backgroundColor: 'var(--moss-err)' },
  // The line of the pause: a calm band with a bar on its start.
  '.cm-line.cm-debug-pause-line': {
    backgroundColor: 'color-mix(in srgb, var(--moss-warn) 12%, transparent)',
    boxShadow: 'inset 2px 0 0 var(--moss-warn)',
  },
  '.cm-line.cm-debug-pause-line.is-earlier': {
    backgroundColor: 'color-mix(in srgb, var(--moss-info) 10%, transparent)',
    boxShadow: 'inset 2px 0 0 var(--moss-info)',
  },
  '.cm-line.cm-debug-pause-line.is-error': {
    backgroundColor: 'color-mix(in srgb, var(--moss-err) 12%, transparent)',
    boxShadow: 'inset 2px 0 0 var(--moss-err)',
  },
  '.cm-line.cm-debug-frame-line': {
    backgroundColor: 'color-mix(in srgb, var(--moss-ok) 9%, transparent)',
  },
  // The values in the code at a pause.
  '.cm-debug-inline': {
    display: 'inline-flex',
    gap: '6px',
    marginLeft: '14px',
    verticalAlign: '1px',
    fontStyle: 'normal',
  },
  '.cm-debug-chip': {
    padding: '0 7px',
    border: '1px solid color-mix(in srgb, var(--moss-accent) 26%, transparent)',
    borderRadius: '6px',
    backgroundColor: 'color-mix(in srgb, var(--moss-accent) 11%, transparent)',
    color: 'color-mix(in srgb, var(--moss-accent) 82%, var(--moss-ink))',
    fontSize: '0.86em',
    lineHeight: '1.5',
    whiteSpace: 'pre',
  },
  '.cm-debug-chip b': { fontWeight: '600' },
  // The popover of a breakpoint.
  '.cm-tooltip:has(> .cm-debug-pop)': {
    borderRadius: '12px',
    backgroundColor: 'var(--moss-raised2)',
    borderColor: 'var(--moss-line2)',
  },
  '.cm-debug-pop': {
    display: 'flex',
    width: '300px',
    flexDirection: 'column',
    gap: '8px',
    padding: '10px',
    fontFamily: fonts.ui,
    fontSize: '12px',
    color: ink,
  },
  '.cm-debug-pop-head': { margin: '0', color: 'var(--moss-ink2)', fontWeight: '600' },
  '.cm-debug-pop-kinds': {
    display: 'flex',
    gap: '2px',
    padding: '3px',
    border: '1px solid var(--moss-line)',
    borderRadius: '10px',
    backgroundColor: 'var(--moss-raised)',
  },
  '.cm-debug-pop-kinds button': {
    flex: '1',
    height: '24px',
    border: '0',
    borderRadius: '7px',
    background: 'transparent',
    color: 'var(--moss-ink2)',
    font: 'inherit',
    cursor: 'pointer',
  },
  '.cm-debug-pop-kinds button[aria-checked="true"]': {
    backgroundColor: 'var(--moss-raised3)',
    color: ink,
    fontWeight: '600',
  },
  '.cm-debug-pop-input': {
    height: '28px',
    padding: '0 8px',
    border: '1px solid var(--moss-line2)',
    borderRadius: '7px',
    backgroundColor: 'var(--moss-surface)',
    color: ink,
    fontFamily: fonts.mono,
    fontSize: '12px',
    outline: 'none',
  },
  '.cm-debug-pop-input:focus': {
    borderColor: 'var(--moss-accent)',
    boxShadow: '0 0 0 3px color-mix(in srgb, var(--moss-accent) 26%, transparent)',
  },
  '.cm-debug-pop-input[hidden]': { display: 'none' },
  '.cm-debug-pop-hint': { margin: '0', color: 'var(--moss-ink3)', lineHeight: '1.4' },
  '.cm-debug-pop-actions': { display: 'flex', justifyContent: 'flex-end', gap: '6px' },
  '.cm-debug-pop-button': {
    height: '26px',
    padding: '0 12px',
    border: '1px solid var(--moss-line2)',
    borderRadius: '7px',
    backgroundColor: 'var(--moss-raised)',
    color: ink,
    font: 'inherit',
    cursor: 'pointer',
  },
  '.cm-debug-pop-button.is-go': {
    borderColor: 'transparent',
    backgroundColor: 'var(--moss-accent)',
    color: 'var(--moss-accent-ink)',
    fontWeight: '600',
  },
  '.cm-debug-pop button:focus-visible': {
    outline: '2px solid color-mix(in srgb, var(--moss-accent) 70%, transparent)',
    outlineOffset: '1px',
  },
});

/** The parts that each editor with breakpoints shares. */
const shared: Extension = [
  bpField,
  infoField,
  marksField,
  popField,
  marksPlugin,
  Prec.highest(breakpointGutter),
  debugTheme,
  EditorView.editorAttributes.of({ class: 'cm-debug-on' }),
];

/**
 * The marks of the debugger for the editor of a tab. A file that no
 * debugger runs (for example a Markdown file) gets only the keys.
 */
export function devMarks(tab: CodeTab): Extension[] {
  if (!hasDebugger(tab.path)) return [debugKeys];
  return [fileFacet.of({ repoId: tab.repoId, path: tab.path }), debugKeys, shared];
}
