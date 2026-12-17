/**
 * A small code editor for one text: the input of the console of Atman. It is
 * CodeMirror in a shadow root, as the editor of Moss is: there, CodeMirror
 * puts its styles in a constructable style sheet, which the CSP of the app
 * allows.
 */
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { bracketMatching, indentOnInput, indentUnit } from '@codemirror/language';
import { Compartment, EditorState, type Extension } from '@codemirror/state';
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  type KeyBinding,
  keymap,
  lineNumbers,
  placeholder as placeholderExt,
} from '@codemirror/view';
import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import { replaceSelectionInput } from '../moss/input.ts';
import { editorTheme } from '../moss/theme.ts';
import { useThemeStore } from '../theme.ts';

export interface CodeBoxHandle {
  focus(): void;
  value(): string;
  setValue(text: string): void;
  /** The selected text, or "" when nothing is selected. */
  selection(): string;
  view(): EditorView | null;
}

export interface CodeBoxProps {
  initial?: string;
  /** The syntax: an extension, or a promise of one (languages load late). */
  language?: Extension | Promise<Extension | null> | null;
  /** Keys that come before the default keys, for example Command-Enter to run. */
  keys?: readonly KeyBinding[];
  onChange?: (text: string) => void;
  placeholder?: string;
  /** No line numbers, as for the input line of a console. */
  minimal?: boolean;
  /** A text to read and to copy only. */
  readOnly?: boolean;
  label: string;
  testId?: string;
  className?: string;
  /** The id of a theme of an IDE of Moss (themes.ts). Without it, the editor follows the theme of the desktop. */
  ideTheme?: string;
}

export const CodeBox = forwardRef<CodeBoxHandle, CodeBoxProps>(function CodeBox(props, ref) {
  const box = useRef<HTMLDivElement | null>(null);
  const view = useRef<EditorView | null>(null);
  const change = useRef(props.onChange);
  change.current = props.onChange;
  const keys = useRef(props.keys ?? []);
  keys.current = props.keys ?? [];
  const languageC = useRef(new Compartment());
  const ideTheme = useRef(props.ideTheme);
  ideTheme.current = props.ideTheme;
  const themeC = useRef(new Compartment());

  useImperativeHandle(ref, () => ({
    focus: () => view.current?.focus(),
    value: () => view.current?.state.doc.toString() ?? '',
    setValue: (text) => {
      const v = view.current;
      if (!v) return;
      v.dispatch({
        changes: { from: 0, to: v.state.doc.length, insert: text },
        selection: { anchor: text.length },
      });
    },
    selection: () => {
      const v = view.current;
      if (!v) return '';
      const r = v.state.selection.main;
      return v.state.sliceDoc(r.from, r.to);
    },
    view: () => view.current,
  }));

  // biome-ignore lint/correctness/useExhaustiveDependencies: the editor is made once; the keys and the handler stay current through refs
  useEffect(() => {
    if (!box.current) return;
    const shadow = box.current.shadowRoot ?? box.current.attachShadow({ mode: 'open' });
    const state = EditorState.create({
      doc: props.initial ?? '',
      extensions: [
        props.minimal ? [] : lineNumbers(),
        history(),
        drawSelection(),
        indentOnInput(),
        indentUnit.of('    '),
        bracketMatching(),
        props.minimal ? [] : highlightActiveLine(),
        EditorView.lineWrapping,
        replaceSelectionInput,
        props.readOnly ? EditorState.readOnly.of(true) : [],
        props.placeholder ? placeholderExt(props.placeholder) : [],
        // The keys of the caller go first. They read the ref, so they can change.
        keymap.of([
          {
            any: (v, e) => {
              for (const k of keys.current) {
                if (matches(k, e) && k.run?.(v)) {
                  e.preventDefault();
                  return true;
                }
              }
              return false;
            },
          },
        ]),
        keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
        languageC.current.of([]),
        themeC.current.of(editorTheme(ideTheme.current ?? useThemeStore.getState().theme)),
        EditorView.contentAttributes.of({ 'aria-label': props.label }),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) change.current?.(u.state.doc.toString());
        }),
      ],
    });
    const v = new EditorView({ state, root: shadow, parent: shadow });
    view.current = v;
    const unsub = useThemeStore.subscribe((s, before) => {
      if (s.theme !== before.theme && !ideTheme.current)
        v.dispatch({ effects: themeC.current.reconfigure(editorTheme(s.theme)) });
    });
    return () => {
      unsub();
      v.destroy();
      view.current = null;
    };
  }, []);

  useEffect(() => {
    if (props.ideTheme && view.current)
      view.current.dispatch({ effects: themeC.current.reconfigure(editorTheme(props.ideTheme)) });
  }, [props.ideTheme]);

  useEffect(() => {
    let live = true;
    void Promise.resolve(props.language ?? null).then((lang) => {
      if (live && lang && view.current) {
        view.current.dispatch({ effects: languageC.current.reconfigure(lang) });
      }
    });
    return () => {
      live = false;
    };
  }, [props.language]);

  return (
    <div
      ref={box}
      className={`rumi-codebox ${props.minimal ? 'is-minimal' : ''} ${props.className ?? ''}`}
      data-testid={props.testId}
    />
  );
});

/** True when a key event matches a CodeMirror key name such as "Mod-Enter" or "Shift-Enter". */
function matches(k: KeyBinding, e: KeyboardEvent): boolean {
  const name = (navigator.platform.startsWith('Mac') ? k.mac : undefined) ?? k.key;
  if (!name) return false;
  const parts = name.split('-');
  const key = parts.pop() as string;
  const want = new Set(parts.map((p) => p.toLowerCase()));
  const mac = navigator.platform.startsWith('Mac');
  const mod = want.has('mod');
  const meta = want.has('cmd') || want.has('meta') || (mod && mac);
  const ctrl = want.has('ctrl') || (mod && !mac);
  if (e.metaKey !== meta || e.ctrlKey !== ctrl) return false;
  if (e.shiftKey !== want.has('shift') || e.altKey !== want.has('alt')) return false;
  return e.key.toLowerCase() === key.toLowerCase() || (key === 'Space' && e.key === ' ');
}
