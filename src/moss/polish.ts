/**
 * The finish of the editors of Moss: guides for each level of indent, the
 * cell under the cursor as a card (with a Run button in Atman), and
 * chevrons for the folds. The colors come from the theme of the IDE
 * (theme.ts); these extensions only add classes and small elements.
 */
import { type Extension, RangeSetBuilder, type Text } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  type EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from '@codemirror/view';
import { isCellMark } from './cells.ts';

const MAX_LEVEL = 12;
const TAB = 4;

const guide = Array.from({ length: MAX_LEVEL + 1 }, (_, n) =>
  Decoration.line({ class: `cm-ig cm-ig-${n}` }),
);

/** The columns of the indent of a line (a tab is 4 columns), or -1 for a blank line. */
function indentOf(text: string): number {
  let cols = 0;
  for (const ch of text) {
    if (ch === ' ') cols++;
    else if (ch === '\t') cols += TAB - (cols % TAB);
    else return cols;
  }
  return -1;
}

/** The width of one level of indent in a document: the smallest indent of its first lines. */
export function indentStep(doc: Text): number {
  let step = 0;
  const last = Math.min(doc.lines, 800);
  for (let n = 1; n <= last; n++) {
    const cols = indentOf(doc.line(n).text);
    if (cols > 0 && (step === 0 || cols < step)) step = cols;
    if (step === 2) break;
  }
  return step >= 2 && step <= 8 ? step : 4;
}

function buildGuides(view: EditorView, step: number): DecorationSet {
  const b = new RangeSetBuilder<Decoration>();
  const doc = view.state.doc;
  for (const { from, to } of view.visibleRanges) {
    for (let pos = from; pos <= to; ) {
      const line = doc.lineAt(pos);
      let cols = indentOf(line.text);
      // A blank line keeps the guides of the next line with text.
      if (cols < 0) {
        for (let n = line.number + 1, k = 0; n <= doc.lines && k < 40; n++, k++) {
          const c = indentOf(doc.line(n).text);
          if (c >= 0) {
            cols = c;
            break;
          }
        }
      }
      const level = Math.min(MAX_LEVEL, Math.floor(Math.max(0, cols) / step));
      if (level > 0) b.add(line.from, line.from, guide[level] as Decoration);
      pos = line.to + 1;
    }
  }
  return b.finish();
}

/** Thin guides at each level of indent, as in VS Code and Xcode. */
export const indentGuides: Extension = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    step: number;
    constructor(view: EditorView) {
      this.step = indentStep(view.state.doc);
      view.dom.style.setProperty('--ig-step', `${this.step}ch`);
      this.decorations = buildGuides(view, this.step);
    }
    update(u: ViewUpdate) {
      if (u.docChanged) {
        const step = indentStep(u.state.doc);
        if (step !== this.step) {
          this.step = step;
          u.view.dom.style.setProperty('--ig-step', `${step}ch`);
        }
      }
      if (u.docChanged || u.viewportChanged) this.decorations = buildGuides(u.view, this.step);
    }
  },
  { decorations: (v) => v.decorations },
);

export type CellRun = 'cell' | 'cell-next';

/** The run buttons of the cell under the cursor: Run cell, and Run cell and go to the next. */
class RunCell extends WidgetType {
  readonly run: (kind: CellRun) => void;
  readonly testId: string | null;
  constructor(run: (kind: CellRun) => void, testId: string | null) {
    super();
    this.run = run;
    this.testId = testId;
  }
  override eq(other: RunCell): boolean {
    return other.testId === this.testId;
  }
  toDOM(): HTMLElement {
    const box = document.createElement('span');
    box.className = 'cm-run-cell-group';
    const make = (kind: CellRun, text: string, keys: string, label: string) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = kind === 'cell' ? 'cm-run-cell is-go' : 'cm-run-cell';
      b.title = `${label} (${keys})`;
      b.setAttribute('aria-label', label);
      if (kind === 'cell' && this.testId) b.dataset.testid = this.testId;
      const t = document.createElement('span');
      t.textContent = text;
      const k = document.createElement('kbd');
      k.textContent = keys;
      b.append(t, k);
      b.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.run(kind);
      });
      return b;
    };
    box.append(
      make('cell', 'Run cell', '⌘↩', 'Run this cell'),
      make('cell-next', 'Next', '⇧↩', 'Run this cell and go to the next one'),
    );
    return box;
  }
  override ignoreEvent(): boolean {
    return true;
  }
}

/** The test id of the Run button of the cell, for a look with no run button in a toolbar. */
let runCellTestId: string | null = null;
export function setRunCellTestId(id: string | null): void {
  runCellTestId = id;
}

/** The lines of the cell around a position: from its "# %%" line to the line before the next one. */
export function cellLinesAt(doc: Text, pos: number): { first: number; last: number } | null {
  const at = doc.lineAt(pos).number;
  let first = 0;
  for (let n = at, k = 0; n >= 1 && k < 5000; n--, k++) {
    if (isCellMark(doc.line(n).text)) {
      first = n;
      break;
    }
  }
  if (first === 0) return null;
  let last = doc.lines;
  for (let n = at + 1, k = 0; n <= doc.lines && k < 5000; n++, k++) {
    if (isCellMark(doc.line(n).text)) {
      last = n - 1;
      break;
    }
  }
  return { first, last };
}

const cellLine = Decoration.line({ class: 'cm-cell-on' });
const cellFirst = Decoration.line({ class: 'cm-cell-on cm-cell-first' });
const cellLast = Decoration.line({ class: 'cm-cell-on cm-cell-last' });
const cellOnly = Decoration.line({ class: 'cm-cell-on cm-cell-first cm-cell-last' });

/**
 * The cell under the cursor as a card. With a run function (Atman), its
 * first line has the run buttons.
 */
export function currentCell(
  run: () => ((view: EditorView, kind: CellRun) => void) | null,
): Extension {
  const build = (view: EditorView): DecorationSet => {
    const doc = view.state.doc;
    const cell = cellLinesAt(doc, view.state.selection.main.head);
    if (!cell) return Decoration.none;
    const b = new RangeSetBuilder<Decoration>();
    const runner = run();
    for (let n = cell.first; n <= cell.last; n++) {
      const line = doc.line(n);
      const deco =
        cell.first === cell.last
          ? cellOnly
          : n === cell.first
            ? cellFirst
            : n === cell.last
              ? cellLast
              : cellLine;
      b.add(line.from, line.from, deco);
      if (n === cell.first && runner) {
        b.add(
          line.to,
          line.to,
          Decoration.widget({
            widget: new RunCell((kind) => runner(view, kind), runCellTestId),
            side: 1,
          }),
        );
      }
    }
    return b.finish();
  };
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = build(view);
      }
      update(u: ViewUpdate) {
        if (u.docChanged || u.selectionSet || u.focusChanged) this.decorations = build(u.view);
      }
    },
    { decorations: (v) => v.decorations },
  );
}

/** The marker of a fold: a chevron that turns. */
export function foldMarker(open: boolean): HTMLElement {
  const el = document.createElement('span');
  el.className = `cm-fold-chevron ${open ? 'is-open' : ''}`;
  el.setAttribute('aria-hidden', 'true');
  return el;
}
