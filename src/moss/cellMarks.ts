/**
 * A line over each cell of a script ("# %%"), as Spyder draws it. The run
 * keys of the Atman layout run the cell under the cursor.
 *
 * In Threadwork (an editor inside an element with data-tw-cells), the cells
 * get the finish of the look: a small square in the hue in the gutter of each
 * cell, a quiet line over each cell across the gutter and the code, and the
 * line of the caret in the soft hue. The card and the run buttons of the cell
 * under the cursor do not show there: the run control of the layout has them.
 * The colors are custom properties of the layout (--hue, --hue-soft,
 * --tw-cell-line): they go into the shadow root of the editor by inheritance.
 */
import {
  Prec,
  type Range,
  RangeSet,
  RangeSetBuilder,
  StateField,
  type Text,
} from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  GutterMarker,
  gutter,
  ViewPlugin,
  type ViewUpdate,
} from '@codemirror/view';
import { isCellMark } from './cells.ts';

const mark = Decoration.line({ class: 'cm-cellMark' });

function build(view: EditorView): DecorationSet {
  const b = new RangeSetBuilder<Decoration>();
  for (const { from, to } of view.visibleRanges) {
    for (let pos = from; pos <= to; ) {
      const line = view.state.doc.lineAt(pos);
      if (isCellMark(line.text)) b.add(line.from, line.from, mark);
      pos = line.to + 1;
    }
  }
  return b.finish();
}

/** True when the editor shows in a Threadwork layout of cells: its host is inside [data-tw-cells]. */
function inThreadCells(view: EditorView): boolean {
  const root = view.dom.getRootNode() as ShadowRoot | Document;
  const host = (root as ShadowRoot).host ?? view.dom;
  return host.closest?.('[data-tw-cells]') != null;
}

/** The square of a cell in the gutter. Its line over the cell goes across the gutter (CSS). */
class CellSquare extends GutterMarker {
  override toDOM(): Node {
    const el = document.createElement('span');
    el.className = 'cm-tw-cell';
    return el;
  }
}

const square = new CellSquare();

/** The squares of the cells between two places of a text. */
function squaresIn(doc: Text, from: number, to: number): Range<GutterMarker>[] {
  const out: Range<GutterMarker>[] = [];
  for (let pos = from; pos <= to && pos <= doc.length; ) {
    const line = doc.lineAt(pos);
    if (isCellMark(line.text)) out.push(square.range(line.from));
    pos = line.to + 1;
  }
  return out;
}

/** The squares of all cells of the text. A change looks again only at the lines that it touched. */
const cellSquares = StateField.define<RangeSet<GutterMarker>>({
  create: (state) => RangeSet.of(squaresIn(state.doc, 0, state.doc.length)),
  update(set, tr) {
    if (!tr.docChanged) return set;
    let out = set.map(tr.changes);
    tr.changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
      const doc = tr.state.doc;
      const from = doc.lineAt(fromB).from;
      const to = doc.lineAt(Math.min(toB, doc.length)).to;
      out = out.update({
        filter: () => false,
        filterFrom: from,
        filterTo: to,
        add: squaresIn(doc, from, to),
      });
    });
    return out;
  },
});

/** The finish of Threadwork. The rules act only under the class cm-tw-cells. */
const threadFinish = EditorView.baseTheme({
  '&.cm-tw-cells .cm-tw-cellGutter': { overflow: 'visible' },
  '&.cm-tw-cells .cm-tw-cellGutter .cm-gutterElement': {
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    padding: '0 3px 0 10px',
  },
  // The numbers come a little closer: the squares of the cells stand before them.
  '&.cm-tw-cells .cm-gutters .cm-lineNumbers .cm-gutterElement': { padding: '0 6px 0 8px' },
  '.cm-tw-cell': {
    display: 'block',
    width: '6px',
    height: '6px',
    borderRadius: '2px',
    backgroundColor: 'var(--hue, currentColor)',
  },
  // The line over the cell, across the gutter. The line of the code goes on from it (cm-cellMark).
  '.cm-tw-cell::after': {
    content: '""',
    position: 'absolute',
    top: '0',
    left: '0',
    width: '240px',
    height: '1px',
    backgroundColor: 'var(--tw-cell-line, transparent)',
    pointerEvents: 'none',
  },
  '&.cm-tw-cells .cm-cellMark': {
    borderTopColor: 'var(--tw-cell-line, transparent)',
    fontWeight: 'inherit',
  },
  // No card for the cell under the cursor (its first line can be the line of the caret too).
  '&.cm-tw-cells .cm-cell-on': { backgroundColor: 'transparent', borderRadius: '0' },
  '&.cm-tw-cells .cm-run-cell-group': { display: 'none' },
  '&.cm-tw-cells .cm-line.cm-activeLine': {
    backgroundColor: 'var(--hue-soft, transparent)',
    boxShadow: 'none',
  },
  '&.cm-tw-cells .cm-activeLineGutter': {
    backgroundColor: 'var(--hue-soft, transparent)',
    color: 'var(--hue, inherit)',
  },
});

export const cellMarks = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = build(view);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged) this.decorations = build(u.view);
    }
  },
  {
    decorations: (v) => v.decorations,
    // The finish of Threadwork, for the editors in a Threadwork layout of cells only.
    provide: () => [
      cellSquares,
      // The first gutter, at the left edge, as the marks of the cells start each line.
      Prec.highest(
        gutter({
          class: 'cm-tw-cellGutter',
          markers: (view) => (inThreadCells(view) ? view.state.field(cellSquares) : RangeSet.empty),
        }),
      ),
      EditorView.editorAttributes.of((view) =>
        inThreadCells(view) ? { class: 'cm-tw-cells' } : null,
      ),
      threadFinish,
    ],
  },
);
