/**
 * Signature help: the parameters of the function that you call. It opens when
 * you type "(" or "," in a file that a language server has open (or with
 * ⇧⌘Space, or ⌘P in the Java IDE), and shows the signature above the caret
 * with the parameter at the caret in bold. It follows the caret while you
 * type, and goes away at the end of the call or with Esc.
 *
 * The page builds the tooltip with DOM calls and text, never with HTML from a
 * server.
 */
import { type Extension, StateEffect, StateField } from '@codemirror/state';
import {
  EditorView,
  keymap,
  showTooltip,
  type Tooltip,
  ViewPlugin,
  type ViewUpdate,
} from '@codemirror/view';
import { docNode } from './assist.ts';
import { positionOf } from './convert.ts';
import { isOpenInServer, lspRequest } from './lsp.ts';
import { type SignatureView, signatureParts, signatureView } from './lspedit.ts';

interface Shown {
  view: SignatureView;
  /** The place of the tooltip in the document. */
  pos: number;
}

const setSignature = StateEffect.define<Shown | null>();

function tooltipDom(view: SignatureView): HTMLElement {
  const box = document.createElement('div');
  box.className = 'rumi-sig';
  box.dataset.testid = 'signature';
  const label = document.createElement('div');
  label.className = 'rumi-sig-label';
  for (const part of signatureParts(view)) {
    const el = document.createElement(part.active ? 'b' : 'span');
    el.textContent = part.text;
    label.appendChild(el);
  }
  box.appendChild(label);
  if (view.count > 1) {
    const count = document.createElement('span');
    count.className = 'rumi-sig-count';
    count.textContent = `${view.index + 1}/${view.count}`;
    label.appendChild(count);
  }
  const about = view.paramDoc ?? view.doc;
  if (about) box.appendChild(docNode(about));
  return box;
}

const signatureField = StateField.define<Shown | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setSignature)) return e.value;
    if (value && tr.docChanged) return { ...value, pos: tr.changes.mapPos(value.pos) };
    return value;
  },
  provide: (field) =>
    showTooltip.compute([field], (state): Tooltip | null => {
      const shown = state.field(field);
      if (!shown) return null;
      return {
        pos: Math.min(shown.pos, state.doc.length),
        above: true,
        strictSide: true,
        create: () => ({ dom: tooltipDom(shown.view) }),
      };
    }),
});

class SignaturePlugin {
  armed = false;
  private timer: number | undefined;
  private seq = 0;
  private readonly view: EditorView;
  private readonly repoId: string;
  private readonly path: string;
  private readonly flush: () => void;

  constructor(view: EditorView, repoId: string, path: string, flush: () => void) {
    this.view = view;
    this.repoId = repoId;
    this.path = path;
    this.flush = flush;
  }

  update(u: ViewUpdate): void {
    if (u.docChanged) {
      for (const tr of u.transactions) {
        if (!tr.isUserEvent('input.type')) continue;
        tr.changes.iterChanges((_fa, _ta, _fb, _tb, inserted) => {
          // A "(" can come with its ")" (closing brackets), so the text starts with it.
          const text = inserted.toString();
          if (text.startsWith('(') || text === ',') this.armed = true;
        });
      }
    }
    if (this.armed && (u.docChanged || u.selectionSet)) this.schedule();
  }

  schedule(): void {
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.fetch(), 120);
  }

  trigger(): void {
    this.armed = true;
    void this.fetch();
  }

  hide(): void {
    this.armed = false;
    this.seq++;
    window.clearTimeout(this.timer);
    if (this.view.state.field(signatureField, false))
      this.view.dispatch({ effects: setSignature.of(null) });
  }

  private async fetch(): Promise<void> {
    if (!isOpenInServer(this.repoId, this.path)) return;
    const seq = ++this.seq;
    const doc = this.view.state.doc;
    const head = this.view.state.selection.main.head;
    this.flush();
    let help: unknown = null;
    try {
      help = await lspRequest<unknown>(this.repoId, this.path, 'textDocument/signatureHelp', {
        position: positionOf(doc, head),
      });
    } catch {
      help = null;
    }
    // A newer request or a closed view wins.
    if (seq !== this.seq || !this.view.dom.isConnected) return;
    const sig = signatureView(help);
    if (!sig) {
      this.armed = false;
      if (this.view.state.field(signatureField, false))
        this.view.dispatch({ effects: setSignature.of(null) });
      return;
    }
    this.view.dispatch({ effects: setSignature.of({ view: sig, pos: head }) });
  }

  destroy(): void {
    window.clearTimeout(this.timer);
    this.seq++;
  }
}

/** The plugin of a view, to open or close its signature help by hand. */
const plugins = new WeakMap<EditorView, SignaturePlugin>();

/** Open the signature help at the caret. */
export function showSignature(view: EditorView): boolean {
  const p = plugins.get(view);
  if (!p) return false;
  p.trigger();
  return true;
}

/** Signature help for a file that a language server has open. */
export function signatureHelp(repoId: string, path: string, flush: () => void): Extension {
  return [
    signatureField,
    ViewPlugin.define((view) => {
      const p = new SignaturePlugin(view, repoId, path, flush);
      plugins.set(view, p);
      return p;
    }),
    keymap.of([
      {
        key: 'Escape',
        run: (view) => {
          if (!view.state.field(signatureField, false)) return false;
          plugins.get(view)?.hide();
          return true;
        },
      },
    ]),
    EditorView.domEventHandlers({
      // A click in the text moves the caret far away: the old signature goes.
      mousedown: (_e, view) => {
        plugins.get(view)?.hide();
        return false;
      },
    }),
  ];
}
