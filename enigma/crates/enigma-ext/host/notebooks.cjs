// The notebooks, as extensions see them: their cells, who reads and writes their files, the kernels that
// run them, and the renderers that draw their outputs. Moss owns the notebook that you edit: `take` brings
// the one here up to it, and only what a run writes goes the other way.
//
// What an extension puts in an output or in the metadata goes to Moss as a text: Enigma reads the messages
// for addresses, and this is not for it.
'use strict';

const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { CancellationTokenSource, Disposable, EventEmitter, NO_CANCEL, Uri, globToRegExp } = require('./base.cjs');
const T = require('./types.cjs');

const JUPYTER = 'jupyter-notebook';
const BYTES = /^(?:image\/(?!svg)|audio\/|video\/|font\/|application\/(?:pdf|zip|wasm|octet-stream)$)/;
const utf8 = new TextDecoder('utf-8', { fatal: true });

// ---- Both ways -------------------------------------------------------------------------------------------

const kindOf = (kind) => (kind === 1 ? 'markdown' : 'code');
const json = (value) => {
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return '{}';
  }
};
const parsed = (text) => (typeof text === 'string' ? JSON.parse(text) : {});

/** One kind of an output: a text, or its bytes when it is none. */
function itemOut({ mime, data }) {
  const bytes = Buffer.from(data ?? []);
  if (!BYTES.test(mime))
    try {
      return { mime, text: utf8.decode(bytes) };
    } catch {}
  return { mime, bytes: bytes.toString('base64') };
}
const itemIn = (i) => new T.NotebookCellOutputItem(i.text === undefined ? Buffer.from(i.bytes ?? '', 'base64') : Buffer.from(i.text), i.mime);
const outputOut = (o) => ({ items: (o.items ?? []).map(itemOut), metadata: json(o.metadata) });
const outputIn = (o) => new T.NotebookCellOutput(o.items.map(itemIn), parsed(o.metadata));
const listed = (x) => (x === undefined || x === null ? [] : Array.isArray(x) ? [...x] : [x]);

// ---- The notebook -------------------------------------------------------------------------------------------

class Cell {
  constructor(notebook, id, data, document) {
    Object.defineProperty(this, '_', { value: { id, run: null } });
    this.notebook = notebook;
    this.kind = data.kind;
    this.document = document;
    this.metadata = data.metadata ?? {};
    this.outputs = data.outputs ?? [];
    this.executionSummary = data.executionSummary;
  }
  get index() {
    return this.notebook._cells.indexOf(this);
  }
}

class NotebookDocument {
  constructor(store, uri, type, metadata) {
    Object.defineProperty(this, '_store', { value: store });
    Object.defineProperty(this, '_cells', { value: [], writable: true });
    /** The kernel that you chose, and the text of the file that it came from. */
    Object.defineProperty(this, '_own', { value: { kernel: null, text: null, shown: false } });
    this.uri = uri;
    this.notebookType = type;
    this.version = 1;
    this.isDirty = false;
    this.isUntitled = false;
    this.isClosed = false;
    this.metadata = metadata ?? {};
  }
  get cellCount() {
    return this._cells.length;
  }
  cellAt(index) {
    return this._cells[Math.max(0, Math.min(index, this._cells.length - 1))];
  }
  getCells(range) {
    return range ? this._cells.slice(range.start, range.end) : [...this._cells];
  }
  save() {
    return this._store.host.ask('notebookSave', { uri: this.uri.toString() }).then(Boolean);
  }
}

class Notebooks {
  constructor(host) {
    this.host = host;
    this.open = new Map();
    /** The cells that an extension read or made, until the notebook here has them: what it put in them stays. */
    this.given = new Map();
    this.serializers = new Map();
    this.controllers = new Map();
    this.renderers = new Map();
    this.frames = new Map();
    this.written = new Set();
    this.active = undefined;
    this.next = 1;
    this.on = Object.fromEntries(['open', 'close', 'change', 'save', 'active', 'visible', 'selection'].map((k) => [k, new EventEmitter()]));
  }
  at(uri) {
    const nb = this.open.get(Uri.parse(uri).toString());
    if (!nb) throw new Error('Moss has not opened this notebook here');
    return nb;
  }
  list() {
    return [...this.open.values()];
  }
  contributed() {
    return [...this.host.extensions.values()].flatMap((x) => listed(x.manifest.contributes?.notebooks).filter((n) => n?.type));
  }
  typeOf(uri) {
    const name = path.basename(uri.path);
    if (/\.ipynb$/i.test(name)) return JUPYTER;
    return this.contributed().find((n) => listed(n.selector).some((s) => globToRegExp(s?.filenamePattern ?? '').test(name)))?.type;
  }

  // ---- Files ----

  register(type, provider, options, ext) {
    const one = { provider, options: options ?? {}, ext };
    this.serializers.set(type, one);
    return new Disposable(() => {
      if (this.serializers.get(type) === one) this.serializers.delete(type);
    });
  }
  /** Who reads a type. Some extensions register it a moment after they start. */
  async serializer(type) {
    await this.host.wake(`onNotebook:${type}`, `onNotebookSerializer:${type}`, 'onNotebook:*');
    for (let i = 0; i < 80 && !this.serializers.has(type); i++) await new Promise((r) => setTimeout(r, 100));
    const s = this.serializers.get(type);
    if (!s) throw new Error('The extension of this notebook did not start. Its log in Output says why');
    return s;
  }
  /** Give each new cell a name, and keep what Moss does not show of it. */
  keep(key, cells) {
    const known = this.given.get(key) ?? new Map();
    this.given.set(key, known);
    return cells.map((c) => {
      // Moss keeps its notebooks when the home starts again: no name comes twice.
      const id = `x${randomBytes(6).toString('hex')}`;
      known.set(id, c);
      return this.cellOut(id, c, c.value ?? '', c.languageId ?? 'plaintext');
    });
  }
  cellOut(id, c, text, language) {
    return { id, kind: kindOf(c.kind), language, text, outputs: listed(c.outputs).map(outputOut), metadata: json(c.metadata), count: c.executionSummary?.executionOrder };
  }
  /** Read the text of a file. A notebook that is open here with this text keeps its cells. */
  async read({ uri, type, text }) {
    const s = await this.serializer(type);
    const key = Uri.parse(uri).toString();
    const now = this.open.get(key);
    const transient = s.options.transientOutputs === true;
    if (now?.notebookType === type && now._own.text === text && !now.isDirty)
      return { cells: now._cells.map((c) => this.cellOut(c._.id, c, c.document.getText(), c.document.languageId)), metadata: json(now.metadata), transient };
    const data = await s.provider.deserializeNotebook(Buffer.from(text), NO_CANCEL);
    this.given.delete(key);
    return { cells: this.keep(key, data?.cells ?? []), metadata: json(data?.metadata), transient };
  }
  async text(nb) {
    const { provider, options } = await this.serializer(nb.notebookType);
    const less = (o, off) => Object.fromEntries(Object.entries(o ?? {}).filter(([k]) => !off?.[k]));
    const cells = nb._cells.map((c) =>
      Object.assign(new T.NotebookCellData(c.kind, c.document.getText(), c.document.languageId), {
        outputs: options.transientOutputs ? [] : c.outputs, metadata: less(c.metadata, options.transientCellMetadata), executionSummary: c.executionSummary,
      }),
    );
    const data = Object.assign(new T.NotebookData(cells), { metadata: less(nb.metadata, options.transientDocumentMetadata) });
    try {
      return utf8.decode(await provider.serializeNotebook(data, NO_CANCEL));
    } catch (error) {
      if (error?.code !== 'ERR_ENCODING_INVALID_ENCODED_DATA') throw error;
      throw new Error('The extension writes this notebook as bytes, and Moss saves only text');
    }
  }
  async write({ uri }) {
    const nb = this.at(uri);
    const text = await this.text(nb);
    nb._own.text = text;
    return { text };
  }
  /** A notebook for an extension, that no editor shows: from a file, or a new file from its cells. */
  async document(x, data) {
    if (!Uri.isUri(x)) return this.create(x, data);
    const key = x.toString();
    if (this.open.has(key)) return this.open.get(key);
    const type = this.typeOf(x);
    if (!type) throw new Error(`Moss has no reader for ${x.path} as a notebook`);
    if (type === JUPYTER) return (await this.show(x)).notebook;
    const text = await fs.promises.readFile(x.fsPath, 'utf8');
    const { cells, metadata } = await this.read({ uri: key, type, text });
    this.take({ uri: key, type, cells: cells.map(({ id }) => ({ id })), metadata });
    const nb = this.open.get(key);
    Object.assign(nb._own, { text, shown: false });
    return nb;
  }
  /** Moss has no notebook without a file: a new one gets its name at once, as a new notebook of Moss does. */
  async create(type, data) {
    const { root } = this.host;
    if (!root) throw new Error('A new notebook needs a project');
    const pattern = this.contributed().find((n) => n.type === type)?.selector;
    const end = type === JUPYTER ? '.ipynb' : (/^\*(\.[\w.-]+)$/.exec(listed(pattern)[0]?.filenamePattern ?? '')?.[1] ?? `.${type}`);
    if (type === JUPYTER) throw new Error('Moss makes Jupyter notebooks itself');
    const fresh = new NotebookDocument(this, Uri.file(root), type, data?.metadata);
    fresh._cells = listed(data?.cells).map((c) => new Cell(fresh, '', c, { getText: () => c.value ?? '', languageId: c.languageId }));
    const text = await this.text(fresh);
    for (let i = 1; ; i++) {
      const file = path.join(root, `Untitled${i === 1 ? '' : ` ${i}`}${end}`);
      try {
        await fs.promises.writeFile(file, text, { flag: 'wx' });
        return this.document(Uri.file(file));
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
  }
  async show(x) {
    const uri = Uri.isUri(x) ? x : x.uri;
    const type = Uri.isUri(x) ? this.typeOf(x) : x.notebookType;
    const ok = await this.host.ask('notebook', { uri: uri.toString(), type });
    const nb = this.open.get(uri.toString());
    if (!ok || !nb) throw new Error(`Moss could not open ${uri.path}`);
    return this.editor(nb);
  }

  // ---- What Moss has ----

  /** The notebook of Moss: a cell that did not change comes with its name only. */
  take({ uri, type, cells, metadata, dirty = false, saved = false, kernel }) {
    const key = Uri.parse(uri).toString();
    let nb = this.open.get(key);
    const isNew = nb?.notebookType !== type;
    if (nb && isNew) this.close({ uri });
    if (isNew) nb = new NotebookDocument(this, Uri.parse(uri), type, {});
    const event = { notebook: nb, metadata: undefined, contentChanges: [], cellChanges: [] };
    if (metadata !== undefined) nb.metadata = event.metadata = parsed(metadata);
    const known = new Map(nb._cells.map((c) => [c._.id, c]));
    const given = this.given.get(key);
    const list = cells.map((c) => {
      const old = known.get(c.id);
      if (!old || (c.kind && c.kind !== kindOf(old.kind))) return this.make(nb, c, given?.get(c.id) ?? (old && { ...old, value: old.document.getText(), languageId: old.document.languageId }));
      const change = this.update(old, c);
      if (change) event.cellChanges.push(change);
      return old;
    });
    this.given.delete(key);
    const before = nb._cells;
    let a = 0;
    while (a < before.length && before[a] === list[a]) a++;
    let z = 0;
    while (z < Math.min(before.length, list.length) - a && before.at(-1 - z) === list.at(-1 - z)) z++;
    const removedCells = before.slice(a, before.length - z);
    const addedCells = list.slice(a, list.length - z);
    nb._cells = list;
    nb._own.shown = true;
    const stay = new Set(list);
    for (const c of removedCells) if (!stay.has(c)) this.drop(c);
    if (isNew) {
      this.open.set(key, nb);
      this.on.open.fire(nb);
      this.host.window.on.tabs.fire({ opened: [], closed: [], changed: this.host.window.tabs() });
      this.host.wake(`onNotebook:${type}`, 'onNotebook:*');
    } else {
      if (removedCells.length || addedCells.length) event.contentChanges.push({ range: new T.NotebookRange(a, before.length - z), removedCells, addedCells });
      if (event.contentChanges.length || event.cellChanges.length || event.metadata) this.changed(event);
    }
    nb.isDirty = dirty;
    if (kernel !== undefined) this.choose(nb, kernel);
    if (saved) this.on.save.fire(nb);
  }
  make(nb, c, from = {}) {
    const n = this.next++;
    const uri = nb.uri.with({ scheme: 'vscode-notebook-cell', fragment: `ch${String(n).padStart(7, '0')}` });
    const kind = c.kind ? (c.kind === 'markdown' ? 1 : 2) : from.kind;
    const language = c.language ?? from.languageId ?? 'plaintext';
    const doc = this.host.documents.open(uri, c.text ?? from.value ?? '', kind === 1 ? 'markdown' : language, false, nb);
    return new Cell(nb, c.id, { kind, outputs: c.outputs ? c.outputs.map(outputIn) : listed(from.outputs), metadata: c.metadata === undefined ? from.metadata : parsed(c.metadata), executionSummary: from.executionSummary }, doc);
  }
  update(cell, c) {
    const change = { cell };
    const { documents } = this.host;
    if (c.language && c.language !== cell.document.languageId && cell.kind === 2) change.document = documents.setLanguage(cell.document, c.language);
    if (c.text !== undefined && c.text !== cell.document.getText()) {
      documents.change(cell.document.uri, c.text, false);
      change.document = cell.document;
    }
    if (c.metadata !== undefined) cell.metadata = change.metadata = parsed(c.metadata);
    if (c.outputs) cell.outputs = change.outputs = c.outputs.map(outputIn);
    return Object.keys(change).length > 1 ? change : null;
  }
  changed(event) {
    event.notebook.version++;
    this.on.change.fire({ metadata: undefined, contentChanges: [], cellChanges: [], ...event });
  }
  drop(cell) {
    cell._.run?.stop();
    this.host.documents.close(cell.document.uri);
  }
  close({ uri }) {
    const key = Uri.parse(uri).toString();
    const nb = this.open.get(key);
    if (!nb) return;
    this.open.delete(key);
    this.choose(nb, null);
    if (this.active?.notebook === nb) this.front({ uri: null });
    for (const c of nb._cells) this.drop(c);
    nb.isClosed = true;
    this.on.close.fire(nb);
  }
  editor(nb) {
    nb._own.editor ??= {
      notebook: nb, selections: [new T.NotebookRange(0, Math.min(1, nb.cellCount))], visibleRanges: [new T.NotebookRange(0, nb.cellCount)], viewColumn: 1,
      get selection() {
        return this.selections[0];
      },
      set selection(r) {
        this.selections = [r];
        this.revealRange(r);
      },
      revealRange: (r) => this.host.send('moss/notebookReveal', { uri: nb.uri.toString(), cell: nb.cellAt(r.start)?._.id }),
    };
    return nb._own.editor;
  }
  editors() {
    return this.active ? [this.active] : [];
  }
  /** The notebook that you see, and the cells that you chose in it. */
  front({ uri, from = 0, to = 1 }) {
    const nb = uri ? this.open.get(Uri.parse(uri).toString()) : undefined;
    const next = nb && this.editor(nb);
    const other = next !== this.active;
    this.active = next;
    if (next && (next.selections[0].start !== from || next.selections[0].end !== to || next.selections.length > 1)) {
      next.selections = [new T.NotebookRange(from, to)];
      this.on.selection.fire({ notebookEditor: next, selections: next.selections });
    }
    if (!other) return;
    this.on.visible.fire(this.editors());
    this.on.active.fire(next);
    this.host.commandsChanged();
  }
  /** Edits of an extension: the notebook of Moss takes them, and comes back here before the answer. */
  edit(list) {
    const by = new Map();
    for (const { uri, edit } of list) by.set(uri.toString(), [...(by.get(uri.toString()) ?? []), edit]);
    return Promise.all(
      [...by].map(([uri, edits]) =>
        this.host.ask('notebookEdit', {
          uri,
          edits: edits.map((e) => {
            if (e.newNotebookMetadata) return { metadata: json(e.newNotebookMetadata) };
            if (e.newCellMetadata) return { cell: e.range.start, metadata: json(e.newCellMetadata) };
            return { from: e.range.start, to: e.range.end, cells: this.keep(uri, e.newCells ?? []) };
          }),
        }),
      ),
    ).then((done) => done.every(Boolean));
  }

  // ---- Kernels ----

  controller(ext, id, type, label, run) {
    const key = `${ext.id}/${id}`;
    if (this.controllers.has(key)) throw new Error(`notebook controller with id '${id}' ALREADY exist`);
    const on = { selected: new EventEmitter(), message: new EventEmitter() };
    const d = { label, description: undefined, detail: undefined, supportedLanguages: undefined, supportsExecutionOrder: undefined, interruptHandler: undefined, executeHandler: run ?? (() => {}) };
    const own = { key, ext, type, d, first: new Set() };
    const face = {
      id, notebookType: type, onDidChangeSelectedNotebooks: on.selected.event, onDidReceiveMessage: on.message.event, rendererScripts: [],
      postMessage: async () => false,
      asWebviewUri: (u) => u,
      createNotebookCellExecution: (cell) => this.execution(own, cell),
      updateNotebookAffinity: (nb, affinity) => {
        if (affinity === 2) own.first.add(nb.uri.toString());
        else own.first.delete(nb.uri.toString());
        this.tellKernels();
      },
      dispose: () => {
        this.controllers.delete(key);
        this.tellKernels();
      },
    };
    for (const k of Object.keys(d))
      Object.defineProperty(face, k, {
        enumerable: true,
        get: () => d[k],
        set: (v) => {
          d[k] = v;
          this.tellKernels();
        },
      });
    Object.assign(own, { face, selected: on.selected });
    this.controllers.set(key, own);
    this.tellKernels();
    return face;
  }
  tellKernels() {
    this.host.soon('kernels', () => this.host.send('moss/notebookKernels', { kernels: [...this.controllers.values()].map(({ key, ext, type, d, first }) => ({ id: key, type, label: d.label, description: d.description, ext: ext.name, languages: d.supportedLanguages ?? [], first: [...first].map((uri) => ({ uri })) })) }), 20);
  }
  choose(nb, kernel) {
    const before = nb._own.kernel;
    if (before === kernel) return;
    nb._own.kernel = kernel;
    this.controllers.get(before)?.selected.fire({ notebook: nb, selected: false });
    this.controllers.get(kernel)?.selected.fire({ notebook: nb, selected: true });
  }
  kernelOf(nb) {
    const c = this.controllers.get(nb._own.kernel);
    if (!c) throw new Error('This notebook has no kernel');
    return c;
  }
  /** Run cells: the kernel says itself when each one starts and ends. */
  run({ uri, cells }) {
    const nb = this.at(uri);
    const c = this.kernelOf(nb);
    const list = nb._cells.filter((x) => x.kind === 2 && cells.includes(x._.id));
    for (const x of list) x._.seen = false;
    const tell = (state, message) => {
      for (const x of list) if (!x._.run && !x._.seen) this.host.send('moss/notebookRun', { uri, cell: x._.id, state, message });
    };
    (async () => c.d.executeHandler.call(c.face, list, nb, c.face))().then(
      () => tell('skipped'),
      (error) => {
        this.host.failed(c.ext, error, 'running a cell');
        tell('failed', String(error?.message ?? error));
      },
    );
    return true;
  }
  async stop({ uri }) {
    const nb = this.at(uri);
    const c = this.kernelOf(nb);
    if (c.d.interruptHandler) await c.d.interruptHandler.call(c.face, nb);
    else for (const x of nb._cells) x._.run?.stop();
    return true;
  }
  execution(own, cell) {
    const nb = cell.notebook;
    if (nb._own.kernel !== own.key) throw new Error(`notebook controller is NOT associated to notebook: ${nb.uri}`);
    if (cell._.run) throw new Error(`duplicate execution for ${cell.document.uri}`);
    const source = new CancellationTokenSource();
    const uri = nb.uri.toString();
    let state = 'new';
    let order;
    let from;
    const tell = (x) => this.host.send('moss/notebookRun', { uri, cell: cell._.id, count: order, ...x });
    const put = (fill) => async (value, to) => {
      if (state !== 'on') throw new Error('Must call start before modifying cell output');
      const target = to instanceof Cell ? to : cell;
      fill(target, value, to);
      this.written.add(target);
      this.host.soon('outputs', () => this.tellOutputs(), 40);
    };
    const items = (more) => (_, value, output) => {
      if (output) output.items = [...(more ? output.items : []), ...listed(value)];
    };
    cell._.run = { stop: () => source.cancel() };
    cell._.seen = true;
    tell({ state: 'queued' });
    const clear = put((c) => (c.outputs = []));
    return {
      cell, token: source.token,
      get executionOrder() {
        return order;
      },
      set executionOrder(n) {
        order = n;
        if (state === 'on') tell({ state: 'running', at: from });
      },
      start: (at) => {
        if (state !== 'new') throw new Error('Cannot call start again');
        state = 'on';
        from = at ?? Date.now();
        cell.executionSummary = {};
        tell({ state: 'running', at: from });
      },
      end: (success, at) => {
        if (state === 'over') throw new Error('Cannot call resolve more than once');
        state = 'over';
        cell._.run = null;
        const till = at ?? Date.now();
        cell.executionSummary = { executionOrder: order, success, timing: from === undefined ? undefined : { startTime: from, endTime: till } };
        this.tellOutputs();
        tell({ state: success === false ? 'error' : success === undefined && source.token.isCancellationRequested ? 'aborted' : 'ok', at: till });
        this.changed({ notebook: nb, cellChanges: [{ cell, executionSummary: cell.executionSummary }] });
      },
      clearOutput: (to) => clear(undefined, to),
      replaceOutput: put((c, value) => (c.outputs = listed(value))),
      appendOutput: put((c, value) => (c.outputs = [...c.outputs, ...listed(value)])),
      replaceOutputItems: put(items(false)),
      appendOutputItems: put(items(true)),
    };
  }
  tellOutputs() {
    const cells = [...this.written];
    this.written.clear();
    for (const c of cells) {
      this.host.send('moss/notebookOutputs', { uri: c.notebook.uri.toString(), cell: c._.id, outputs: c.outputs.map(outputOut) });
      this.changed({ notebook: c.notebook, cellChanges: [{ cell: c, outputs: c.outputs }] });
    }
  }

  // ---- Renderers ----

  messaging(id) {
    let one = this.renderers.get(id);
    if (!one) this.renderers.set(id, (one = new EventEmitter()));
    return {
      onDidReceiveMessage: one.event,
      postMessage: async (message) => {
        const frames = [...this.frames.values()].filter((f) => f.renderer === id);
        for (const f of frames) f.web.webview.postMessage({ message });
        return frames.length > 0;
      },
    };
  }
  /** A frame in which the renderer of an extension draws an output. The same frame takes the next one. */
  async draw({ frame, renderer, item, items, metadata }) {
    const { webs } = this.host;
    let f = this.frames.get(frame);
    if (!f) {
      const x = [...this.host.extensions.values()].find((e) => listed(e.manifest.contributes?.notebookRenderer).some((r) => r?.id === renderer));
      const entry = x && listed(x.manifest.contributes.notebookRenderer).find((r) => r.id === renderer).entrypoint;
      if (typeof entry !== 'string') throw new Error('No extension draws this output');
      await this.host.wake(`onRenderer:${renderer}`);
      await webs.start();
      const web = webs.make(x, {});
      f = { web, renderer };
      this.frames.set(web.id, f);
      web.gone = () => this.frames.delete(web.id);
      web.heard.event((message) => this.renderers.get(renderer)?.fire({ editor: this.active, message }));
      web.webview.html = page(web.webview.asWebviewUri(Uri.file(path.join(x.dir, entry))).toString());
    }
    f.web.webview.postMessage({ draw: { item, items, metadata: parsed(metadata) } });
    return { id: f.web.id, url: webs.address(f.web) };
  }

  /** Moss begins again: it opens its notebooks itself. */
  again() {
    for (const nb of this.list()) this.close({ uri: nb.uri.toString() });
    this.given.clear();
    this.tellKernels();
  }
}

/** The page around a renderer: it gives it what VS Code gives, and says how high its output is. */
const page = (entry) => `<!doctype html><html><head><meta charset="utf-8"><style>body{background:transparent!important;padding:0!important;overflow-y:hidden}#o{display:flow-root}</style></head><body><div id="o"></div><script type="module">
const api=acquireVsCodeApi(),box=document.getElementById('o'),ears=new Set(),id='output';let made,stop,turn=Promise.resolve();
const say=(text)=>{const p=document.createElement('p');p.textContent=text;box.replaceChildren(p)};
const context={workspace:{isTrusted:true},settings:{lineLimit:30,outputScrolling:false,outputWordWrap:true,linkifyFilePaths:false,minimalError:false},onDidChangeSettings:()=>({dispose(){}}),getState:api.getState,setState:api.setState,getRenderer:async()=>undefined,
postMessage:api.postMessage,onDidReceiveMessage:(f,self)=>{const g=(m)=>f.call(self,m);ears.add(g);return{dispose:()=>ears.delete(g)}}};
const itemOf=(i,metadata)=>{const bytes=i.text===undefined?Uint8Array.from(atob(i.bytes),(c)=>c.charCodeAt(0)):new TextEncoder().encode(i.text);const text=()=>i.text===undefined?new TextDecoder().decode(bytes):i.text;return{id,mime:i.mime,metadata,data:()=>bytes,text,json:()=>JSON.parse(text()),blob:()=>new Blob([bytes],{type:i.mime})}};
const draw=async({item,items,metadata})=>{try{made??=(await import(${JSON.stringify(entry)})).activate(context);const r=await made;stop?.abort();stop=new AbortController();await r?.disposeOutputItem?.(id);const el=document.createElement('div');el.className='output';box.replaceChildren(el);
const one=itemOf(item,metadata);one._allOutputItems=items.map((i)=>({mime:i.mime,getItem:async()=>itemOf(i,metadata)}));await r.renderOutputItem(one,el,stop.signal)}catch(e){console.error(e);say('The extension could not draw this output: '+e.message)}};
addEventListener('message',({data})=>{if(data.draw)turn=turn.then(()=>draw(data.draw));else turn.then(()=>{for(const f of ears)f(data.message)})});
new ResizeObserver(()=>parent.postMessage({moss:'size',data:Math.ceil(box.getBoundingClientRect().height)},'*')).observe(box);
</script></body></html>`;

module.exports = { Notebooks };
