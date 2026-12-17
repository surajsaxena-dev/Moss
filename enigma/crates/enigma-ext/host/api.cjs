// The "vscode" module: one for each extension, so that Moss knows who asks for what.
'use strict';

const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const base = require('./base.cjs');
const enums = require('./enums.cjs');
const types = require('./types.cjs');
const { score } = require('./features.cjs');
const { find } = require('./files.cjs');

const { Disposable, EventEmitter, Uri, Position, Range } = base;
const nothing = () => new Disposable(() => {});
const never = new EventEmitter().event;

/** A part of the API that Moss has no place for yet: what is registered there waits, and nothing fails. */
function quiet(known) {
  return new Proxy(known, {
    get(o, k) {
      if (k in o || typeof k === 'symbol') return o[k];
      if (/^onDid|^onWill/.test(k)) return never;
      if (/^register|^create|^add|^remove/.test(k)) return nothing;
      return undefined;
    },
  });
}

const later = (what) => () => {
  throw new Error(`Moss has no ${what} yet`);
};

function createApi(host, ext) {
  const { documents, features, settings, languages: langs, window: win, commands: table, debug: bugs, notebooks: books } = host;
  const log = (error, what) => host.failed(ext, error, what);
  /** A listener that fails writes into the log of its own extension. */
  const own = (event) => (fn, self, all) =>
    event(
      (value) => {
        try {
          const r = fn.call(self, value);
          if (typeof r?.then === 'function') r.then(undefined, (e) => log(e, 'event'));
          return r;
        } catch (error) {
          log(error, 'event');
        }
      },
      undefined,
      all,
    );
  const on = Object.fromEntries(Object.entries(win.on).map(([k, e]) => [k, own(e.event)]));
  const folder = host.root ? { uri: Uri.file(host.root), name: path.basename(host.root), index: 0 } : undefined;
  const within = (uri) => uri?.scheme === 'file' && host.root && !path.relative(host.root, uri.fsPath).startsWith('..');

  const commands = {
    registerCommand(id, run, self) {
      if (table.has(id)) throw new Error(`command '${id}' already exists`);
      const one = { ext, run: (...a) => run.apply(self, a) };
      table.set(id, one);
      host.commandsChanged();
      return new Disposable(() => {
        if (table.get(id) === one) table.delete(id);
        host.commandsChanged();
      });
    },
    registerTextEditorCommand: (id, run, self) =>
      commands.registerCommand(id, async (...a) => {
        const editor = win.active;
        if (!editor) return;
        const later = [];
        const out = await run.call(self, editor, { replace: (r, t) => later.push(['replace', r, t]), insert: (p, t) => later.push(['insert', p, t]), delete: (r) => later.push(['delete', r]), setEndOfLine() {} }, ...a);
        if (later.length) await editor.edit((b) => later.forEach(([k, ...x]) => b[k](...x)));
        return out;
      }),
    registerDiffInformationCommand: nothing,
    executeCommand: (id, ...args) => host.execute(id, args),
    getCommands: async (filter) => [...table.keys(), ...host.builtIn.keys()].filter((c) => !filter || !c.startsWith('_')),
  };

  const message = (level) => (text, ...rest) => win.message(level, text, rest, ext);
  const window = {
    get activeTextEditor() {
      return win.active;
    },
    get visibleTextEditors() {
      return [...win.editors.values()];
    },
    get tabGroups() {
      const g = win.group();
      return { all: [g], activeTabGroup: g, onDidChangeTabGroups: on.tabGroups, onDidChangeTabs: on.tabs, close: async (t) => Boolean(await host.ask('close', { files: [].concat(t).filter((x) => x.input?.uri).map((x) => ({ uri: x.input.uri.toString() })) })) };
    },
    get terminals() {
      return [...win.terminals];
    },
    get activeTerminal() {
      return win.terminals.at(-1);
    },
    get state() {
      return { focused: win.focused, active: win.focused };
    },
    get activeColorTheme() {
      return win.theme;
    },
    onDidChangeActiveTextEditor: on.active, onDidChangeVisibleTextEditors: on.visible, onDidChangeTextEditorSelection: on.selection, onDidChangeTextEditorVisibleRanges: on.ranges, onDidChangeTextEditorOptions: on.options, onDidChangeTextEditorViewColumn: on.column,
    get visibleNotebookEditors() {
      return books.editors();
    },
    get activeNotebookEditor() {
      return books.active;
    },
    onDidChangeVisibleNotebookEditors: own(books.on.visible.event), onDidChangeActiveNotebookEditor: own(books.on.active.event), onDidChangeNotebookEditorSelection: own(books.on.selection.event), onDidChangeNotebookEditorVisibleRanges: never,
    onDidChangeActiveTerminal: on.terminalActive, onDidOpenTerminal: on.terminalOpen, onDidCloseTerminal: on.terminalClose, onDidChangeTerminalState: on.terminalState, onDidChangeTerminalShellIntegration: never, onDidStartTerminalShellExecution: never, onDidEndTerminalShellExecution: never,
    onDidChangeWindowState: on.state, onDidChangeActiveColorTheme: on.theme,
    showTextDocument: (target, a, b) => win.open(target, a, b),
    showNotebookDocument: (x) => books.show(x),
    createTextEditorDecorationType: (o) => win.decorationType(o, ext),
    showInformationMessage: message('info'), showWarningMessage: message('warning'), showErrorMessage: message('error'),
    showQuickPick: (items, options, token) => win.pick(items, options, token, ext),
    showWorkspaceFolderPick: async () => folder,
    showOpenDialog: (o) => win.files('chooseOpen', o), showSaveDialog: (o) => win.files('chooseSave', o),
    showInputBox: (o, token) => win.input(o, token, ext),
    createQuickPick: () => win.quick('pick', ext), createInputBox: () => win.quick('input', ext),
    createOutputChannel: (name, o) => win.output(name, o, ext),
    createWebviewPanel: (type, title, show, options) => host.webs.panel(type, title, show, options, ext),
    setStatusBarMessage(text, until) {
      const item = win.statusItem('message', 1, 0, ext);
      item.text = text;
      item.show();
      if (typeof until === 'number') setTimeout(() => item.dispose(), until);
      else if (until?.then) until.then(item.dispose, item.dispose);
      return new Disposable(() => item.dispose());
    },
    withScmProgress: (task) => win.progress({ location: 1 }, task, ext),
    withProgress: (o, task) => win.progress(o, task, ext),
    createStatusBarItem: (a, b, c) => (typeof a === 'string' ? win.statusItem(a, b ?? 1, c, ext) : win.statusItem(ext.id, a ?? 1, b, ext)),
    createTerminal: (a, b, c) => win.terminal(a, b, c, ext),
    registerTreeDataProvider: (view, provider) => win.tree(view, provider, {}, ext),
    createTreeView: (view, o) => win.tree(view, o.treeDataProvider, o, ext),
    registerUriHandler: nothing, registerWebviewPanelSerializer: nothing,
    registerWebviewViewProvider(id, provider) {
      host.webs.views.set(id, { provider, ext });
      return new Disposable(() => host.webs.views.delete(id));
    },
    registerCustomEditorProvider(type, provider, options) {
      host.webs.customs.set(type, { provider, options, ext });
      return new Disposable(() => host.webs.customs.delete(type));
    },
    registerTerminalLinkProvider: nothing, registerTerminalProfileProvider: nothing, registerFileDecorationProvider: nothing, registerTerminalQuickFixProvider: nothing, registerTerminalCompletionProvider: nothing,
  };

  const languageOf = (scope) => {
    if (!scope) return undefined;
    if (scope.languageId) return scope.languageId;
    const uri = Uri.isUri(scope) ? scope : scope.uri;
    if (!uri || (folder && uri === folder.uri)) return undefined;
    return documents.get(uri)?.languageId ?? (path.extname(uri.path) ? langs.of(uri.fsPath, settings.get('files.associations')) : undefined);
  };
  const workspace = {
    fs: host.fs,
    rootPath: host.root, workspaceFolders: folder ? [folder] : undefined, name: folder?.name, workspaceFile: undefined, isTrusted: true, isAgentManaged: false,
    get notebookDocuments() {
      return books.list();
    },
    onDidGrantWorkspaceTrust: never, onDidChangeWorkspaceFolders: never,
    getWorkspaceFolder: (uri) => (within(uri) ? folder : undefined),
    asRelativePath: (x, withName = false) => {
      const p = typeof x === 'string' ? x : (x.fsPath ?? x.path);
      const rel = host.relative(p);
      return withName && rel !== p ? `${folder.name}/${rel}` : rel;
    },
    updateWorkspaceFolders: () => false,
    createFileSystemWatcher: (...a) => host.watches.create(...a),
    async findFiles(include, exclude, max, token) {
      const off = exclude === null ? [] : [exclude, ...Object.entries(settings.get('files.exclude') ?? {}).filter(([, v]) => v === true).map(([k]) => k)];
      return (await find(host.root, include, off, max ?? Number.POSITIVE_INFINITY, token)).map((f) => Uri.file(f));
    },
    save: async (uri) => ((await documents.get(uri)?.save()) ? uri : undefined),
    saveAs: async () => undefined,
    saveAll: async () => (await Promise.all(documents.list().filter((d) => d.isDirty).map((d) => d.save()))).every(Boolean),
    applyEdit: (w) => host.applyEdit(w),
    get textDocuments() {
      return documents.list();
    },
    openTextDocument(x) {
      if (typeof x === 'string') return documents.load(Uri.file(x));
      if (Uri.isUri(x)) return documents.load(x);
      const uri = Uri.from({ scheme: 'untitled', path: `Untitled-${host.nextId++}` });
      return Promise.resolve(documents.open(uri, x?.content ?? '', x?.language ?? 'plaintext', false));
    },
    registerTextDocumentContentProvider(scheme, p) {
      const token = base.NO_CANCEL;
      documents.contents.set(scheme, (uri) => p.provideTextDocumentContent(uri, token));
      const sub = p.onDidChange?.(async (uri) => {
        if (documents.get(uri)) documents.change(uri, (await p.provideTextDocumentContent(uri, token)) ?? '', false);
      });
      return new Disposable(() => {
        documents.contents.delete(scheme);
        sub?.dispose?.();
      });
    },
    onDidOpenTextDocument: own(documents.onOpen.event), onDidCloseTextDocument: own(documents.onClose.event), onDidChangeTextDocument: own(documents.onChange.event), onDidSaveTextDocument: own(documents.onSave.event),
    onWillSaveTextDocument: (fn, self, all) => host.willSave.event(fn.bind(self), undefined, all),
    openNotebookDocument: (x, data) => books.document(x, data),
    registerNotebookSerializer: (type, provider, options) => books.register(type, provider, options, ext),
    onDidChangeNotebookDocument: own(books.on.change.event), onWillSaveNotebookDocument: never, onDidSaveNotebookDocument: own(books.on.save.event), onDidOpenNotebookDocument: own(books.on.open.event), onDidCloseNotebookDocument: own(books.on.close.event),
    onWillCreateFiles: never, onDidCreateFiles: own(host.filed.create.event), onWillDeleteFiles: never, onDidDeleteFiles: own(host.filed.delete.event), onWillRenameFiles: never, onDidRenameFiles: own(host.filed.rename.event),
    getConfiguration: (section, scope) => settings.view(section, languageOf(scope)),
    onDidChangeConfiguration: own(settings.onChange.event),
    registerTaskProvider: nothing,
    registerFileSystemProvider(scheme, p) {
      host.fs.other.set(scheme, p);
      return new Disposable(() => host.fs.other.delete(scheme));
    },
    registerTimelineProvider: nothing, registerWorkspaceTimelineProvider: nothing,
    decode: async (bytes, o) => new TextDecoder(o?.encoding === 'utf16le' ? 'utf-16le' : 'utf-8').decode(bytes),
    encode: async (text) => new TextEncoder().encode(text),
  };

  const simple = (kind) => (selector, provider) => features.add(kind, selector, provider, ext);
  const languages = {
    getLanguages: async () => [...langs.ids],
    setTextDocumentLanguage: async (doc, id) => documents.setLanguage(doc, id),
    match: (selector, doc) => score(selector, doc, host.root),
    onDidChangeDiagnostics: own(host.diagnosed.event),
    getDiagnostics: (uri) => (uri ? host.diagnosticsIn(uri) : host.allDiagnostics()),
    createDiagnosticCollection: (name) => host.collection(name, ext),
    createLanguageStatusItem: (id, selector) => win.statusItem(id, undefined, undefined, ext, selector),
    registerCompletionItemProvider: (s, p, ...triggers) => features.add('Completion', s, p, ext, { triggers }),
    registerSignatureHelpProvider: (s, p, ...t) => features.add('SignatureHelp', s, p, ext, { triggers: t.flatMap((x) => (typeof x === 'string' ? x : (x?.triggerCharacters ?? []))) }),
    registerOnTypeFormattingEditProvider: (s, p, first, ...more) => features.add('OnTypeFormat', s, p, ext, { triggers: [first, ...more] }),
    registerCodeActionsProvider: (s, p, meta) => features.add('CodeActions', s, p, ext, { kinds: meta?.providedCodeActionKinds }),
    registerWorkspaceSymbolProvider: (p) => features.add('WorkspaceSymbols', null, p, ext),
    registerDocumentSymbolProvider: simple('Symbols'), registerCodeLensProvider: simple('CodeLens'), registerDefinitionProvider: simple('Definition'), registerImplementationProvider: simple('Implementation'), registerTypeDefinitionProvider: simple('TypeDefinition'), registerDeclarationProvider: simple('Declaration'),
    registerHoverProvider: simple('Hover'), registerDocumentHighlightProvider: simple('Highlight'), registerReferenceProvider: simple('References'), registerRenameProvider: simple('Rename'), registerDocumentFormattingEditProvider: simple('Format'), registerDocumentRangeFormattingEditProvider: simple('RangeFormat'),
    registerDocumentLinkProvider: simple('Links'), registerColorProvider: simple('Color'), registerInlayHintsProvider: simple('InlayHints'), registerFoldingRangeProvider: simple('Folding'), registerCallHierarchyProvider: simple('CallHierarchy'),
    registerDocumentSemanticTokensProvider: (s, p, legend) => features.add('SemanticTokens', s, p, ext, { legend }),
    registerDocumentRangeSemanticTokensProvider: nothing, registerEvaluatableExpressionProvider: nothing, registerInlineValuesProvider: nothing, registerSelectionRangeProvider: nothing, registerTypeHierarchyProvider: nothing, registerLinkedEditingRangeProvider: nothing,
    registerInlineCompletionItemProvider: nothing, registerDocumentDropEditProvider: nothing, registerDocumentPasteEditProvider: nothing, setLanguageConfiguration: nothing,
  };

  const env = {
    appName: 'Moss', appRoot: host.home, appHost: 'desktop', uriScheme: 'moss', language: 'en', machineId: 'moss', sessionId: host.session, isNewAppInstall: false, isAppPortable: false, isTelemetryEnabled: false, remoteName: undefined, shell: process.env.SHELL ?? '/bin/zsh', uiKind: 1, logLevel: 3,
    onDidChangeTelemetryEnabled: never, onDidChangeShell: never, onDidChangeLogLevel: never,
    clipboard: { readText: async () => (await host.ask('clipboardRead', {})) ?? '', writeText: async (text) => void (await host.ask('clipboardWrite', { text })) },
    openExternal: async (uri) => Boolean(await host.ask('external', { url: uri.toString(), ext: ext.name })),
    asExternalUri: async (uri) => uri,
    createTelemetryLogger: () => ({ isUsageEnabled: false, isErrorsEnabled: false, onDidChangeEnableStates: never, logUsage() {}, logError() {}, dispose() {} }),
  };

  const fill = (text, args) => {
    const values = args.length === 1 && args[0] && typeof args[0] === 'object' ? args[0] : args;
    return String(text).replace(/\{([^}]+)\}/g, (m, k) => (values[k] === undefined ? m : String(values[k])));
  };
  const l10n = { bundle: undefined, uri: undefined, t: (m, ...args) => (m && typeof m === 'object' ? fill(m.message, [m.args ?? []].flatMap((a) => (Array.isArray(a) ? a : [a]))) : fill(m, args)) };

  const extensions = {
    getExtension: (id) => host.extension(id, ext),
    get all() {
      return [...host.extensions.values()].map((x) => x.face);
    },
    allAcrossExtensionHosts: [],
    onDidChange: never,
  };

  const collection = () => ({ add: nothing, delete() {}, replace() {}, forEach() {}, get() {}, size: 0, [Symbol.iterator]: [][Symbol.iterator] });
  return {
    version: host.apiVersion,
    ...enums, ...types, Disposable, EventEmitter, CancellationTokenSource: base.CancellationTokenSource, CancellationError: base.CancellationError, Uri, Position, Range, Selection: base.Selection, RelativePattern: base.RelativePattern,
    commands, window: quiet(window), workspace: quiet(workspace), languages: quiet(languages), env: quiet(env), l10n, extensions,
    tasks: quiet({ taskExecutions: [], fetchTasks: async () => [], executeTask: (task) => host.runTask(task, ext), onDidStartTask: own(host.tasks.start.event), onDidEndTask: own(host.tasks.end.event), onDidStartTaskProcess: own(host.tasks.startProcess.event), onDidEndTaskProcess: own(host.tasks.endProcess.event) }),
    debug: quiet({
      get activeDebugSession() {
        return bugs.active;
      },
      activeDebugConsole: { append: (t) => bugs.print(t), appendLine: (t) => bugs.print(`${t}\n`) }, breakpoints: [], activeStackItem: undefined,
      onDidStartDebugSession: own(bugs.on.start.event), onDidTerminateDebugSession: own(bugs.on.end.event), onDidChangeActiveDebugSession: own(bugs.on.active.event), onDidReceiveDebugSessionCustomEvent: own(bugs.on.custom.event),
      registerDebugConfigurationProvider: (type, p, trigger) => bugs.provider(type, p, trigger), registerDebugAdapterDescriptorFactory: (type, f) => bugs.factory(type, f), registerDebugAdapterTrackerFactory: (type, f) => bugs.tracker(type, f),
      startDebugging: (_folder, what, options) => bugs.start(what, options), stopDebugging: (session) => bugs.stop(session), asDebugSourceUri: (s) => Uri.file(s.path ?? ''),
    }),
    scm: quiet({
      inputBox: { value: '', placeholder: '', enabled: true, visible: true },
      createSourceControl: (id, label, rootUri) => ({ id, label, rootUri, inputBox: { value: '', placeholder: '', enabled: true, visible: true }, count: 0, createResourceGroup: (gid, name) => ({ id: gid, label: name, resourceStates: [], hideWhenEmpty: true, dispose() {} }), dispose() {} }),
    }),
    tests: quiet({ createTestController: (id, label) => ({ id, label, items: collection(), createRunProfile: () => ({ dispose() {}, onDidChangeDefault: never }), createTestRun: () => quiet({ token: base.NO_CANCEL, enqueued() {}, started() {}, skipped() {}, failed() {}, errored() {}, passed() {}, appendOutput() {}, end() {}, onDidDispose: never }), createTestItem: (tid, name, uri) => ({ id: tid, label: name, uri, children: collection(), tags: [], canResolveChildren: false, busy: false }), invalidateTestResults() {}, dispose() {} }) }),
    notebooks: quiet({ createNotebookController: (id, type, label, run) => books.controller(ext, id, type, label, run), createRendererMessaging: (id) => books.messaging(id) }),
    authentication: quiet({ getSession: async (provider, scopes, o) => (o?.createIfNone || o?.forceNewSession ? later('sign-in for extensions')() : undefined), getAccounts: async () => [] }),
    comments: quiet({ createCommentController: (id, label) => ({ id, label, createCommentThread: () => quiet({ dispose() {} }), dispose() {} }) }),
    chat: quiet({ createChatParticipant: () => quiet({ onDidReceiveFeedback: never, dispose() {} }) }),
    lm: quiet({ tools: [], selectChatModels: async () => [], invokeTool: async () => later('tools for models of extensions')() }),
    interactive: quiet({}),
  };
}

/** The Python that a project uses: its own environment first, then the one of the path. */
function findPython(root) {
  const fs = require('node:fs');
  const places = [...(root ? ['.venv', 'venv', 'env', '.env'].map((d) => path.join(root, d)) : []), process.env.VIRTUAL_ENV, process.env.CONDA_PREFIX].filter(Boolean);
  for (const p of places) {
    const file = path.join(p, 'bin', 'python');
    if (fs.existsSync(file)) return { file, folder: p };
  }
  for (const d of (process.env.PATH ?? '').split(path.delimiter)) if (d && fs.existsSync(path.join(d, 'python3'))) return { file: path.join(d, 'python3'), folder: null };
  return null;
}

/** Formatters and linters for Python ask the Python extension which Python to use. Moss answers them. */
function pythonStandIn(host) {
  const { root } = host;
  let known;
  const env = () => {
    if (known !== undefined) return known;
    const p = findPython(root);
    if (!p) return (known = null);
    const r = spawnSync(p.file, ['-I', '-c', 'import sys;print(sys.version_info[0],sys.version_info[1],sys.version_info[2],sys.maxsize>2**32,sys.prefix)'], { encoding: 'utf8', timeout: 8000 });
    const [major, minor, micro, wide, ...prefix] = (r.stdout ?? '').trim().split(' ');
    known = !major ? null : { id: p.file, path: p.file, executable: { uri: Uri.file(p.file), bitness: wide === 'True' ? '64-bit' : '32-bit', sysPrefix: prefix.join(' ') }, environment: p.folder ? { type: 'VirtualEnvironment', name: path.basename(p.folder), folderUri: Uri.file(p.folder), workspaceFolder: undefined } : undefined, version: { major: Number(major), minor: Number(minor), micro: Number(micro), release: { level: 'final', serial: 0 }, sysVersion: '' }, tools: p.folder ? ['Venv'] : [] };
    return known;
  };
  return {
    ready: Promise.resolve(),
    jupyter: { registerHooks() {} },
    debug: { getRemoteLauncherCommand: async () => [], getDebuggerPackagePath: async () => undefined },
    settings: { onDidChangeExecutionDetails: never, getExecutionDetails: () => ({ execCommand: env() ? [env().path] : undefined }) },
    environments: {
      onDidChangeActiveEnvironmentPath: never, onDidChangeEnvironments: never, onDidEnvironmentVariablesChange: never,
      get known() {
        return env() ? [env()] : [];
      },
      getActiveEnvironmentPath: () => (env() ? { id: env().id, path: env().path } : { id: 'DEFAULT_PYTHON', path: 'python3' }),
      updateActiveEnvironmentPath: async () => {}, resolveEnvironment: async () => env() ?? undefined, refreshEnvironments: async () => {}, getEnvironmentVariables: () => ({ ...process.env }),
    },
  };
}

module.exports = { createApi, pythonStandIn, findPython, home: os.homedir };
