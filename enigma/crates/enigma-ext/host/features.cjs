// The language features of the extensions: what they register, and the answers to Moss in the form of
// the Language Server Protocol, as a language server gives them.
'use strict';

const { CancellationTokenSource, Disposable, EventEmitter, Position, Range, Uri, globFits } = require('./base.cjs');
const T = require('./types.cjs');

/** How well a document fits a selector: 0 is not at all, 10 is its language. */
function score(selector, doc, root) {
  if (Array.isArray(selector)) return Math.max(0, ...selector.map((s) => score(s, doc, root)));
  if (typeof selector === 'string') return selector === '*' ? 5 : selector === doc.languageId ? 10 : 0;
  if (!selector) return 0;
  let best = 0;
  if (selector.notebookType) {
    if (selector.notebookType === doc.notebook?.notebookType) best = 10;
    else if (selector.notebookType === '*' && doc.notebook) best = 5;
    else return 0;
  }
  if (selector.scheme) {
    if (selector.scheme === doc.uri.scheme) best = 10;
    else if (selector.scheme === '*') best = 5;
    else return 0;
  }
  if (selector.language) {
    if (selector.language === doc.languageId) best = 10;
    else if (selector.language === '*') best = Math.max(best, 5);
    else return 0;
  }
  if (selector.pattern) {
    if (!globFits(selector.pattern, doc.uri.fsPath, root)) return 0;
    best = 10;
  }
  return best;
}

// ---- To the protocol ------------------------------------------------------------------------------------

const at = (p) => ({ line: p.line, character: p.character });
const span = (r) => ({ start: at(r.start), end: at(r.end) });
const address = (u) => (typeof u === 'string' ? u : Uri.isUri(u) ? u.toString() : String(u));
const edit = (e) => ({ range: span(e.range), newText: e.newText ?? e.snippet?.value ?? '' });
const command = (c) => (c ? { title: c.title ?? '', command: c.command ?? '', tooltip: c.tooltip } : undefined);

/** A text that is Markdown, a plain text, or a piece of code, as Markdown. */
function words(x) {
  if (x === undefined || x === null) return '';
  if (typeof x === 'string') return x;
  if (Array.isArray(x)) return x.map(words).filter(Boolean).join('\n\n');
  if (typeof x.language === 'string') return `\`\`\`${x.language}\n${x.value}\n\`\`\``;
  return String(x.value ?? '');
}
/** Links that run a command, and the names of icons, have no meaning in Moss. */
const clean = (md) => words(md).replace(/\[([^\]]*)\]\(command:[^)]*\)/g, '$1').replace(/\$\(([a-z0-9-]+)(?:~[a-z]+)?\)\s?/g, '');
const markup = (x) => (x === undefined || x === null ? undefined : { kind: 'markdown', value: clean(x) });

function places(result) {
  const list = !result ? [] : Array.isArray(result) ? result : [result];
  return list.filter(Boolean).map((l) => (l.targetUri ? { uri: address(l.targetUri), range: span(l.targetSelectionRange ?? l.targetRange) } : { uri: address(l.uri), range: span(l.range) }));
}

function workspaceEdit(w) {
  const changes = [];
  for (const e of w?._all ?? []) {
    if (e.kind === 'notebook') continue;
    if (e.kind === 'text') {
      const uri = address(e.uri);
      const last = changes.at(-1);
      if (last?.textDocument?.uri === uri) last.edits.push(edit(e.edit));
      else changes.push({ textDocument: { uri, version: null }, edits: [edit(e.edit)] });
    } else if (e.kind === 'rename') changes.push({ kind: 'rename', oldUri: address(e.from), newUri: address(e.to), options: e.options });
    else changes.push({ kind: e.kind, uri: address(e.uri), options: e.options });
  }
  return { documentChanges: changes };
}

const diagnostic = (d) => ({
  range: span(d.range), severity: (d.severity ?? 0) + 1, message: typeof d.message === 'string' ? d.message : words(d.message), source: d.source,
  code: d.code === undefined || d.code === null ? undefined : typeof d.code === 'object' ? d.code.value : d.code, tags: d.tags,
});

function completion(item, key, range, meta) {
  const label = typeof item.label === 'string' ? { label: item.label } : (item.label ?? { label: '' });
  const snippet = T.SnippetString.isSnippetString(item.insertText);
  const text = item.textEdit?.newText ?? (snippet ? item.insertText.value : item.insertText) ?? label.label;
  const r = item.textEdit?.range ?? item.range;
  const own = r ? (r.inserting ? r.replacing : r) : range;
  return {
    label: label.label, labelDetails: label.detail || label.description ? { detail: label.detail, description: label.description } : undefined, kind: (item.kind ?? 0) + 1, detail: item.detail, documentation: markup(item.documentation),
    sortText: item.sortText, filterText: item.filterText, preselect: item.preselect, tags: item.tags, insertTextFormat: snippet ? 2 : 1, textEdit: { range: span(own), newText: text },
    additionalTextEdits: item.additionalTextEdits?.map(edit), commitCharacters: item.commitCharacters, command: item.command ? { title: item.command.title ?? '', command: 'moss.ext.accept', arguments: [key] } : undefined, data: { key, resolve: meta },
  };
}

function symbol(s) {
  if (s.location) return { name: s.name, kind: (s.kind ?? 0) + 1, containerName: s.containerName, location: { uri: address(s.location.uri), range: span(s.location.range ?? new Range(0, 0, 0, 0)) } };
  return { name: s.name, detail: s.detail, kind: (s.kind ?? 0) + 1, tags: s.tags, range: span(s.range), selectionRange: span(s.selectionRange), children: (s.children ?? []).map(symbol) };
}

// ---- The providers ---------------------------------------------------------------------------------------

const KINDS = ['Completion', 'Hover', 'SignatureHelp', 'Definition', 'Declaration', 'TypeDefinition', 'Implementation', 'References', 'Highlight', 'Symbols', 'WorkspaceSymbols', 'Format', 'RangeFormat', 'OnTypeFormat', 'CodeActions',
  'CodeLens', 'Rename', 'CallHierarchy', 'InlayHints', 'Color', 'Links', 'Folding', 'SemanticTokens', 'Other'];

class Features {
  constructor(host) {
    this.host = host;
    this.all = Object.fromEntries(KINDS.map((k) => [k, []]));
    this.changed = new EventEmitter();
    /** Items that went to Moss, so that a later question about one finds the object of its extension. */
    this.kept = new Map();
    this.next = 1;
  }
  add(kind, selector, provider, ext, meta = {}) {
    const one = { selector, provider, ext, ...meta };
    this.all[kind].push(one);
    this.changed.fire(kind);
    return new Disposable(() => {
      this.all[kind] = this.all[kind].filter((x) => x !== one);
      this.changed.fire(kind);
    });
  }
  /** The providers for a document, the best first. The later of two equal ones comes first, as in VS Code. */
  of(kind, doc) {
    return this.all[kind]
      .map((p, i) => ({ p, i, s: p.selector === null ? 1 : score(p.selector, doc, this.host.root) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s || b.i - a.i)
      .map((x) => x.p);
  }
  keep(group, value) {
    const key = `${group}:${this.next++}`;
    this.kept.set(key, value);
    if (this.kept.size > 6000) for (const k of [...this.kept.keys()].slice(0, 2000)) this.kept.delete(k);
    return key;
  }
  /** Ask all the providers of a kind. One that fails gives nothing, and the log of its extension says why. */
  async ask(kind, doc, run, token) {
    const out = await Promise.all(
      this.of(kind, doc).map(async (p) => {
        try {
          return { p, r: await run(p.provider, p) };
        } catch (error) {
          if (!token?.isCancellationRequested) this.host.failed(p.ext, error, kind);
          return { p, r: undefined };
        }
      }),
    );
    return out.filter((x) => x.r !== undefined && x.r !== null);
  }
  formatterOf(kind, doc) {
    const list = this.of(kind, doc);
    const wanted = this.host.settings.get('editor.defaultFormatter', doc.languageId);
    return (wanted && list.find((p) => p.ext?.id.toLowerCase() === String(wanted).toLowerCase())) || list[0];
  }
  /** What Moss can ask for a document now. */
  can(doc) {
    const out = {};
    for (const k of KINDS) if (this.of(k, doc).length) out[k] = true;
    const triggers = (kind) => [...new Set(this.of(kind, doc).flatMap((p) => p.triggers ?? []))];
    if (out.Completion) out.completionTriggers = triggers('Completion');
    if (out.SignatureHelp) out.signatureTriggers = triggers('SignatureHelp');
    const f = this.formatterOf('Format', doc) ?? this.formatterOf('RangeFormat', doc);
    if (f) out.formatter = f.ext?.name ?? f.ext?.id;
    return out;
  }

  async request(method, doc, params, token = new CancellationTokenSource().token) {
    const p = params.position ? new Position(params.position.line, params.position.character) : null;
    const range = params.range ? new Range(params.range.start.line, params.range.start.character, params.range.end.line, params.range.end.character) : null;
    const options = { tabSize: params.options?.tabSize ?? 2, insertSpaces: params.options?.insertSpaces ?? true };
    const go = (kind, name) => this.ask(kind, doc, (x) => x[name]?.(doc, p, token), token).then((l) => l.flatMap((x) => places(x.r)));
    switch (method) {
      case 'textDocument/completion': {
        const context = { triggerKind: (params.context?.triggerKind ?? 1) - 1, triggerCharacter: params.context?.triggerCharacter };
        const word = doc.getWordRangeAtPosition(p);
        const before = new Range(word?.start ?? p, p);
        let isIncomplete = false;
        const answers = await this.ask('Completion', doc, (x, one) => (context.triggerKind === 1 && !one.triggers?.includes(context.triggerCharacter) ? undefined : x.provideCompletionItems(doc, p, token, context)), token);
        const items = answers.flatMap(({ p: one, r }) => {
          if (!Array.isArray(r) && r.isIncomplete) isIncomplete = true;
          return (Array.isArray(r) ? r : (r.items ?? [])).slice(0, 2000).map((item) => completion(item, this.keep('c', { one, item, before }), before, typeof one.provider.resolveCompletionItem === 'function'));
        });
        return { isIncomplete, items };
      }
      case 'completionItem/resolve': {
        const kept = this.kept.get(params.item?.data?.key);
        if (!kept) return params.item;
        const { one, item, before } = kept;
        const full = (await one.provider.resolveCompletionItem?.(item, token)) ?? item;
        this.kept.set(params.item.data.key, { one, item: full, before });
        return completion(full, params.item.data.key, before, false);
      }
      case 'textDocument/hover': {
        const found = await this.ask('Hover', doc, (x) => x.provideHover(doc, p, token), token);
        const text = found.map((x) => clean(x.r.contents)).filter((t) => t.trim()).join('\n\n---\n\n');
        const r = found.find((x) => x.r.range)?.r.range;
        return text ? { contents: { kind: 'markdown', value: text }, range: r ? span(r) : undefined } : null;
      }
      case 'textDocument/signatureHelp': {
        const context = { triggerKind: params.context?.triggerKind ?? 1, triggerCharacter: params.context?.triggerCharacter, isRetrigger: params.context?.isRetrigger ?? false, activeSignatureHelp: undefined };
        const [first] = await this.ask('SignatureHelp', doc, (x) => x.provideSignatureHelp(doc, p, token, context), token);
        if (!first?.r.signatures?.length) return null;
        const h = first.r;
        return { activeSignature: h.activeSignature, activeParameter: h.activeParameter, signatures: h.signatures.map((s) => ({ label: s.label, documentation: markup(s.documentation), activeParameter: s.activeParameter, parameters: (s.parameters ?? []).map((q) => ({ label: q.label, documentation: markup(q.documentation) })) })) };
      }
      case 'textDocument/definition':
        return go('Definition', 'provideDefinition');
      case 'textDocument/typeDefinition':
        return go('TypeDefinition', 'provideTypeDefinition');
      case 'textDocument/implementation':
        return go('Implementation', 'provideImplementation');
      case 'textDocument/references':
        return (await this.ask('References', doc, (x) => x.provideReferences(doc, p, { includeDeclaration: params.context?.includeDeclaration ?? false }, token), token)).flatMap((x) => places(x.r));
      case 'textDocument/documentHighlight': {
        const [first] = await this.ask('Highlight', doc, (x) => x.provideDocumentHighlights(doc, p, token), token);
        return (first?.r ?? []).map((h) => ({ range: span(h.range), kind: (h.kind ?? 0) + 1 }));
      }
      case 'textDocument/documentSymbol':
        return (await this.ask('Symbols', doc, (x) => x.provideDocumentSymbols(doc, token), token)).flatMap((x) => [...x.r].map(symbol));
      case 'workspace/symbol':
        return (await this.ask('WorkspaceSymbols', doc, (x) => x.provideWorkspaceSymbols(params.query ?? '', token), token)).flatMap((x) => x.r.map(symbol));
      case 'textDocument/formatting':
      case 'textDocument/rangeFormatting': {
        const whole = method === 'textDocument/formatting';
        const f = (whole && this.formatterOf('Format', doc)) || this.formatterOf('RangeFormat', doc);
        if (!f) return null;
        const all = range ?? new Range(0, 0, doc.lineCount - 1, doc.lineAt(doc.lineCount - 1).text.length);
        const edits = await (whole && f.provider.provideDocumentFormattingEdits ? f.provider.provideDocumentFormattingEdits(doc, options, token) : f.provider.provideDocumentRangeFormattingEdits(doc, all, options, token));
        return (edits ?? []).map(edit);
      }
      case 'textDocument/codeAction': {
        const only = params.context?.only?.[0];
        const near = this.host.diagnosticsIn(doc.uri, range);
        const context = { diagnostics: near, only: only ? new T.CodeActionKind(only) : undefined, triggerKind: params.context?.triggerKind ?? 1 };
        const answers = await this.ask('CodeActions', doc, (x) => x.provideCodeActions(doc, range, context, token), token);
        return answers.flatMap(({ p: one, r }) =>
          (r ?? []).filter(Boolean).slice(0, 200).filter((a) => !only || !a.kind || context.only.contains(a.kind)).map((a) => {
            const bare = typeof a.command === 'string';
            const key = this.keep('a', { one, action: bare ? { title: a.title, command: a } : a });
            return { title: a.title, kind: bare ? undefined : a.kind?.value, isPreferred: a.isPreferred, disabled: a.disabled, diagnostics: bare ? undefined : a.diagnostics?.map(diagnostic), edit: a.edit ? workspaceEdit(a.edit) : undefined, command: a.command ? { title: a.title, command: 'moss.ext.action', arguments: [key] } : undefined, data: { key } };
          }),
        );
      }
      case 'codeAction/resolve': {
        const kept = this.kept.get(params.item?.data?.key);
        if (!kept) return params.item;
        const full = kept.action.edit ? kept.action : ((await kept.one.provider.resolveCodeAction?.(kept.action, token)) ?? kept.action);
        kept.action = full;
        return { ...params.item, edit: full.edit ? workspaceEdit(full.edit) : undefined, command: full.command ? { title: full.title, command: 'moss.ext.action', arguments: [params.item.data.key] } : undefined };
      }
      case 'textDocument/prepareRename': {
        const r = this.of('Rename', doc)[0];
        if (!r) return null;
        if (!r.provider.prepareRename) return { defaultBehavior: true };
        const got = await r.provider.prepareRename(doc, p, token);
        return !got ? null : got.placeholder !== undefined ? { range: span(got.range), placeholder: got.placeholder } : span(got);
      }
      case 'textDocument/rename': {
        const [first] = await this.ask('Rename', doc, (x) => x.provideRenameEdits(doc, p, params.newName, token), token);
        return first ? workspaceEdit(first.r) : null;
      }
      case 'textDocument/prepareCallHierarchy': {
        const answers = await this.ask('CallHierarchy', doc, (x) => x.prepareCallHierarchy(doc, p, token), token);
        return answers.flatMap(({ p: one, r }) => [].concat(r).map((i) => this.call(one, i)));
      }
      case 'callHierarchy/incomingCalls':
      case 'callHierarchy/outgoingCalls': {
        const kept = this.kept.get(params.item?.data?.key);
        if (!kept) return [];
        const inward = method.endsWith('incomingCalls');
        const r = await kept.one.provider[inward ? 'provideCallHierarchyIncomingCalls' : 'provideCallHierarchyOutgoingCalls'](kept.item, token);
        return (r ?? []).map((c) => ({ [inward ? 'from' : 'to']: this.call(kept.one, inward ? c.from : c.to), fromRanges: c.fromRanges.map(span) }));
      }
      case 'textDocument/codeLens': {
        const answers = await this.ask('CodeLens', doc, (x) => x.provideCodeLenses(doc, token), token);
        const all = answers.flatMap(({ p: one, r }) => r.slice(0, 300).map((lens) => ({ one, lens })));
        return Promise.all(
          all.map(async ({ one, lens }) => {
            const full = lens.command ? lens : ((await one.provider.resolveCodeLens?.(lens, token)?.catch?.(() => lens)) ?? lens);
            return { range: span(full.range), command: full.command ? { title: clean(full.command.title), command: full.command.command ? 'moss.ext.action' : '', arguments: [this.keep('l', { one, action: { command: full.command } })] } : undefined };
          }),
        );
      }
      case 'textDocument/inlayHint': {
        const answers = await this.ask('InlayHints', doc, (x) => x.provideInlayHints(doc, range, token), token);
        return answers.flatMap(({ r }) => r.slice(0, 1000).map((h) => ({ position: at(h.position), label: typeof h.label === 'string' ? h.label : h.label.map((l) => l.value).join(''), kind: h.kind, paddingLeft: h.paddingLeft, paddingRight: h.paddingRight })));
      }
      case 'textDocument/documentColor': {
        const answers = await this.ask('Color', doc, (x) => x.provideDocumentColors(doc, token), token);
        return answers.flatMap(({ r }) => r.slice(0, 1000).map((c) => ({ range: span(c.range), color: { red: c.color.red, green: c.color.green, blue: c.color.blue, alpha: c.color.alpha } })));
      }
      default:
        return null;
    }
  }
  call(one, i) {
    return { name: i.name, kind: (i.kind ?? 0) + 1, detail: i.detail, uri: address(i.uri), range: span(i.range), selectionRange: span(i.selectionRange), data: { key: this.keep('h', { one, item: i }) } };
  }
}

module.exports = { Features, score, span, at, edit, diagnostic, workspaceEdit, words, clean, command, address, places };
