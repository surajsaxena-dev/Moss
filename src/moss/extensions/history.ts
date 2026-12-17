/**
 * The last texts of an editor, each with what changed since. An extension answers for the text that it
 * had: with this, its places and its edits fit the text of now, also when you typed in between.
 */
import {
  type ChangeDesc,
  ChangeSet,
  type EditorState,
  StateField,
  type Text,
} from '@codemirror/state';
import { changesOf, type TextEdit } from '../convert.ts';

const MOST = 60;

interface Before {
  doc: Text;
  since: ChangeDesc;
}

/** The texts of the last changes, each with what changed since. */
export const history = StateField.define<readonly Before[]>({
  create: () => [],
  update(list, tr) {
    if (!tr.docChanged) return list;
    const now = tr.changes.desc;
    return [
      ...list.slice(1 - MOST).map((b) => ({ doc: b.doc, since: b.since.composeDesc(now) })),
      { doc: tr.startState.doc, since: now },
    ];
  },
});

/** What changed since a text, or null when the state does not know that text any more. */
export function changedSince(state: EditorState, doc: Text | null): ChangeDesc | null {
  if (!doc || state.doc === doc || state.doc.eq(doc)) return ChangeSet.empty(state.doc.length).desc;
  return state.field(history, false)?.findLast((b) => b.doc === doc)?.since ?? null;
}

/** Edits for a text that an extension had, as changes of the text of now. Null: it is too old. */
export function rebased(
  state: EditorState,
  doc: Text | null,
  edits: readonly TextEdit[],
): ChangeSet | null {
  const since = changedSince(state, doc);
  if (!since) return null;
  const from = doc ?? state.doc;
  return ChangeSet.of(changesOf(from, edits), from.length).map(since);
}
