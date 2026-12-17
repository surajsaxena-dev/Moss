/**
 * The parts of a cell of Zeal: its editor (CodeMirror in a shadow root, as
 * the editor of Moss), its Markdown, and its outputs.
 *
 * - The editor keeps the Jupyter keys: ⇧↩ runs and goes to the next cell, ⌘↩
 *   runs, ⌥↩ runs and adds a cell, ⎋ goes to command mode, ⌃⇧- splits the
 *   cell. ↑ on the first line and ↓ on the last line go to the cell next to it.
 * - The outputs of a notebook file are untrusted. They show through the views
 *   of the console of Moss: no script runs, HTML goes through DOMPurify, and
 *   a link opens in a new tab of the browser, never in the desktop.
 */
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { bracketMatching, indentOnInput } from '@codemirror/language';
import { Compartment, EditorState, type Extension, Prec } from '@codemirror/state';
import { drawSelection, EditorView, keymap, lineNumbers, placeholder } from '@codemirror/view';
import { Fragment, lazy, memo, Suspense, useEffect, useMemo, useRef } from 'react';
import { grammarOfLanguage } from '../extensions/grammars.ts';
import { useExtensions } from '../extensions/installed.ts';
import type { CellOutput } from '../jupyter.ts';
import { languageOf } from '../languages.ts';
import { OutputRepo, OutputView } from '../Outputs.tsx';
import { editorTheme } from '../theme.ts';
import {
  focusCell,
  moveFocus,
  type NbMode,
  runFocus,
  saveNotebook,
  setMode,
  setSource,
  splitAt,
  useNotebooks,
} from './docs.ts';
import { attachmentUrls, type NbCell, type NbOutput, streamView } from './model.ts';
import { Drawn, drawerOf } from './parts.tsx';

const MarkdownView = lazy(() => import('../../viewers/markdown/MarkdownView.tsx'));

/** An output of the file, as the console of Moss shows it. */
export function toCellOutput(o: NbOutput): CellOutput {
  switch (o.output_type) {
    case 'stream':
      return { kind: 'stream', name: o.name, text: streamView(o.text) };
    case 'execute_result':
      return {
        kind: 'data',
        data: o.data,
        count: o.execution_count,
        result: true,
        displayId: null,
      };
    case 'display_data':
      return {
        kind: 'data',
        data: o.data,
        count: null,
        result: false,
        displayId: o.displayId ?? null,
      };
    case 'error':
      return { kind: 'error', ename: o.ename, evalue: o.evalue, traceback: o.traceback };
  }
}

/**
 * The outputs of a code cell. With the repo of the notebook, the places of
 * the code of the repo in a stream or a traceback are crash links.
 */
export const CellOutputs = memo(function CellOutputs({
  outputs,
  repoId = null,
}: {
  outputs: NbOutput[];
  repoId?: string | null;
}) {
  const list = useExtensions((s) => s.list);
  if (outputs.length === 0) return null;
  return (
    <OutputRepo value={repoId}>
      <div className="rumi-zc-outputs">
        {outputs.map((o, i) => {
          const view = <OutputView out={toCellOutput(o)} />;
          const by = repoId && 'data' in o ? drawerOf(list, o.data) : null;
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: the outputs of a cell keep their order
            <Fragment key={i}>
              {repoId && by && 'data' in o ? (
                <Drawn repoId={repoId} by={by} data={o.data} metadata={o.metadata}>
                  {view}
                </Drawn>
              ) : (
                view
              )}
            </Fragment>
          );
        })}
      </div>
    </OutputRepo>
  );
});

/** A short note of the outputs of a cell, for a bead of the Lens look: "4 × 5", "plot", "3 lines". */
export function outputSummary(
  outputs: NbOutput[],
): { glyph: 'table' | 'chart' | 'format' | 'problems'; text: string } | null {
  for (const o of outputs) {
    if (o.output_type === 'error') return { glyph: 'problems', text: o.ename };
  }
  for (const o of outputs) {
    if (o.output_type === 'display_data' || o.output_type === 'execute_result') {
      if (['image/png', 'image/jpeg', 'image/svg+xml'].some((m) => m in o.data))
        return { glyph: 'chart', text: 'plot' };
      const html = o.data['text/html'];
      if (typeof html === 'string' && /<table/i.test(html)) {
        const rows = (html.match(/<tr/gi)?.length ?? 1) - 1;
        // The cells of the first row, with indexOf: a table with no end tag stays fast.
        const lower = html.toLowerCase();
        const first = lower.indexOf('<tr');
        const end = first < 0 ? -1 : lower.indexOf('</tr>', first);
        const row = first < 0 ? '' : html.slice(first, end < 0 ? first + 100_000 : end);
        const cols = (row.match(/<t[hd]/gi)?.length ?? 1) - 1;
        return { glyph: 'table', text: `${Math.max(0, rows)} × ${Math.max(1, cols)}` };
      }
    }
  }
  const text = outputs
    .map((o) =>
      o.output_type === 'stream'
        ? o.text
        : o.output_type === 'execute_result'
          ? String(o.data['text/plain'] ?? '')
          : '',
    )
    .join('');
  const lines = text.trim() ? text.trim().split('\n').length : 0;
  return lines
    ? { glyph: 'format', text: lines === 1 ? text.trim().slice(0, 28) : `${lines} lines` }
    : null;
}

/** The language of the code cells: the extension of the syntax, from a file name of that language. */
const LANG_FILE: Record<string, string> = {
  python: 'cell.py',
  r: 'cell.r',
  julia: 'cell.jl',
  javascript: 'cell.js',
  typescript: 'cell.ts',
  scala: 'cell.scala',
  sql: 'cell.sql',
  go: 'cell.go',
  rust: 'cell.rs',
  java: 'cell.java',
  kotlin: 'cell.kt',
  swift: 'cell.swift',
  c: 'cell.c',
  cpp: 'cell.cpp',
  csharp: 'cell.cs',
  fsharp: 'cell.fs',
  php: 'cell.php',
  ruby: 'cell.rb',
  lua: 'cell.lua',
  perl: 'cell.pl',
  haskell: 'cell.hs',
  elixir: 'cell.ex',
  bash: 'cell.sh',
  shellscript: 'cell.sh',
  sh: 'cell.sh',
  powershell: 'cell.ps1',
  json: 'cell.json',
  yaml: 'cell.yaml',
  toml: 'cell.toml',
  xml: 'cell.xml',
  html: 'cell.html',
  css: 'cell.css',
  markdown: 'cell.md',
};

/** The syntax of a cell: the one of Moss, or the grammar of an extension for its language. */
export function cellLanguage(type: NbCell['type'], language: string): Promise<Extension | null> {
  if (type === 'markdown') return languageOf('cell.md');
  if (type === 'raw') return Promise.resolve(null);
  // "ipython", "sagemath": the kernels of Python have many names.
  const file = LANG_FILE[language] ?? (/py|sage/.test(language) ? 'cell.py' : null);
  return file ? languageOf(file) : grammarOfLanguage(language);
}

/**
 * The editor of one cell. The text of the cell lives in the notebook; the
 * editor sends each change, and it takes a change of the notebook (a merge,
 * an undo) when its text differs.
 */
export const CellEditor = memo(function CellEditor({
  docKey,
  cell,
  focused,
  mode,
  language,
  theme,
  numbers,
  readOnly,
}: {
  docKey: string;
  cell: NbCell;
  focused: boolean;
  mode: NbMode;
  language: string;
  theme: string;
  numbers: boolean;
  readOnly: boolean;
}) {
  const host = useRef<HTMLDivElement | null>(null);
  const view = useRef<EditorView | null>(null);
  const langC = useRef(new Compartment());
  const themeC = useRef(new Compartment());
  const numbersC = useRef(new Compartment());
  const readC = useRef(new Compartment());
  const id = cell.id;

  // biome-ignore lint/correctness/useExhaustiveDependencies: the view starts once; the effects below follow the changes
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const shadow = el.shadowRoot ?? el.attachShadow({ mode: 'open' });
    const atEdge = (dir: -1 | 1) => (v: EditorView) => {
      const sel = v.state.selection.main;
      const line = v.state.doc.lineAt(sel.head);
      const edge = dir < 0 ? line.number === 1 : line.number === v.state.doc.lines;
      if (!sel.empty || !edge) return false;
      moveFocus(docKey, dir);
      setMode(docKey, 'edit');
      return true;
    };
    const run = (then: 'stay' | 'next' | 'insert') => () => {
      void runFocus(docKey, then);
      return true;
    };
    const keys = Prec.highest(
      keymap.of([
        { key: 'Shift-Enter', run: run('next') },
        { key: 'Mod-Enter', run: run('stay') },
        { key: 'Alt-Enter', run: run('insert') },
        {
          key: 'Escape',
          run: (v) => {
            setMode(docKey, 'command');
            (v.dom.getRootNode() as ShadowRoot).host?.closest<HTMLElement>('[data-cell]')?.focus();
            return true;
          },
        },
        {
          key: 'Ctrl-Shift--',
          run: (v) => {
            splitAt(docKey, id, v.state.selection.main.head);
            return true;
          },
        },
        {
          key: 'Mod-s',
          run: () => {
            void saveNotebook(docKey);
            return true;
          },
        },
        { key: 'ArrowUp', run: atEdge(-1) },
        { key: 'ArrowDown', run: atEdge(1) },
      ]),
    );
    const v = new EditorView({
      root: shadow,
      parent: shadow,
      state: EditorState.create({
        doc: cell.source,
        extensions: [
          keys,
          history(),
          drawSelection(),
          indentOnInput(),
          bracketMatching(),
          keymap.of([indentWithTab, ...historyKeymap, ...defaultKeymap]),
          EditorView.lineWrapping,
          placeholder(cell.type === 'markdown' ? 'Text in Markdown' : 'Code'),
          langC.current.of([]),
          themeC.current.of(editorTheme(theme)),
          // The well of the look shows through: the editor of a cell has no fill of its own.
          Prec.highest(
            EditorView.theme({
              '&': { backgroundColor: 'transparent' },
              '.cm-gutters': { backgroundColor: 'transparent' },
              '.cm-content': { padding: '2px 0' },
            }),
          ),
          numbersC.current.of(numbers ? lineNumbers() : []),
          readC.current.of(EditorState.readOnly.of(readOnly)),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) setSource(docKey, id, u.state.doc.toString());
            if (u.focusChanged && u.view.hasFocus) {
              const d = useNotebooks.getState().docs[docKey];
              if (d && (d.focus !== id || d.mode !== 'edit')) focusCell(docKey, id, 'edit');
            }
          }),
        ],
      }),
    });
    view.current = v;
    return () => {
      v.destroy();
      view.current = null;
    };
  }, [docKey, id]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new view needs its syntax too
  useEffect(() => {
    let live = true;
    void cellLanguage(cell.type, language).then((ext) => {
      if (live) view.current?.dispatch({ effects: langC.current.reconfigure(ext ?? []) });
    });
    return () => {
      live = false;
    };
  }, [docKey, id, cell.type, language]);

  // A change of the notebook that the editor did not make (a merge, an undo, a paste).
  useEffect(() => {
    const v = view.current;
    if (v && v.state.doc.toString() !== cell.source)
      v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: cell.source } });
  }, [cell.source]);

  useEffect(() => {
    view.current?.dispatch({ effects: themeC.current.reconfigure(editorTheme(theme)) });
  }, [theme]);
  useEffect(() => {
    view.current?.dispatch({ effects: numbersC.current.reconfigure(numbers ? lineNumbers() : []) });
  }, [numbers]);
  useEffect(() => {
    view.current?.dispatch({
      effects: readC.current.reconfigure(EditorState.readOnly.of(readOnly)),
    });
  }, [readOnly]);

  // Edit mode on this cell takes the focus.
  useEffect(() => {
    const v = view.current;
    if (focused && mode === 'edit' && v && !v.hasFocus) v.focus();
  }, [focused, mode]);

  return <div ref={host} className="rumi-zc-editor" data-testid="zeal-cell-editor" />;
});

/** The text of a Markdown cell: its rendered page, or its editor in edit mode. */
export function MarkdownCell({
  docKey,
  cell,
  focused,
  mode,
  theme,
  repoId,
  path,
  readOnly,
}: {
  docKey: string;
  cell: NbCell;
  focused: boolean;
  mode: NbMode;
  theme: string;
  repoId: string;
  path: string;
  readOnly: boolean;
}) {
  const editing = focused && mode === 'edit';
  const attachments = useMemo(() => attachmentUrls(cell), [cell]);
  if (editing || cell.source.trim() === '') {
    return (
      <CellEditor
        docKey={docKey}
        cell={cell}
        focused={focused}
        mode={editing ? 'edit' : 'command'}
        language="markdown"
        theme={theme}
        numbers={false}
        readOnly={readOnly}
      />
    );
  }
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a double-click edits the text, as in Jupyter; Enter does too
    <div className="rumi-zc-md" onDoubleClick={() => focusCell(docKey, cell.id, 'edit')}>
      <Suspense fallback={<pre className="rumi-zc-md-raw">{cell.source}</pre>}>
        <MarkdownView text={cell.source} repoId={repoId} path={path} attachments={attachments} />
      </Suspense>
    </div>
  );
}

/** The headings of the Markdown cells, for the contents of the Folio look. */
export function headingsOf(
  cells: readonly NbCell[],
): Array<{ id: string; text: string; level: number }> {
  const out: Array<{ id: string; text: string; level: number }> = [];
  for (const c of cells) {
    if (c.type !== 'markdown') continue;
    for (const line of c.source.split('\n')) {
      const m = /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(line);
      if (m)
        out.push({
          id: c.id,
          text: (m[2] ?? '').replace(/[*_`]/g, ''),
          level: (m[1] ?? '#').length,
        });
    }
  }
  return out.slice(0, 60);
}
