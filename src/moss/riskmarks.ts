/**
 * Risk marks: the risks under load of the file in front, in the editor. A
 * line with a risk (a call that blocks the event loop, locks in the wrong
 * order, a query in a loop, a call with no timeout, a store that only
 * grows) gets a quiet mark at its end. A click on the mark opens Gauge at
 * the code.
 *
 * - The risks come from the read of the code of Gauge (gauge.code in the
 *   kernel). After a save, Gauge reads the code again, and the marks follow.
 * - While you type, the marks move with the text.
 */
import { type Extension, StateEffect, StateField } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  WidgetType,
} from '@codemirror/view';
import { kernel } from '@rumi/app-sdk';
import { loadCode, type Risk, risksOf, useGauge } from './gauge.ts';
import type { CodeTab } from './store.ts';
import { useCode } from './store.ts';

const setRisks = StateEffect.define<Risk[]>();

class RiskWidget extends WidgetType {
  readonly risk: Risk;
  constructor(risk: Risk) {
    super();
    this.risk = risk;
  }
  override eq(other: RiskWidget): boolean {
    return (
      other.risk.kind === this.risk.kind &&
      other.risk.line === this.risk.line &&
      other.risk.title === this.risk.title
    );
  }
  toDOM(): HTMLElement {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = `cm-rumi-risk is-${this.risk.severity}`;
    el.textContent = this.risk.title;
    el.title = [this.risk.detail, this.risk.fix].filter(Boolean).join(' ');
    el.setAttribute('aria-label', `Risk under load: ${this.risk.title}. ${this.risk.detail}`);
    el.addEventListener('mousedown', (e) => e.preventDefault());
    el.addEventListener('click', () => useCode.setState({ gauge: 'code' }));
    return el;
  }
  override ignoreEvent(): boolean {
    return false;
  }
}

function build(doc: EditorView['state']['doc'], path: string, risks: Risk[]): DecorationSet {
  const marks: Array<{ pos: number; risk: Risk }> = [];
  const seen = new Set<number>();
  for (const r of risks) {
    const lines = [r.file === path ? r.line : 0, r.other?.file === path ? r.other.line : 0];
    for (const n of lines) {
      if (n < 1 || n > doc.lines || seen.has(n)) continue;
      seen.add(n);
      marks.push({ pos: doc.line(n).to, risk: r });
    }
  }
  marks.sort((a, b) => a.pos - b.pos);
  return Decoration.set(
    marks.map((m) => Decoration.widget({ widget: new RiskWidget(m.risk), side: 1 }).range(m.pos)),
  );
}

/** The repos with an open editor that shows risk marks, and the time of their last read. */
const watched = new Map<string, number>();
let watching = false;

/** Read the code of a repo again a short time after a change of its files (a save). */
function watchChanges(): void {
  if (watching) return;
  watching = true;
  const timers = new Map<string, number>();
  kernel.onEvent((e) => {
    const d = e.data as { repoId?: string };
    if ((e.event !== 'fs.changed' && e.event !== 'git.changed') || !d.repoId) return;
    const repoId = d.repoId;
    if (!watched.has(repoId)) return;
    window.clearTimeout(timers.get(repoId));
    timers.set(
      repoId,
      window.setTimeout(() => {
        watched.set(repoId, Date.now());
        void loadCode(repoId);
      }, 2000),
    );
  });
}

function marksPlugin(tab: CodeTab) {
  return ViewPlugin.define((view) => {
    watchChanges();
    if (!watched.has(tab.repoId)) {
      watched.set(tab.repoId, Date.now());
      if (!useGauge.getState().code[tab.repoId] && !useGauge.getState().codeLoading[tab.repoId])
        void loadCode(tab.repoId);
    }
    let last = risksOf(tab.repoId, tab.path);
    const push = () => {
      const now = risksOf(tab.repoId, tab.path);
      if (now === last || JSON.stringify(now) === JSON.stringify(last)) return;
      last = now;
      // A dispatch inside an update is not allowed: wait for the end of the update.
      queueMicrotask(() => view.dispatch({ effects: setRisks.of(now) }));
    };
    const off = useGauge.subscribe((s, prev) => {
      if (s.code[tab.repoId] !== prev.code[tab.repoId]) push();
    });
    if (last.length) queueMicrotask(() => view.dispatch({ effects: setRisks.of(last) }));
    return { destroy: off };
  });
}

const theme = EditorView.baseTheme({
  '.cm-rumi-risk': {
    marginLeft: '14px',
    padding: '0 8px',
    border: '1px solid color-mix(in srgb, var(--moss-warn, #c98a1a) 40%, transparent)',
    borderRadius: '999px',
    background: 'color-mix(in srgb, var(--moss-warn, #c98a1a) 12%, transparent)',
    color: 'var(--moss-warn, #c98a1a)',
    cursor: 'pointer',
    font: '600 10.5px/16px var(--r-font-ui, system-ui)',
    verticalAlign: '1px',
  },
  '.cm-rumi-risk.is-high': {
    borderColor: 'color-mix(in srgb, var(--moss-err, #d0454c) 40%, transparent)',
    background: 'color-mix(in srgb, var(--moss-err, #d0454c) 12%, transparent)',
    color: 'var(--moss-err, #d0454c)',
  },
  '.cm-rumi-risk.is-low': {
    borderColor: 'color-mix(in srgb, var(--moss-info, #3b82c4) 40%, transparent)',
    background: 'color-mix(in srgb, var(--moss-info, #3b82c4) 10%, transparent)',
    color: 'var(--moss-info, #3b82c4)',
  },
  '.cm-rumi-risk:hover': { filter: 'brightness(1.08)' },
});

export function riskMarks(tab: CodeTab): Extension[] {
  // Only code that Gauge reads (TypeScript, JavaScript, Python, Java, Go).
  if (!/\.(?:[cm]?[jt]sx?|py|java|go)$/.test(tab.path)) return [];
  const field = StateField.define<DecorationSet>({
    create: (state) => build(state.doc, tab.path, risksOf(tab.repoId, tab.path)),
    update(value, tr) {
      for (const e of tr.effects) if (e.is(setRisks)) return build(tr.state.doc, tab.path, e.value);
      return tr.docChanged ? value.map(tr.changes) : value;
    },
    provide: (f) => EditorView.decorations.from(f),
  });
  return [field, marksPlugin(tab), theme];
}
