/**
 * The request page in the editor: the file stays plain text with its line
 * numbers; Pulse adds only decorations.
 *
 * - The title line is a title; the method is in the hue; a {{value}} is a
 *   soft chip; a {{secret:name}} is a masked chip (the caret on it shows its
 *   plain text, so editing stays plain text).
 * - Quiet inlays: the address with the values of the place after the request
 *   line, "from the vault, masked in the answer" after the first secret, and
 *   the result of each check after its line.
 * - The picks of the checks in a gutter of their own: a ring before a run,
 *   the fill of the hue when a check passes, red when it fails.
 * - The answer, woven in between the request and its checks: a block of the
 *   editor (Woven.tsx), never written to the file.
 * - ⌘↩ sends the request, ⇧⌘↩ shows the plan of its set (before the run keys of an IDE).
 */
import {
  type EditorState,
  type Extension,
  Prec,
  type Range,
  RangeSet,
  StateEffect,
  StateField,
} from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  GutterMarker,
  gutter,
  keymap,
  ViewPlugin,
  WidgetType,
} from '@codemirror/view';
import { kernel } from '@rumi/app-sdk';
import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { create } from 'zustand';
import { toast } from '../../ui/toast.ts';
import { openRoom } from '../moss.ts';
import type { CodeTab } from '../store.ts';
import type { CheckResult } from './checks.ts';
import {
  buildRequest,
  isPlacePath,
  isRequestPath,
  parseRequest,
  type RequestDoc,
} from './format.ts';
import { usePulseUi } from './front.ts';
import type { MotionPlan } from './motion.ts';
import { useHosts } from './net.ts';
import { openPlan } from './plan.ts';
import { valuesFor } from './repo.ts';
import { sendChecked } from './room/send.ts';
import { loadPlaces, needsConsent, type RequestRun, runKey, showKept, usePulse } from './run.ts';
import { adoptPulseSheet } from './sheet.ts';
import { type PageInfo, planOf, usePageInfo, WovenAnswer } from './Woven.tsx';

interface Ctx {
  repoId: string;
  path: string;
  tabId: string;
}

/** What the decorations know beyond the text. */
interface Snapshot {
  run: RequestRun;
  info: PageInfo | null;
  /** The request line lights: the request is out. */
  lit: boolean;
  /** The checks of this answer settle now (its number), with the plan of its motion. */
  settle: { n: number; plan: MotionPlan } | null;
  /** The lines that a version of the history changed, to light them. */
  hist: readonly string[];
  /** The lines with a change that is not committed yet. */
  changed: readonly string[];
}

const EMPTY_RUN: RequestRun = { phase: 'idle', text: null, host: null, shot: null };
const EMPTY: Snapshot = {
  run: EMPTY_RUN,
  info: null,
  lit: false,
  settle: null,
  hist: [],
  changed: [],
};

const setSnap = StateEffect.define<Snapshot>();

const snapField = StateField.define<Snapshot>({
  create: () => EMPTY,
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setSnap)) return e.value;
    return v;
  },
});

/** The lines of the history that the page lights (the history panel sets them). */
export const useHistMarks = create<{
  marks: Record<string, { hist: string[]; changed: string[] }>;
}>(() => ({
  marks: {},
}));

// ---- Small DOM parts of the editor (no innerHTML: each node is made) --------------------------------

const SVG = 'http://www.w3.org/2000/svg';
const PATHS: Record<string, string[]> = {
  lock: ['M5.5 7V5a2.5 2.5 0 0 1 5 0v2'],
  arrow: ['M3 8h9.5M9 4.5 12.5 8 9 11.5'],
  check: ['m3.5 8.4 2.9 2.9 6.1-6.6'],
  x: ['m4.5 4.5 7 7M11.5 4.5l-7 7'],
};

function icon(name: string, size: number, stroke = 1.4): SVGSVGElement {
  const s = document.createElementNS(SVG, 'svg');
  s.setAttribute('width', String(size));
  s.setAttribute('height', String(size));
  s.setAttribute('viewBox', '0 0 16 16');
  s.setAttribute('fill', 'none');
  s.setAttribute('stroke', 'currentColor');
  s.setAttribute('stroke-width', String(stroke));
  s.setAttribute('stroke-linecap', 'round');
  s.setAttribute('stroke-linejoin', 'round');
  s.setAttribute('aria-hidden', 'true');
  s.setAttribute('class', 'pl-icon');
  if (name === 'lock') {
    const r = document.createElementNS(SVG, 'rect');
    for (const [k, v] of [
      ['x', '3.5'],
      ['y', '7'],
      ['width', '9'],
      ['height', '6.5'],
      ['rx', '1.5'],
    ])
      r.setAttribute(k as string, v as string);
    s.append(r);
  }
  for (const d of PATHS[name] ?? []) {
    const p = document.createElementNS(SVG, 'path');
    p.setAttribute('d', d);
    s.append(p);
  }
  return s;
}

function span(cls: string, text?: string): HTMLSpanElement {
  const el = document.createElement('span');
  el.className = cls;
  if (text !== undefined) el.textContent = text;
  return el;
}

/** A secret of the file as a masked chip. The caret on it shows its plain text. */
class SecretWidget extends WidgetType {
  readonly name: string;
  constructor(name: string) {
    super();
    this.name = name;
  }
  override eq(o: SecretWidget): boolean {
    return o.name === this.name;
  }
  toDOM(): HTMLElement {
    const el = span('pl-stok');
    el.title = `The secret ${this.name} of the vault. The kernel puts in its value when it sends; Moss never sees it.`;
    el.append(icon('lock', 11, 1.5), document.createTextNode(`secret:${this.name}`));
    return el;
  }
  override ignoreEvent(): boolean {
    return false;
  }
}

/** A quiet inlay at the end of a line. */
class InlayWidget extends WidgetType {
  readonly text: string;
  readonly arrow: boolean;
  constructor(text: string, arrow: boolean) {
    super();
    this.text = text;
    this.arrow = arrow;
  }
  override eq(o: InlayWidget): boolean {
    return o.text === this.text && o.arrow === this.arrow;
  }
  toDOM(): HTMLElement {
    const el = span('pl-inlay');
    if (this.arrow) el.append(icon('arrow', 12));
    el.append(document.createTextNode(this.text));
    return el;
  }
}

/** The result of a check, after its line, in a column. */
class GotWidget extends WidgetType {
  readonly r: CheckResult;
  readonly pad: number;
  readonly delay: number | null;
  readonly n: number;
  constructor(r: CheckResult, pad: number, delay: number | null, n: number) {
    super();
    this.r = r;
    this.pad = pad;
    this.delay = delay;
    this.n = n;
  }
  override eq(o: GotWidget): boolean {
    return (
      o.n === this.n &&
      o.pad === this.pad &&
      o.r.ok === this.r.ok &&
      o.r.got === this.r.got &&
      o.r.want === this.r.want &&
      o.r.problem === this.r.problem
    );
  }
  toDOM(view: EditorView): HTMLElement {
    const r = this.r;
    // In a column at 25 characters; a longer check gets its result after its text.
    const col = this.pad > 0;
    const el = span(
      `pl-inlay is-check${col ? ' is-col' : ''}${this.delay !== null ? ' is-settle' : ''}`,
    );
    if (col) el.style.left = `${Math.round(25 * view.defaultCharacterWidth) + 8}px`;
    if (this.delay !== null) el.style.animationDelay = `${this.delay}ms`;
    const got = span(`pl-got ${r.problem ? 'is-problem' : r.ok ? 'is-ok' : 'is-bad'}`);
    if (r.problem) got.textContent = r.problem;
    else if (r.ok) got.append(icon('check', 12, 1.8), document.createTextNode(r.got));
    else {
      got.append(icon('x', 11, 1.8), document.createTextNode(`got ${r.got}`));
      if (r.want) got.append(span('pl-want', `· wanted ${r.want}`));
    }
    el.append(got);
    return el;
  }
}

/** The React roots of the woven answers, by their element. */
const roots = new WeakMap<HTMLElement, { root: Root; ro: ResizeObserver }>();

/** The answer of the request, woven in: a block of the editor with a React root. */
class AnswerWidget extends WidgetType {
  readonly ctx: Ctx;
  constructor(ctx: Ctx) {
    super();
    this.ctx = ctx;
  }
  override eq(o: AnswerWidget): boolean {
    return o.ctx.tabId === this.ctx.tabId;
  }
  override get estimatedHeight(): number {
    return 150;
  }
  toDOM(view: EditorView): HTMLElement {
    const el = document.createElement('div');
    el.className = 'pl-woven-host';
    const root = createRoot(el);
    root.render(
      createElement(WovenAnswer, {
        repoId: this.ctx.repoId,
        path: this.ctx.path,
        tabId: this.ctx.tabId,
      }),
    );
    // The answer grows and moves: the editor measures its lines again.
    const ro = new ResizeObserver(() => view.requestMeasure());
    ro.observe(el);
    roots.set(el, { root, ro });
    return el;
  }
  override destroy(el: HTMLElement): void {
    const h = roots.get(el);
    roots.delete(el);
    if (!h) return;
    h.ro.disconnect();
    // Not in the middle of a render of React.
    window.setTimeout(() => h.root.unmount(), 0);
  }
  override ignoreEvent(): boolean {
    return true;
  }
}

// ---- The decorations ---------------------------------------------------------------------------------

const lineTitle = Decoration.line({ class: 'pl-l-title' });
const lineGoing = Decoration.line({ class: 'pl-l-going' });
const lineCheck = Decoration.line({ class: 'pl-l-check' });
const lineHist = Decoration.line({ class: 'pl-l-hist' });
const lineChanged = Decoration.line({ class: 'pl-l-changed' });
const markHash = Decoration.mark({ class: 'pl-hash' });
const markTitle = Decoration.mark({ class: 'pl-title' });
const markMethod = Decoration.mark({ class: 'pl-m' });
const markKey = Decoration.mark({ class: 'pl-hk' });
const markGt = Decoration.mark({ class: 'pl-gt' });
const markTok = Decoration.mark({ class: 'pl-tok' });

const TOKENS = /\{\{secret:([a-z0-9][a-z0-9._-]{0,63})\}\}|\{\{\s*[A-Za-z_][\w.-]*\s*\}\}/g;

/** The values and the secrets of a part of a line. */
function tokens(out: Range<Decoration>[], state: EditorState, from: number, text: string): void {
  const head = state.selection.main;
  for (const m of text.matchAll(TOKENS)) {
    const a = from + (m.index ?? 0);
    const b = a + m[0].length;
    if (m[1]) {
      // The caret or a selection on the secret shows its plain text.
      const touched = head.from <= b && head.to >= a;
      if (!touched) out.push(Decoration.replace({ widget: new SecretWidget(m[1]) }).range(a, b));
    } else out.push(markTok.range(a, b));
  }
}

/** The result of each check of the file, from the last answer: matched by the text of the check. */
function resultsFor(doc: RequestDoc, run: RequestRun): Array<CheckResult | null> {
  const all = run.shot?.answer.checks ?? [];
  const used = new Set<number>();
  return doc.checks.map((c) => {
    const i = all.findIndex((r, k) => !used.has(k) && r.text === c.text);
    if (i < 0) return null;
    used.add(i);
    return all[i] ?? null;
  });
}

function build(state: EditorState, s: Snapshot, ctx: Ctx): DecorationSet {
  const out: Range<Decoration>[] = [];
  const text = state.doc.toString();
  const doc = parseRequest(text);
  const lineOf = (n: number) => state.doc.line(Math.min(Math.max(1, n), state.doc.lines));
  const hist = new Set(s.hist.map((t) => t.trim()));
  const changed = new Set(s.changed.map((t) => t.trim()));
  for (let n = 1; n <= state.doc.lines; n++) {
    const l = state.doc.line(n);
    const t = l.text.trim();
    if (t === '') continue;
    if (hist.has(t)) out.push(lineHist.range(l.from));
    else if (changed.has(t)) out.push(lineChanged.range(l.from));
  }

  if (doc.titleLine) {
    const l = lineOf(doc.titleLine);
    const m = /^(\s*#+\s*)(.*)$/.exec(l.text);
    out.push(lineTitle.range(l.from));
    if (m) {
      const lead = (m[1] as string).length;
      out.push(markHash.range(l.from, l.from + lead));
      if ((m[2] as string).length > 0) out.push(markTitle.range(l.from + lead, l.to));
    }
  }

  if (doc.requestLine) {
    const l = lineOf(doc.requestLine);
    if (s.lit) out.push(lineGoing.range(l.from));
    const m = /^(\s*)([A-Za-z]+)(\s+)/.exec(l.text);
    if (m && doc.method && (m[2] as string).toUpperCase() === doc.method) {
      const a = l.from + (m[1] as string).length;
      out.push(markMethod.range(a, a + (m[2] as string).length));
    }
    tokens(out, state, l.from, l.text);
    const url = s.info?.request?.url;
    if (url && /\{\{/.test(doc.url ?? ''))
      out.push(Decoration.widget({ widget: new InlayWidget(url, true), side: 1 }).range(l.to));
  }

  let vault = false;
  for (const h of doc.headers) {
    const l = lineOf(h.line);
    const m = /^(\s*[^:]+:)/.exec(l.text);
    if (m) out.push(markKey.range(l.from, l.from + (m[1] as string).length));
    tokens(out, state, l.from, l.text);
    if (!vault && /\{\{secret:/.test(h.value)) {
      vault = true;
      out.push(
        Decoration.widget({
          widget: new InlayWidget('from the vault, masked in the answer', false),
          side: 1,
        }).range(l.to),
      );
    }
  }

  if (doc.bodyLines) {
    for (let n = doc.bodyLines[0]; n <= doc.bodyLines[1]; n++) {
      const l = lineOf(n);
      tokens(out, state, l.from, l.text);
    }
  }

  const results = resultsFor(doc, s.run);
  const settle = s.settle && s.run.shot && s.settle.n === s.run.shot.n ? s.settle.plan : null;
  doc.checks.forEach((c, i) => {
    const l = lineOf(c.line);
    out.push(lineCheck.range(l.from));
    const gt = l.text.indexOf('>');
    if (gt >= 0) out.push(markGt.range(l.from + gt, l.from + gt + 1));
    tokens(out, state, l.from, l.text);
    const r = results[i];
    if (r) {
      // The chips of the values are a little wider than their text.
      const chips = (l.text.match(/\{\{/g) ?? []).length;
      const pad = Math.max(0, 25 - l.text.trimEnd().length - chips);
      const delay = settle ? settle.checksAt + i * 70 + 60 : null;
      out.push(
        Decoration.widget({
          widget: new GotWidget(r, pad, delay, s.run.shot?.n ?? 0),
          side: 1,
        }).range(l.to),
      );
    }
  });

  // The answer opens between the request and its checks (or under the request with no checks).
  const run = s.run;
  const show = run.phase !== 'idle' || run.shot !== null || s.info?.hostNew === true;
  if (show && doc.requestLine) {
    const widget = new AnswerWidget(ctx);
    if (doc.answerAt <= state.doc.lines)
      out.push(
        Decoration.widget({ widget, block: true, side: -1 }).range(
          state.doc.line(doc.answerAt).from,
        ),
      );
    else out.push(Decoration.widget({ widget, block: true, side: 1 }).range(state.doc.length));
  }
  return Decoration.set(out, true);
}

// ---- The picks of the checks -------------------------------------------------------------------------

class PickMarker extends GutterMarker {
  readonly n: number;
  readonly state: 'ring' | 'ok' | 'bad';
  readonly delay: number | null;
  readonly shot: number;
  constructor(n: number, state: 'ring' | 'ok' | 'bad', delay: number | null, shot: number) {
    super();
    this.n = n;
    this.state = state;
    this.delay = delay;
    this.shot = shot;
  }
  override eq(o: PickMarker): boolean {
    return o.n === this.n && o.state === this.state && o.shot === this.shot;
  }
  override toDOM(): Node {
    const el = span(
      `pl-pick is-${this.state}${this.delay !== null ? ' is-settle' : ''}`,
      String(this.n),
    );
    el.setAttribute('aria-hidden', 'true');
    if (this.delay !== null) el.style.animationDelay = `${this.delay}ms`;
    return el;
  }
}

function pickMarkers(state: EditorState): RangeSet<GutterMarker> {
  const s = state.field(snapField);
  const doc = parseRequest(state.doc.toString());
  const results = resultsFor(doc, s.run);
  const settle = s.settle && s.run.shot && s.settle.n === s.run.shot.n ? s.settle.plan : null;
  const ranges = doc.checks.map((c, i) => {
    const r = results[i];
    const st = !r || r.ok === null ? 'ring' : r.ok ? 'ok' : 'bad';
    const delay = settle && r ? settle.checksAt + i * 70 : null;
    return new PickMarker(i + 1, st, delay, s.run.shot?.n ?? 0).range(state.doc.line(c.line).from);
  });
  return RangeSet.of(ranges, true);
}

// ---- The extension -------------------------------------------------------------------------------

/** The info of a request editor: the values of the place, the request with them, a new host. */
async function readInfo(ctx: Ctx, text: string): Promise<PageInfo> {
  const place = usePulse.getState().place[ctx.repoId] ?? null;
  const { values } = await valuesFor(ctx.repoId, ctx.path, place).catch(() => ({
    values: new Map<string, string>(),
  }));
  return infoOf(ctx.repoId, text, values, place);
}

function infoOf(
  repoId: string,
  text: string,
  values: Map<string, string>,
  place: string | null,
): PageInfo {
  const built = buildRequest(parseRequest(text), values, place);
  const hosts = useHosts.getState().hosts;
  return {
    values,
    place,
    request: built.ok ? built.request : null,
    problem: built.ok ? null : built.problem,
    // A consent of another repo does not count.
    hostNew: built.ok && hosts !== null ? needsConsent(repoId, built.request) : null,
  };
}

function sync(ctx: Ctx) {
  return ViewPlugin.define((view) => {
    if (view.root instanceof ShadowRoot) adoptPulseSheet(view.root);
    let alive = true;
    let last: Snapshot = EMPTY;
    let litUntil = 0;
    let settle: Snapshot['settle'] = null;
    let litTimer = 0;
    let infoTimer = 0;
    const key = runKey(ctx.repoId, ctx.path);

    const push = () => {
      if (!alive) return;
      const run = usePulse.getState().runs[key] ?? EMPTY_RUN;
      const info = usePageInfo.getState().info[ctx.tabId] ?? null;
      const shot = run.shot;
      // A new answer: its checks settle in step with its motion; its line stays lit until it is back.
      if (shot?.fresh && settle?.n !== shot.n) {
        const plan = planOf(shot);
        settle = { n: shot.n, plan };
        litUntil = Date.now() + plan.backAt;
        window.clearTimeout(litTimer);
        litTimer = window.setTimeout(push, plan.backAt + 10);
      }
      const marks = useHistMarks.getState().marks[ctx.tabId];
      const next: Snapshot = {
        run,
        info,
        lit: run.phase === 'sending' || run.phase === 'waiting' || Date.now() < litUntil,
        settle,
        hist: marks?.hist ?? [],
        changed: marks?.changed ?? [],
      };
      if (
        next.run === last.run &&
        next.info === last.info &&
        next.lit === last.lit &&
        next.settle === last.settle &&
        next.hist === last.hist &&
        next.changed === last.changed
      )
        return;
      last = next;
      // Not in the middle of an update of the editor.
      queueMicrotask(() => {
        if (alive) view.dispatch({ effects: setSnap.of(next) });
      });
    };

    const refreshInfo = () => {
      const text = view.state.doc.toString();
      void readInfo(ctx, text).then((info) => {
        if (!alive) return;
        usePageInfo.setState((s) => ({ info: { ...s.info, [ctx.tabId]: info } }));
      });
    };
    /** The text changed: the request with the values that the page has (no new read). */
    const reinfo = () => {
      const now = usePageInfo.getState().info[ctx.tabId];
      if (!now) return refreshInfo();
      const info = infoOf(ctx.repoId, view.state.doc.toString(), now.values, now.place);
      usePageInfo.setState((s) => ({ info: { ...s.info, [ctx.tabId]: info } }));
    };

    const offs = [
      usePulse.subscribe((s, b) => {
        if (s.runs[key] !== b.runs[key]) push();
        if (s.place[ctx.repoId] !== b.place[ctx.repoId]) refreshInfo();
      }),
      usePageInfo.subscribe((s, b) => {
        if (s.info[ctx.tabId] !== b.info[ctx.tabId]) push();
      }),
      useHistMarks.subscribe((s, b) => {
        if (s.marks[ctx.tabId] !== b.marks[ctx.tabId]) push();
      }),
      useHosts.subscribe((s, b) => {
        if (s.hosts !== b.hosts) reinfo();
      }),
      kernel.onEvent((e) => {
        const d = e.data as { repoId?: string; paths?: unknown };
        if (d.repoId !== ctx.repoId || (e.event !== 'fs.changed' && e.event !== 'git.changed'))
          return;
        const paths = Array.isArray(d.paths) ? (d.paths as string[]) : [];
        if (paths.length === 0 || paths.some((p) => typeof p === 'string' && isPlacePath(p))) {
          window.clearTimeout(infoTimer);
          infoTimer = window.setTimeout(refreshInfo, 300);
        }
      }),
    ];

    void loadPlaces(ctx.repoId)
      .catch(() => [])
      .then(() => {
        if (!alive) return;
        refreshInfo();
        void showKept(ctx.repoId, [ctx.path]);
      });
    push();

    return {
      update(u) {
        if (u.docChanged) {
          window.clearTimeout(infoTimer);
          infoTimer = window.setTimeout(reinfo, 150);
        }
      },
      destroy() {
        alive = false;
        window.clearTimeout(litTimer);
        window.clearTimeout(infoTimer);
        for (const off of offs) off();
      },
    };
  });
}

/** The editor of a request file shows its page. Other files get nothing. */
export function pulseMarks(tab: CodeTab): Extension[] {
  if (!isRequestPath(tab.path)) return [];
  const ctx: Ctx = { repoId: tab.repoId, path: tab.path, tabId: tab.id };
  const decorations = StateField.define<DecorationSet>({
    create: (state) => build(state, state.field(snapField), ctx),
    update(deco, tr) {
      if (tr.docChanged || tr.selection || tr.effects.some((e) => e.is(setSnap)))
        return build(tr.state, tr.state.field(snapField), ctx);
      return deco.map(tr.changes);
    },
    provide: (f) => EditorView.decorations.from(f),
  });
  return [
    snapField,
    decorations,
    EditorView.editorAttributes.of({ class: 'pl-req' }),
    // A page: its long lines wrap in the column (the answer keeps the width of the column).
    EditorView.lineWrapping,
    Prec.high(
      gutter({
        class: 'pl-picks',
        markers: (view) => pickMarkers(view.state),
        initialSpacer: () => new PickMarker(9, 'ring', null, 0),
      }),
    ),
    sync(ctx),
    // A pasted cURL goes to the cURL sheet of the room: its token goes to the vault, not into the file.
    EditorView.domEventHandlers({
      paste: (e) => {
        const text = e.clipboardData?.getData('text') ?? '';
        if (!/^\s*(\$\s*)?curl\s/i.test(text)) return false;
        e.preventDefault();
        openRoom('pulse');
        usePulseUi.setState({ curl: true, curlText: text, roomPage: 'sets' });
        toast(
          'Pulse reads the cURL in its room, so its token goes to the vault and not into the file.',
        );
        return true;
      },
    }),
    Prec.highest(
      keymap.of([
        {
          key: 'Mod-Enter',
          preventDefault: true,
          run: () => {
            // A change to a live place shows its plan first.
            void sendChecked(ctx.repoId, ctx.path, 'page');
            return true;
          },
        },
        {
          key: 'Shift-Mod-Enter',
          preventDefault: true,
          run: () => {
            // The plan of the set shows first: nothing is sent until you say yes.
            void openPlan(ctx.repoId, ctx.path, 'page');
            return true;
          },
        },
      ]),
    ),
  ];
}
