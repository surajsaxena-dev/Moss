/**
 * A line over each cell of a script ("# %%"), as Spyder draws it. The run
 * keys of the Atman layout run the cell under the cursor.
 */
import { RangeSetBuilder } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  type EditorView,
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
  { decorations: (v) => v.decorations },
);
