/**
 * Typing over a selection without an inline style.
 *
 * When you type over selected text, Chrome edits the DOM itself and tries to
 * keep the style of the old text with an inline style attribute. The CSP of
 * the desktop blocks that attribute, and Chrome reports a violation. Here
 * the editor makes the change itself, so no style attribute comes. The input
 * handlers of the editor (for example the closing of brackets) still run.
 * An input method (a composition) keeps its normal way.
 */
import { EditorView } from '@codemirror/view';

export const replaceSelectionInput = EditorView.domEventHandlers({
  beforeinput(e, view) {
    if (e.inputType !== 'insertText' || !e.data || view.composing || view.state.readOnly)
      return false;
    if (view.state.selection.ranges.every((r) => r.empty)) return false;
    e.preventDefault();
    const text = e.data;
    const main = view.state.selection.main;
    const make = () =>
      view.state.update(view.state.replaceSelection(text), {
        scrollIntoView: true,
        userEvent: 'input.type',
      });
    const handled = view.state
      .facet(EditorView.inputHandler)
      .some((h) => h(view, main.from, main.to, text, make));
    if (!handled) view.dispatch(make());
    return true;
  },
});
