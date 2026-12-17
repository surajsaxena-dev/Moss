/**
 * The help of the language servers in the editor: completion, hover, go to
 * definition and format. Without a server, go to definition searches the
 * repo for a definition of the name.
 *
 * The page builds each tooltip with DOM calls and text, never with HTML from
 * a server.
 */
import {
  type Completion,
  type CompletionContext,
  type CompletionSource,
  snippet,
} from '@codemirror/autocomplete';
import { indentUnit } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';
import { type EditorView, hoverTooltip, type Tooltip } from '@codemirror/view';
import { kernel } from '@engine';
import {
  changesOf,
  completionType,
  hoverText,
  markdownParts,
  offsetOf,
  type Place,
  placesOf,
  positionOf,
  type Range,
  type TextEdit,
} from './convert.ts';
import { rebased } from './extensions/history.ts';
import { canOf, hostAsk, hostCan, hostFlush, hostReady } from './extensions/host.ts';
import { templateOf } from './extensions/snippet.ts';
import { hasServer, isOpenInServer, lspRequest } from './lsp.ts';

interface LspCompletionItem {
  label: string;
  kind?: number;
  detail?: string;
  labelDetails?: { detail?: string; description?: string };
  documentation?: unknown;
  insertText?: string;
  /** 2: the text is a snippet. */
  insertTextFormat?: number;
  sortText?: string;
  textEdit?: { range?: Range; insert?: Range; replace?: Range; newText: string };
  additionalTextEdits?: TextEdit[];
  preselect?: boolean;
  data?: unknown;
  /** What an extension does after its item went in, for example the next list. */
  command?: { command: string; arguments?: string[] };
  /** True for an item of an extension (extensions/join.ts). */
  ext?: boolean;
}

/** An item of an extension is in the text: its import and what follows come after it. */
async function follow(
  repoId: string,
  path: string,
  item: LspCompletionItem,
  view: EditorView,
  before: EditorView['state']['doc'],
): Promise<void> {
  let full = item;
  if ((item.data as { resolve?: boolean } | undefined)?.resolve && !item.additionalTextEdits) {
    full =
      (await lspRequest<LspCompletionItem>(repoId, path, 'completionItem/resolve', {
        item: item as unknown as Record<string, unknown>,
      }).catch(() => null)) ?? item;
    const more = full.additionalTextEdits ?? [];
    const changes = more.length ? rebased(view.state, before, more) : null;
    if (changes) view.dispatch({ changes, userEvent: 'input.complete' });
  }
  const key = full.command?.arguments?.[0];
  if (!key) return;
  hostFlush(repoId, path);
  await hostAsk(repoId, 'moss/accept', { key }, 900_000).catch(() => null);
}

/** A small block of text for a tooltip or a completion info. */
export function docNode(text: string): HTMLElement {
  const box = document.createElement('div');
  box.className = 'rumi-lsp-doc';
  for (const part of markdownParts(text)) {
    const el = document.createElement(part.code ? 'pre' : 'p');
    el.textContent = part.text;
    box.appendChild(el);
  }
  return box;
}

function toCompletion(repoId: string, path: string, item: LspCompletionItem): Completion {
  const detail = item.detail ?? item.labelDetails?.detail ?? item.labelDetails?.description;
  return {
    label: item.label,
    ...(detail ? { detail: detail.slice(0, 120) } : {}),
    type: completionType(item.kind),
    ...(item.preselect ? { boost: 5 } : {}),
    ...(item.ext && item.sortText ? { sortText: item.sortText } : {}),
    info: async () => {
      let doc = item.documentation;
      if (!doc && item.data !== undefined) {
        const r = await lspRequest<LspCompletionItem>(repoId, path, 'completionItem/resolve', {
          item: item as unknown as Record<string, unknown>,
        }).catch(() => null);
        doc = r?.documentation ?? (r?.detail ? { kind: 'plaintext', value: r.detail } : null);
      }
      const text = hoverText(doc);
      return text ? docNode(text) : null;
    },
    apply: (view: EditorView, _c: Completion, from: number, to: number) => {
      const doc = view.state.doc;
      const te = item.textEdit;
      let insert = item.insertText ?? item.label;
      let start = from;
      let end = to;
      if (te) {
        insert = te.newText;
        const range = te.range ?? te.replace ?? te.insert;
        if (range) {
          start = Math.min(offsetOf(doc, range.start), from);
          end = Math.max(to, view.state.selection.main.head);
        }
      }
      // More edits, for example an import at the top of the file.
      const extra = item.additionalTextEdits ? changesOf(doc, item.additionalTextEdits) : [];
      if (item.insertTextFormat === 2) {
        const selected = view.state.sliceDoc(
          view.state.selection.main.from,
          view.state.selection.main.to,
        );
        const move = view.state.changes(extra.filter((c) => c.to <= start || c.from >= end));
        if (!move.empty) view.dispatch({ changes: move, userEvent: 'input.complete' });
        snippet(templateOf(insert, { path, selected }))(
          view,
          null,
          move.mapPos(start, 1),
          move.mapPos(end, 1),
        );
        if (item.ext) void follow(repoId, path, item, view, doc);
        return;
      }
      const changes = view.state.changes([
        ...extra.filter((c) => c.to <= start || c.from >= end),
        { from: start, to: end, insert },
      ]);
      view.dispatch({
        changes,
        selection: { anchor: changes.mapPos(end, 1) },
        userEvent: 'input.complete',
      });
      if (item.ext) void follow(repoId, path, item, view, doc);
    },
  };
}

const TRIGGERS = new Set(['.', ':', '>', '/', '"', "'", '@', '<', '#']);

/** Completions from the language server of a file. */
export function lspCompletion(repoId: string, path: string, flush: () => void): CompletionSource {
  return async (ctx: CompletionContext) => {
    if (!isOpenInServer(repoId, path)) return null;
    const word = ctx.matchBefore(/[\w$]+/);
    const before = ctx.state.sliceDoc(Math.max(0, ctx.pos - 1), ctx.pos);
    const trigger =
      !word &&
      (TRIGGERS.has(before) || canOf(repoId, path)?.completionTriggers?.includes(before) === true);
    if (!ctx.explicit && !word && !trigger) return null;
    flush();
    const r = await lspRequest<LspCompletionItem[] | { items: LspCompletionItem[] }>(
      repoId,
      path,
      'textDocument/completion',
      {
        position: positionOf(ctx.state.doc, ctx.pos),
        context: trigger ? { triggerKind: 2, triggerCharacter: before } : { triggerKind: 1 },
      },
    ).catch(() => null);
    if (!r || ctx.aborted) return null;
    const items = Array.isArray(r) ? r : (r.items ?? []);
    return {
      from: word?.from ?? ctx.pos,
      options: items.slice(0, 400).map((i) => toCompletion(repoId, path, i)),
      validFor: /^[\w$]*$/,
    };
  };
}

/** Hover help from the language server of a file. */
export function lspHover(repoId: string, path: string, flush: () => void) {
  return hoverTooltip(
    async (view, pos): Promise<Tooltip | null> => {
      if (!isOpenInServer(repoId, path)) return null;
      flush();
      const r = await lspRequest<{ contents?: unknown; range?: Range }>(
        repoId,
        path,
        'textDocument/hover',
        {
          position: positionOf(view.state.doc, pos),
        },
      ).catch(() => null);
      const text = hoverText(r?.contents);
      if (!text) return null;
      const doc = view.state.doc;
      const from = r?.range ? offsetOf(doc, r.range.start) : pos;
      const to = r?.range ? offsetOf(doc, r.range.end) : pos;
      return { pos: from, end: to, above: true, create: () => ({ dom: docNode(text) }) };
    },
    { hoverTime: 350 },
  );
}

/** The format edits of the language server for a whole file, or null with no server. */
export async function lspFormatEdits(
  repoId: string,
  path: string,
  state: EditorState,
  flush: () => void,
): Promise<TextEdit[] | null> {
  if (!hostCan(repoId, path, 'formatter')) await hostReady(repoId);
  if (!hasServer(repoId, path) && !hostCan(repoId, path, 'formatter')) return null;
  flush();
  const unit = state.facet(indentUnit);
  const edits = await lspRequest<TextEdit[]>(repoId, path, 'textDocument/formatting', {
    options: unit.startsWith('\t')
      ? { tabSize: state.tabSize, insertSpaces: false }
      : { tabSize: unit.length, insertSpaces: true },
  });
  return edits ?? [];
}

/** A definition with no language server: a search of the repo for "function name", "class name" and the like. */
async function searchDefinition(repoId: string, name: string): Promise<Place | null> {
  if (!/^[A-Za-z_$][\w$]{1,80}$/.test(name)) return null;
  const query = `\\b(function|class|def|fn|func|const|let|var|type|interface|struct|enum|protocol|trait|impl|module)\\s+${name.replace(/\$/g, '\\$')}\\b`;
  const r = await kernel.call<{ hits: Array<{ path: string; line: number; column: number }> }>(
    'fs.search',
    { repoId, query, regex: true, caseSensitive: true, maxHits: 5 },
    40_000,
  );
  const hit = r.hits[0];
  return hit
    ? { path: hit.path, external: null, line: hit.line - 1, character: Math.max(0, hit.column - 1) }
    : null;
}

/** The definition of the name at a place: from the language server, or from a search. */
export async function lspDefinition(
  repoId: string,
  path: string,
  state: EditorState,
  pos: number,
  flush: () => void,
): Promise<Place | null> {
  if (isOpenInServer(repoId, path)) {
    flush();
    const r = await lspRequest<unknown>(repoId, path, 'textDocument/definition', {
      position: positionOf(state.doc, pos),
    });
    const places = placesOf(r);
    const first = places.find((p) => p.path) ?? places[0];
    if (first) return first;
  }
  const word = state.wordAt(pos);
  return word ? searchDefinition(repoId, state.sliceDoc(word.from, word.to)) : null;
}
