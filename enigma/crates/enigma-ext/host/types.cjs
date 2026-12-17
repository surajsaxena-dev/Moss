// The classes of the API that only carry values: completions, edits, hovers, tasks and the others.
'use strict';

const E = require('./enums.cjs');
const { Position, Range, Uri } = require('./base.cjs');

class ThemeColor {
  constructor(id) {
    this.id = id;
  }
}
class ThemeIcon {
  constructor(id, color) {
    this.id = id;
    this.color = color;
  }
}
ThemeIcon.File = new ThemeIcon('file');
ThemeIcon.Folder = new ThemeIcon('folder');

class MarkdownString {
  constructor(value = '', supportThemeIcons = false) {
    this.value = value;
    this.supportThemeIcons = supportThemeIcons;
    this.isTrusted = undefined;
    this.supportHtml = undefined;
    this.baseUri = undefined;
  }
  appendText(text) {
    this.value += text.replace(/[\\`*_{}[\]()#+\-!~]/g, '\\$&').replace(/([ \t]+)/g, (_m, s) => '&nbsp;'.repeat(s.length)).replace(/>/gm, '\\>').replace(/\n/g, '\n\n');
    return this;
  }
  appendMarkdown(text) {
    this.value += text;
    return this;
  }
  appendCodeblock(code, language = '') {
    this.value += `\n\`\`\`${language}\n${code}\n\`\`\`\n`;
    return this;
  }
}

class SnippetString {
  constructor(value = '') {
    this.value = value;
    this._n = 1;
  }
  static isSnippetString(x) {
    return x instanceof SnippetString || (!!x && typeof x.value === 'string' && typeof x.appendTabstop === 'function');
  }
  static escape(text) {
    return String(text).replace(/[$}\\]/g, '\\$&');
  }
  appendText(text) {
    this.value += SnippetString.escape(text);
    return this;
  }
  appendTabstop(n = this._n++) {
    this.value += `$${n}`;
    return this;
  }
  appendPlaceholder(value, n = this._n++) {
    let text = value;
    if (typeof value === 'function') {
      const inner = new SnippetString();
      inner._n = this._n;
      value(inner);
      this._n = inner._n;
      text = inner.value;
    } else text = SnippetString.escape(value);
    this.value += `\${${n}:${text}}`;
    return this;
  }
  appendChoice(values, n = this._n++) {
    this.value += `\${${n}|${values.map((s) => s.replace(/[|\\,]/g, '\\$&')).join(',')}|}`;
    return this;
  }
  appendVariable(name, fallback) {
    let text = fallback;
    if (typeof fallback === 'function') {
      const inner = new SnippetString();
      fallback(inner);
      text = inner.value;
    } else if (typeof fallback === 'string') text = fallback.replace(/[$}]/g, '\\$&');
    this.value += `\${${name}${text ? `:${text}` : ''}}`;
    return this;
  }
}

class TextEdit {
  static replace(range, text) {
    return new TextEdit(range, text);
  }
  static insert(at, text) {
    return new TextEdit(new Range(at, at), text);
  }
  static delete(range) {
    return new TextEdit(range, '');
  }
  static setEndOfLine(eol) {
    const e = new TextEdit(new Range(0, 0, 0, 0), '');
    e.newEol = eol;
    return e;
  }
  constructor(range, newText) {
    this.range = range;
    this.newText = newText ?? '';
    this.newEol = undefined;
  }
}
class SnippetTextEdit {
  static replace(range, snippet) {
    return new SnippetTextEdit(range, snippet);
  }
  static insert(at, snippet) {
    return new SnippetTextEdit(new Range(at, at), snippet);
  }
  constructor(range, snippet) {
    this.range = range;
    this.snippet = snippet;
  }
}

class WorkspaceEdit {
  constructor() {
    this._all = [];
  }
  get size() {
    return new Set(this._all.map((e) => (e.uri ?? e.to).toString())).size;
  }
  replace(uri, range, newText, metadata) {
    this._all.push({ kind: 'text', uri, edit: new TextEdit(range, newText), metadata });
  }
  insert(uri, at, newText, metadata) {
    this.replace(uri, new Range(at, at), newText, metadata);
  }
  delete(uri, range, metadata) {
    this.replace(uri, range, '', metadata);
  }
  has(uri) {
    return this._all.some((e) => e.kind === 'text' && e.uri.toString() === uri.toString());
  }
  set(uri, edits) {
    const key = uri.toString();
    this._all = this._all.filter((e) => (e.kind !== 'text' && e.kind !== 'notebook') || e.uri.toString() !== key);
    for (const one of edits ?? []) {
      const edit = Array.isArray(one) ? one[0] : one;
      if (edit instanceof NotebookEdit) this._all.push({ kind: 'notebook', uri, edit });
      else if (edit?.snippet) this._all.push({ kind: 'text', uri, edit: new TextEdit(edit.range, edit.snippet.value) });
      else if (edit?.range) this._all.push({ kind: 'text', uri, edit });
    }
  }
  get(uri) {
    return this._all.filter((e) => e.kind === 'text' && e.uri.toString() === uri.toString()).map((e) => e.edit);
  }
  entries() {
    const out = new Map();
    for (const e of this._all) {
      if (e.kind !== 'text') continue;
      const key = e.uri.toString();
      if (!out.has(key)) out.set(key, [e.uri, []]);
      out.get(key)[1].push(e.edit);
    }
    return [...out.values()];
  }
  createFile(uri, options) {
    this._all.push({ kind: 'create', uri, options });
  }
  deleteFile(uri, options) {
    this._all.push({ kind: 'delete', uri, options });
  }
  renameFile(from, to, options) {
    this._all.push({ kind: 'rename', from, to, options });
  }
}

/** A plain class: its constructor puts each argument in the field of the same place. */
const bag = (name, ...fields) => {
  const C = {
    [name]: class {
      constructor(...args) {
        fields.forEach((f, i) => {
          this[f] = args[i];
        });
      }
    },
  }[name];
  return C;
};

class CodeActionKind {
  constructor(value) {
    this.value = value;
  }
  append(part) {
    return new CodeActionKind(this.value ? `${this.value}.${part}` : part);
  }
  contains(o) {
    return this.value === '' || o.value === this.value || o.value.startsWith(`${this.value}.`);
  }
  intersects(o) {
    return this.contains(o) || o.contains(this);
  }
}
const kind = (v) => new CodeActionKind(v);
Object.assign(CodeActionKind, {
  Empty: kind(''),
  QuickFix: kind('quickfix'),
  Refactor: kind('refactor'),
  RefactorExtract: kind('refactor.extract'),
  RefactorInline: kind('refactor.inline'),
  RefactorMove: kind('refactor.move'),
  RefactorRewrite: kind('refactor.rewrite'),
  Source: kind('source'),
  SourceOrganizeImports: kind('source.organizeImports'),
  SourceFixAll: kind('source.fixAll'),
  Notebook: kind('notebook'),
});

class CompletionItem {
  constructor(label, itemKind) {
    this.label = label;
    this.kind = itemKind;
  }
}
class CompletionList {
  constructor(items = [], isIncomplete = false) {
    this.items = items;
    this.isIncomplete = isIncomplete;
  }
}
class Diagnostic {
  constructor(range, message, severity = E.DiagnosticSeverity.Error) {
    this.range = range;
    this.message = message;
    this.severity = severity;
  }
}
class Location {
  constructor(uri, at) {
    this.uri = uri;
    this.range = at instanceof Position || (at && 'line' in at) ? new Range(at, at) : at;
  }
}
class Hover {
  constructor(contents, range) {
    this.contents = Array.isArray(contents) ? contents : [contents];
    this.range = range;
  }
}
class CodeLens {
  constructor(range, command) {
    this.range = range;
    this.command = command;
  }
  get isResolved() {
    return !!this.command;
  }
}
class SymbolInformation {
  constructor(name, symbolKind, a, b, c) {
    this.name = name;
    this.kind = symbolKind;
    if (typeof a === 'string' || a === undefined) {
      this.containerName = a ?? '';
      this.location = b;
    } else {
      this.containerName = c ?? '';
      this.location = new Location(b, a);
    }
  }
}
class DocumentSymbol {
  constructor(name, detail, symbolKind, range, selectionRange) {
    Object.assign(this, { name, detail, kind: symbolKind, range, selectionRange, children: [], tags: undefined });
  }
}
class SignatureHelp {
  constructor() {
    this.signatures = [];
    this.activeSignature = 0;
    this.activeParameter = 0;
  }
}
class SignatureInformation {
  constructor(label, documentation) {
    this.label = label;
    this.documentation = documentation;
    this.parameters = [];
  }
}
class SemanticTokensLegend {
  constructor(tokenTypes, tokenModifiers = []) {
    this.tokenTypes = tokenTypes;
    this.tokenModifiers = tokenModifiers;
  }
}
class SemanticTokensBuilder {
  constructor(legend) {
    this._legend = legend;
    this._rows = [];
  }
  push(a, b, c, d, e) {
    if (typeof a === 'number') this._rows.push([a, b, c, d, e ?? 0]);
    else {
      const l = this._legend;
      const mods = (c ?? []).reduce((n, m) => n | (1 << l.tokenModifiers.indexOf(m)), 0);
      this._rows.push([a.start.line, a.start.character, a.end.character - a.start.character, l.tokenTypes.indexOf(b), mods]);
    }
  }
  build(resultId) {
    const rows = this._rows.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
    const data = new Uint32Array(rows.length * 5);
    let [line, char] = [0, 0];
    rows.forEach((r, i) => {
      data.set([r[0] - line, r[0] === line ? r[1] - char : r[1], r[2], r[3], r[4]], i * 5);
      [line, char] = r;
    });
    return { data, resultId };
  }
}
class InlayHint {
  constructor(position, label, hintKind) {
    this.position = position;
    this.label = label;
    this.kind = hintKind;
  }
}
class FileSystemError extends Error {
  static FileNotFound(x) {
    return new FileSystemError(x, 'FileNotFound');
  }
  static FileExists(x) {
    return new FileSystemError(x, 'FileExists');
  }
  static FileNotADirectory(x) {
    return new FileSystemError(x, 'FileNotADirectory');
  }
  static FileIsADirectory(x) {
    return new FileSystemError(x, 'FileIsADirectory');
  }
  static NoPermissions(x) {
    return new FileSystemError(x, 'NoPermissions');
  }
  static Unavailable(x) {
    return new FileSystemError(x, 'Unavailable');
  }
  constructor(x, code = 'Unknown') {
    super(x && typeof x === 'object' ? x.toString() : x);
    this.code = code;
    this.name = `${code} (FileSystemError)`;
  }
}
class TreeItem {
  constructor(label, state = E.TreeItemCollapsibleState.None) {
    if (Uri.isUri(label)) this.resourceUri = label;
    else this.label = label;
    this.collapsibleState = state;
  }
}
class TaskGroup {
  constructor(id, label) {
    this.id = id;
    this.label = label;
  }
}
Object.assign(TaskGroup, { Clean: new TaskGroup('clean', 'Clean'), Build: new TaskGroup('build', 'Build'), Rebuild: new TaskGroup('rebuild', 'Rebuild'), Test: new TaskGroup('test', 'Test') });
class Task {
  constructor(definition, scope, name, source, execution, matchers) {
    if (typeof scope === 'string') [scope, name, source, execution, matchers] = [undefined, scope, name, source, execution];
    Object.assign(this, { definition, scope, name, source, execution, problemMatchers: [].concat(matchers ?? []), isBackground: false, presentationOptions: {}, runOptions: {} });
  }
}
class ProcessExecution {
  constructor(program, args, options) {
    this.process = program;
    this.args = Array.isArray(args) ? args : [];
    this.options = Array.isArray(args) ? options : args;
  }
}
class ShellExecution {
  constructor(command, args, options) {
    if (Array.isArray(args)) Object.assign(this, { command, args, options });
    else Object.assign(this, { commandLine: command, options: args });
  }
}
class DataTransferItem {
  constructor(value) {
    this.value = value;
  }
  async asString() {
    return typeof this.value === 'string' ? this.value : JSON.stringify(this.value);
  }
  asFile() {
    return undefined;
  }
}
class DataTransfer {
  constructor() {
    this._m = new Map();
  }
  get(mime) {
    return this._m.get(mime.toLowerCase());
  }
  set(mime, item) {
    this._m.set(mime.toLowerCase(), item);
  }
  forEach(fn, self) {
    this._m.forEach((v, k) => fn.call(self, v, k, this));
  }
  [Symbol.iterator]() {
    return this._m[Symbol.iterator]();
  }
}
class NotebookRange {
  constructor(start, end) {
    this.start = Math.min(start, end);
    this.end = Math.max(start, end);
  }
  get isEmpty() {
    return this.start === this.end;
  }
  with(c) {
    return new NotebookRange(c.start ?? this.start, c.end ?? this.end);
  }
}
class NotebookEdit {
  static replaceCells(range, cells) {
    return new NotebookEdit(range, cells);
  }
  static insertCells(index, cells) {
    return new NotebookEdit(new NotebookRange(index, index), cells);
  }
  static deleteCells(range) {
    return new NotebookEdit(range, []);
  }
  static updateCellMetadata(index, metadata) {
    return Object.assign(new NotebookEdit(new NotebookRange(index, index), []), { newCellMetadata: metadata });
  }
  static updateNotebookMetadata(metadata) {
    return Object.assign(new NotebookEdit(new NotebookRange(0, 0), []), { newNotebookMetadata: metadata });
  }
  constructor(range, newCells) {
    this.range = range;
    this.newCells = newCells;
  }
}
class NotebookCellOutputItem {
  static text(value, mime = 'text/plain') {
    return new NotebookCellOutputItem(Buffer.from(String(value)), mime);
  }
  static json(value, mime = 'text/x-json') {
    return NotebookCellOutputItem.text(JSON.stringify(value, undefined, '\t'), mime);
  }
  static stdout(value) {
    return NotebookCellOutputItem.text(value, 'application/vnd.code.notebook.stdout');
  }
  static stderr(value) {
    return NotebookCellOutputItem.text(value, 'application/vnd.code.notebook.stderr');
  }
  static error(e) {
    return NotebookCellOutputItem.json({ name: e.name, message: e.message, stack: e.stack }, 'application/vnd.code.notebook.error');
  }
  constructor(data, mime) {
    this.data = data;
    this.mime = mime;
  }
}
class LanguageModelError extends Error {}
const toolMessage = bag('LanguageModelChatMessage', 'role', 'content', 'name');
toolMessage.User = (content, name) => new toolMessage(1, content, name);
toolMessage.Assistant = (content, name) => new toolMessage(2, content, name);

const plain = {
  CodeAction: ['title', 'kind'],
  EvaluatableExpression: ['range', 'expression'],
  InlineValueText: ['range', 'text'],
  InlineValueVariableLookup: ['range', 'variableName', 'caseSensitiveLookup'],
  InlineValueEvaluatableExpression: ['range', 'expression'],
  DocumentHighlight: ['range', 'kind'],
  SemanticTokens: ['data', 'resultId'],
  SemanticTokensEdit: ['start', 'deleteCount', 'data'],
  SemanticTokensEdits: ['edits', 'resultId'],
  ParameterInformation: ['label', 'documentation'],
  InlineCompletionItem: ['insertText', 'range', 'command'],
  InlineCompletionList: ['items'],
  DocumentLink: ['range', 'target'],
  Color: ['red', 'green', 'blue', 'alpha'],
  ColorInformation: ['range', 'color'],
  ColorPresentation: ['label'],
  InlayHintLabelPart: ['value'],
  FoldingRange: ['start', 'end', 'kind'],
  SelectionRange: ['range', 'parent'],
  CallHierarchyItem: ['kind', 'name', 'detail', 'uri', 'range', 'selectionRange'],
  CallHierarchyIncomingCall: ['from', 'fromRanges'],
  CallHierarchyOutgoingCall: ['to', 'fromRanges'],
  TypeHierarchyItem: ['kind', 'name', 'detail', 'uri', 'range', 'selectionRange'],
  LinkedEditingRanges: ['ranges', 'wordPattern'],
  DocumentDropEdit: ['insertText', 'title', 'kind'],
  DocumentPasteEdit: ['insertText', 'title', 'kind'],
  DiagnosticRelatedInformation: ['location', 'message'],
  TerminalLink: ['startIndex', 'length', 'tooltip'],
  TerminalProfile: ['options'],
  FileDecoration: ['badge', 'tooltip', 'color'],
  CustomExecution: ['callback'],
  TimelineItem: ['label', 'timestamp'],
  NotebookCellOutput: ['items', 'metadata'],
  NotebookCellData: ['kind', 'value', 'languageId'],
  NotebookData: ['cells'],
  NotebookCellStatusBarItem: ['text', 'alignment'],
  DebugAdapterExecutable: ['command', 'args', 'options'],
  DebugAdapterServer: ['port', 'host'],
  DebugAdapterNamedPipeServer: ['path'],
  DebugAdapterInlineImplementation: ['implementation'],
  Breakpoint: ['enabled', 'condition', 'hitCondition', 'logMessage'],
  SourceBreakpoint: ['location', 'enabled', 'condition', 'hitCondition', 'logMessage'],
  FunctionBreakpoint: ['functionName', 'enabled', 'condition', 'hitCondition', 'logMessage'],
  DebugThread: ['session', 'threadId'],
  DebugStackFrame: ['session', 'threadId', 'frameId'],
  TestTag: ['id'],
  TestRunRequest: ['include', 'exclude', 'profile', 'continuous', 'preserveFocus'],
  TestMessageStackFrame: ['label', 'uri', 'position'],
  TestMessage: ['message'],
  TestCoverageCount: ['covered', 'total'],
  FileCoverage: ['uri', 'statementCoverage', 'branchCoverage', 'declarationCoverage'],
  StatementCoverage: ['executed', 'location', 'branches'],
  BranchCoverage: ['executed', 'location', 'label'],
  DeclarationCoverage: ['name', 'executed', 'location'],
  TabInputText: ['uri'],
  TabInputTextDiff: ['original', 'modified'],
  TabInputCustom: ['uri', 'viewType'],
  TabInputWebview: ['viewType'],
  TabInputNotebook: ['uri', 'notebookType'],
  TabInputNotebookDiff: ['original', 'modified', 'notebookType'],
  TabInputTerminal: [],
  TelemetryTrustedValue: ['value'],
  ChatRequestTurn: ['prompt', 'command', 'references', 'participant'],
  ChatResponseTurn: ['response', 'result', 'participant'],
  ChatResponseMarkdownPart: ['value'],
  ChatResponseFileTreePart: ['value', 'baseUri'],
  ChatResponseAnchorPart: ['value', 'title'],
  ChatResponseProgressPart: ['value'],
  ChatResponseReferencePart: ['value', 'iconPath'],
  ChatResponseCommandButtonPart: ['value'],
  McpStdioServerDefinition: ['label', 'command', 'args', 'env', 'version'],
  McpHttpServerDefinition: ['label', 'uri', 'headers', 'version'],
  LanguageModelToolCallPart: ['callId', 'name', 'input'],
  LanguageModelToolResultPart: ['callId', 'content'],
  LanguageModelTextPart: ['value'],
  LanguageModelPromptTsxPart: ['value'],
  LanguageModelToolResult: ['content'],
  LanguageModelDataPart: ['data', 'mimeType'],
};

const DropKind = bag('DocumentDropOrPasteEditKind', 'value');
DropKind.Empty = new DropKind('');
DropKind.Text = new DropKind('text');
DropKind.prototype.append = function (...p) {
  return new DropKind([this.value, ...p].filter(Boolean).join('.'));
};

module.exports = {
  ...Object.fromEntries(Object.entries(plain).map(([name, fields]) => [name, bag(name, ...fields)])),
  // Some extensions forget the "new" of this one.
  ThemeColor: new Proxy(ThemeColor, { apply: (made, _, args) => new made(...args) }), ThemeIcon, MarkdownString, SnippetString, TextEdit, SnippetTextEdit, WorkspaceEdit, CodeActionKind, CompletionItem, CompletionList,
  Diagnostic, Location, Hover, CodeLens, SymbolInformation, DocumentSymbol, SignatureHelp, SignatureInformation, SemanticTokensLegend, SemanticTokensBuilder,
  InlayHint, FileSystemError, TreeItem, TaskGroup, Task, ProcessExecution, ShellExecution, DataTransferItem, DataTransfer, NotebookRange, NotebookEdit, NotebookCellOutputItem,
  LanguageModelError, LanguageModelChatMessage: toolMessage, DocumentDropOrPasteEditKind: DropKind,
  QuickInputButtons: { Back: { iconPath: new ThemeIcon('arrow-left'), tooltip: 'Back' } },
};
