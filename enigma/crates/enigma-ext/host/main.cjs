// The home of the extensions: one Node process for each project. Moss starts it, speaks with it over its
// standard input (a socket, in both directions) in the frames of the Language Server Protocol, and
// ends it. What extensions print goes to the standard output, and so into the log.
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const net = require('node:net');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pathToFileURL, fileURLToPath } = require('node:url');
const { CancellationTokenSource, Disposable, EventEmitter, Position, Range, Uri, setOnError } = require('./base.cjs');
const { Documents, Languages } = require('./documents.cjs');
const { Settings, readJsonc } = require('./settings.cjs');
const { Features, diagnostic, workspaceEdit, edit, clean } = require('./features.cjs');
const { FileSystem, Watches, find } = require('./files.cjs');
const { Window } = require('./window.cjs');
const { createApi, pythonStandIn } = require('./api.cjs');
const { prepare, older } = require('./basics.cjs');
const { Webs } = require('./web.cjs');
const { holds } = require('./when.cjs');
const { Wire } = require('./wire.cjs');
const { Debug, quote } = require('./debug.cjs');
const { Notebooks } = require('./notebooks.cjs');
const T = require('./types.cjs');

/** The version of the VS Code API that Moss offers. Extensions compare it. */
const API = '1.150.0';
/** The ids that one room gives: the ids of rooms never meet. */
const ROOM_IDS = 1e9;

const toRange = (r) => new Range(r.start.line, r.start.character, r.end.line, r.end.character);

/** The key of a binding on this Mac, its modifiers in one order: "shift+cmd+i". Keys of two steps have none. */
function keyName(k) {
  const own = process.platform === 'darwin' ? (k.mac ?? k.key) : k.key;
  if (typeof own !== 'string' || /\s/.test(own.trim())) return null;
  const parts = own.trim().toLowerCase().split(/\+(?=.)/).map((x) => (x === 'meta' ? 'cmd' : x));
  const key = parts.pop();
  return [...['ctrl', 'alt', 'shift', 'cmd'].filter((m) => parts.includes(m)), key].join('+');
}

/** Texts like "%command.title%" stand in package.nls.json. */
function named(value, words) {
  if (typeof value === 'string') return value.replace(/^%([^%]+)%$/, (m, k) => (typeof words[k] === 'string' ? words[k] : (words[k]?.message ?? m)));
  if (Array.isArray(value)) return value.map((v) => named(v, words));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, named(v, words)]));
  return value;
}
const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
};

/** What an extension keeps between two starts. */
class Memento {
  constructor(file) {
    this.file = file;
    this.data = readJson(file) ?? {};
    this.timer = null;
  }
  keys() {
    return Object.keys(this.data);
  }
  get(key, fallback) {
    return Object.hasOwn(this.data, key) ? this.data[key] : fallback;
  }
  async update(key, value) {
    if (value === undefined) delete this.data[key];
    else this.data[key] = value;
    this.timer ??= setTimeout(() => this.flush(), 200);
  }
  setKeysForSync() {}
  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(`${this.file}.new`, JSON.stringify(this.data), { mode: 0o600 });
      fs.renameSync(`${this.file}.new`, this.file);
    } catch (error) {
      console.error(`Cannot keep ${this.file}: ${error.message}`);
    }
  }
}

class Host {
  constructor(wire, init) {
    this.wire = wire;
    this.root = init.root || null;
    this.theme = init.theme;
    this.colors = init.colors;
    this.storage = init.storage;
    this.home = path.join(init.storage, '.home');
    this.apiVersion = API;
    this.session = crypto.randomUUID();
    // A project can have more than one room (one process each): the ids of each room are its own.
    this.nextId = 1 + (Number.isInteger(init.room) && init.room > 0 ? init.room : 0) * ROOM_IDS;
    this.asked = new Map();
    this.stoppable = new Map();
    this.logs = new Map();
    this.extensions = new Map();
    this.commands = new Map();
    this.contexts = new Map();
    this.collections = new Set();
    this.outer = new Map();
    this.dirtyUris = new Set();
    this.diagnosed = new EventEmitter();
    this.filed = { create: new EventEmitter(), delete: new EventEmitter(), rename: new EventEmitter() };
    this.tasks = Object.fromEntries(['start', 'end', 'startProcess', 'endProcess'].map((k) => [k, new EventEmitter()]));
    this.languages = new Languages();
    this.settings = new Settings({ root: this.root, user: init.settings, log: (t) => this.log(null, 'Moss', `${t}\n`), write: (key, value) => this.ask('setting', { key, value }) });
    this.documents = new Documents({ languages: this.languages, associations: () => this.settings.get('files.associations') ?? {}, save: (doc) => this.save(doc) });
    this.features = new Features(this);
    this.fs = new FileSystem();
    this.watches = new Watches(this.root, (t) => this.log(null, 'Moss', `${t}\n`));
    this.window = new Window(this);
    this.webs = new Webs(this);
    this.debug = new Debug(this);
    this.notebooks = new Notebooks(this);
    const saving = new Set();
    this.willSave = {
      all: saving,
      event: (fn, self, all) => {
        saving.add(fn);
        const d = new Disposable(() => saving.delete(fn));
        all?.push?.(d);
        return d;
      },
    };
    this.builtIn = this.ownCommands();
    const basics = prepare(this.home, { root: this.root, typescript: init.typescript, ripgrep: init.ripgrep });
    this.add({ id: 'vscode.languages', dir: basics.dir, name: 'Languages' });
    for (const e of init.extensions ?? []) this.add(e);
    this.settings.build();
    this.features.changed.event(() => this.soon('features', () => this.send('moss/features', {})));
    this.documents.onOpen.event((doc) => this.wake(`onLanguage:${doc.languageId}`, 'onLanguage'));
    if (this.root)
      this.watches._base(this.root).event.event(({ uri }) => {
        if (uri.fsPath === this.settings.file) this.settings.reload();
      });
  }

  // ---- The connection ----

  send(method, params) {
    this.wire.write({ method, params });
  }
  ask(kind, params, token) {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.asked.set(id, resolve);
      this.send('moss/ask', { id, kind, ...params });
      token?.onCancellationRequested?.(() => {
        if (!this.asked.delete(id)) return;
        this.send('moss/withdraw', { id });
        resolve(undefined);
      });
    });
  }
  /** Say something once, a moment later, however often it happens now. */
  soon(key, run, ms = 60) {
    this.timers ??= new Map();
    if (this.timers.has(key)) return;
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key);
        run();
      }, ms),
    );
  }
  log(ext, channel, text) {
    const key = `${ext?.id ?? ''}\n${channel}`;
    this.logs.set(key, ((this.logs.get(key) ?? '') + text).slice(-200_000));
    this.soon('logs', () => {
      for (const [k, t] of this.logs) {
        const [id, name] = k.split('\n');
        this.send('moss/log', { ext: id || undefined, channel: name, text: t });
      }
      this.logs.clear();
    });
  }
  failed(ext, error, what) {
    if (error?.name === 'Canceled' || error?.message === 'Canceled') return;
    this.log(ext, ext?.name ?? 'Moss', `[error]${what ? ` ${what}:` : ''} ${error?.stack ?? error}\n`);
  }
  relative(x) {
    const file = typeof x === 'string' ? x : x.fsPath;
    if (!this.root) return file;
    const rel = path.relative(this.root, file);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : file;
  }

  /** True for a file of the project: Moss opens it itself. */
  inside(uri) {
    return uri.scheme === 'file' && !path.isAbsolute(this.relative(uri));
  }

  // ---- The extensions ----

  add({ id, dir, name }) {
    const manifest = named(readJson(path.join(dir, 'package.json')), readJson(path.join(dir, 'package.nls.json')) ?? {});
    if (!manifest) return this.log(null, 'Moss', `${id} has no package.json that can be read.\n`);
    const x = { id, dir: fs.realpathSync(dir), name: manifest.displayName || name || id, manifest, state: manifest.main ? 'waiting' : 'data', exports: undefined, started: null };
    const host = this;
    x.face = {
      id, extensionUri: Uri.file(dir), extensionPath: dir, packageJSON: manifest, extensionKind: 1,
      get isActive() {
        return x.state === 'on' || x.state === 'data';
      },
      get exports() {
        return x.exports;
      },
      activate: async () => {
        await host.activate(x);
        return x.exports;
      },
    };
    const events = new Set(manifest.activationEvents ?? []);
    const c = manifest.contributes ?? {};
    for (const k of [].concat(c.commands ?? [])) events.add(`onCommand:${k.command}`);
    for (const l of [].concat(c.languages ?? [])) if (l?.id) events.add(`onLanguage:${l.id}`);
    for (const v of Object.values(c.views ?? {}).flat()) if (v?.id) events.add(`onView:${v.id}`);
    for (const n of [].concat(c.notebooks ?? [])) if (n?.type) events.add(`onNotebook:${n.type}`);
    for (const r of [].concat(c.notebookRenderer ?? [])) if (r?.id) events.add(`onRenderer:${r.id}`);
    x.events = events;
    this.languages.contribute(c.languages);
    this.settings.contribute(manifest);
    this.extensions.set(id.toLowerCase(), x);
  }
  extension(id, asker) {
    const x = this.extensions.get(String(id).toLowerCase());
    if (x) return x.face;
    if (String(id).toLowerCase() === 'ms-python.python' && asker) {
      this.python ??= pythonStandIn(this);
      const exports = this.python;
      return { id: 'ms-python.python', extensionUri: Uri.file(__dirname), extensionPath: __dirname, isActive: true, packageJSON: { name: 'python', publisher: 'ms-python', version: '2026.1.0' }, extensionKind: 1, exports, activate: async () => exports };
    }
    return undefined;
  }
  async wake(...events) {
    const list = [...this.extensions.values()].filter((x) => x.state === 'waiting' && events.some((e) => x.events.has(e)));
    await Promise.all(list.map((x) => this.activate(x, events[0]).catch(() => {})));
  }
  /** The folders whose files a page of an extension may show. */
  places() {
    this.ownPlaces ??= [...this.extensions.values()].map((x) => x.dir).concat(fs.realpathSync(this.storage), this.root ? fs.realpathSync(this.root) : []);
    return this.ownPlaces;
  }
  async begin() {
    await this.webs.start();
    this.tellColors();
    await this.wake('*');
    this.send('moss/ready', {});
    for (const x of this.extensions.values()) {
      if (x.state !== 'waiting' || !this.root) continue;
      for (const e of x.events) {
        if (!e.startsWith('workspaceContains:')) continue;
        const glob = e.slice(18);
        const there = /[*?{[]/.test(glob) ? (await find(this.root, glob, ['**/node_modules/**', '**/.venv/**'], 1)).length : fs.existsSync(path.join(this.root, glob));
        if (there) {
          await this.activate(x, e).catch(() => {});
          break;
        }
      }
    }
    await this.wake('onStartupFinished');
    this.send('moss/settled', {});
  }
  /** The colors that extensions name themselves, with what they look like in a dark and in a light theme. */
  tellColors() {
    const colors = [...this.extensions.values()].flatMap((x) => [].concat(x.manifest.contributes?.colors ?? []).filter((c) => c?.id && c.defaults).map((c) => ({ id: c.id, dark: c.defaults.dark, light: c.defaults.light })));
    if (colors.length) this.send('moss/colors', { colors });
  }
  /** What a save does before it writes: the kinds of "editor.codeActionsOnSave" that are on. */
  onSave(doc) {
    const s = this.settings.get('editor.codeActionsOnSave', doc.languageId);
    if (Array.isArray(s)) return s.filter((k) => typeof k === 'string');
    return Object.entries(s ?? {}).filter(([, v]) => v === true || v === 'explicit' || v === 'always').map(([k]) => k);
  }
  /** A new page of Moss knows nothing yet: say everything once more. It opens its files again itself. */
  again() {
    for (const d of this.documents.list()) if (d._shown) this.documents.close(d.uri);
    this.notebooks.again();
    this.tellColors();
    for (const x of this.extensions.values()) if (x.state !== 'data' && x.state !== 'waiting') this.tell(x);
    this.window.again();
    for (const c of this.collections) for (const k of c.map.keys()) this.dirtyUris.add(k);
    this.soon('problems', () => this.publish(), 25);
    this.send('moss/commands', {});
    this.send('moss/features', {});
  }
  tell(x) {
    this.send('moss/state', { id: x.id, state: x.state, error: x.error, ms: x.ms, why: x.why });
  }
  activate(x, why) {
    x.started ??= (async () => {
      if (x.state === 'data') return;
      x.state = 'starting';
      x.why = why;
      this.tell(x);
      const from = performance.now();
      try {
        for (const d of x.manifest.extensionDependencies ?? []) {
          const other = this.extensions.get(String(d).toLowerCase());
          if (other) await this.activate(other, x.id);
        }
        const code = await this.load(x);
        x.code = code.activate ? code : (code.default ?? code);
        x.context = this.context(x);
        x.exports = await x.code.activate?.(x.context);
        x.state = 'on';
      } catch (error) {
        x.state = 'failed';
        x.error = String(error?.message ?? error).split('\n')[0];
        this.failed(x, error, 'It did not start');
        throw error;
      } finally {
        x.ms = Math.round(performance.now() - from);
        this.tell(x);
      }
    })();
    return x.started;
  }
  load(x) {
    const main = path.join(x.dir, x.manifest.main);
    const file = [main, `${main}.js`, `${main}.cjs`, `${main}.mjs`, path.join(main, 'index.js')].find((f) => fs.statSync(f, { throwIfNoEntry: false })?.isFile());
    if (!file) throw new Error(`${x.manifest.main} is missing`);
    if (file.endsWith('.mjs') || (x.manifest.type === 'module' && !file.endsWith('.cjs'))) return import(pathToFileURL(file).href);
    return Module.createRequire(path.join(x.dir, 'package.json'))(file);
  }
  context(x) {
    const own = path.join(this.storage, x.id);
    const here = path.join(own, 'projects', crypto.createHash('sha256').update(this.root ?? '').digest('hex').slice(0, 16));
    const logs = path.join(own, 'logs');
    for (const d of [own, here, logs]) fs.mkdirSync(d, { recursive: true });
    const secrets = new Map();
    const changed = new EventEmitter();
    x.mementos = [new Memento(path.join(own, 'state.json')), new Memento(path.join(here, 'state.json'))];
    const variables = new Map();
    const set = (type) => (variable, value, options) => variables.set(variable, { type, value, options });
    const collection = { persistent: true, description: undefined, replace: set(1), append: set(2), prepend: set(3), get: (v) => variables.get(v), forEach: (fn, self) => variables.forEach((m, v) => fn.call(self, v, m, collection)), delete: (v) => variables.delete(v), clear: () => variables.clear(), [Symbol.iterator]: () => variables[Symbol.iterator](), getScoped: () => collection };
    return {
      subscriptions: [], globalState: x.mementos[0], workspaceState: x.mementos[1],
      // A password of an extension lives as long as the process: Moss does not write it to the disk.
      secrets: { get: async (k) => secrets.get(k), keys: async () => [...secrets.keys()], store: async (k, v) => (secrets.set(k, v), changed.fire({ key: k })), delete: async (k) => (secrets.delete(k), changed.fire({ key: k })), onDidChange: changed.event },
      extensionUri: Uri.file(x.dir), extensionPath: x.dir, asAbsolutePath: (p) => path.join(x.dir, p), environmentVariableCollection: collection,
      storageUri: Uri.file(here), storagePath: here, globalStorageUri: Uri.file(own), globalStoragePath: own, logUri: Uri.file(logs), logPath: logs,
      extensionMode: 1, extension: x.face, languageModelAccessInformation: { onDidChange: new EventEmitter().event, canSendRequest: () => undefined },
    };
  }
  async close() {
    this.debug.end();
    const ended = Promise.all(
      [...this.extensions.values()].map(async (x) => {
        if (x.state !== 'on') return;
        try {
          await x.code?.deactivate?.();
        } catch {}
        for (const s of x.context?.subscriptions ?? [])
          try {
            s?.dispose?.();
          } catch {}
      }),
    );
    await Promise.race([ended, new Promise((r) => setTimeout(r, 2500))]);
    for (const x of this.extensions.values()) for (const m of x.mementos ?? []) if (m.timer) m.flush();
    this.watches.close();
    this.webs.close();
  }

  // ---- Commands ----

  commandsChanged() {
    this.soon('commands', () => this.send('moss/commands', {}), 120);
  }
  value(key) {
    if (this.contexts.has(key)) return this.contexts.get(key);
    const doc = this.window.active?.document;
    const book = this.notebooks.active?.notebook;
    const uri = book?.uri ?? doc?.uri;
    if (key.startsWith('config.')) return this.settings.get(key.slice(7), doc?.languageId);
    switch (key) {
      case 'editorLangId':
      case 'resourceLangId':
        return doc?.languageId;
      case 'resourceExtname':
        return uri && path.extname(uri.path);
      case 'resourceFilename':
        return uri && path.basename(uri.path);
      case 'resourcePath':
        return uri?.fsPath;
      case 'resourceScheme':
        return uri?.scheme;
      case 'notebookType':
        return book?.notebookType;
      case 'activeEditor':
        return book && 'workbench.editor.notebook';
      case 'notebookEditorFocused':
        return Boolean(book);
      case 'notebookKernel':
        return this.notebooks.controllers.get(book?._own.kernel)?.face.id;
      case 'editorIsOpen':
      case 'editorFocus':
      case 'editorTextFocus':
      case 'textInputFocus':
        return Boolean(doc);
      case 'resourceSet':
      case 'isFileSystemResource':
        return Boolean(uri);
      case 'editorHasSelection':
        return Boolean(doc) && !this.window.active.selection.isEmpty;
      case 'inDebugMode':
        return Boolean(this.debug.active);
      case 'debugType':
        return this.debug.active?.type;
      case 'isMac':
        return process.platform === 'darwin';
      case 'isLinux':
        return process.platform === 'linux';
      case 'isWorkspaceTrusted':
      case 'virtualWorkspace':
        return key === 'isWorkspaceTrusted';
      case 'workspaceFolderCount':
        return this.root ? 1 : 0;
      case 'workbenchState':
        return this.root ? 'folder' : 'empty';
      case 'shellExecutionSupported':
      case 'processExecutionSupported':
        return true;
      case 'editorHasDocumentFormattingProvider':
        return Boolean(doc && this.features.of('Format', doc).length);
      default:
        return undefined;
    }
  }
  /** The commands that you can choose now, and the keys that belong to them. */
  listCommands() {
    const out = [];
    for (const x of this.extensions.values()) {
      if (!x.manifest.main || x.state === 'failed') continue;
      const c = x.manifest.contributes ?? {};
      const hidden = new Map([].concat(c.menus?.commandPalette ?? []).map((m) => [m.command, m.when]));
      const keys = [].concat(c.keybindings ?? []).filter((k) => k?.command).map((k) => [k.command, keyName(k)]).filter(([, key]) => key);
      const listed = new Map(keys);
      for (const k of [].concat(c.commands ?? [])) {
        if (!k?.command || !k.title) continue;
        const usable = (!hidden.has(k.command) || holds(hidden.get(k.command), (n) => this.value(n))) && holds(k.enablement, (n) => this.value(n));
        if (!usable) continue;
        out.push({ id: k.command, title: clean(typeof k.title === 'string' ? k.title : (k.title.value ?? '')), group: typeof k.category === 'string' ? k.category : (k.category?.value ?? x.name), ext: x.id, key: listed.get(k.command) });
      }
      // The other keys: for a command that no list shows, or a second key of one.
      for (const [id, key] of keys) if (!out.some((o) => o.id === id && o.key === key)) out.push({ id, title: '', group: '', ext: x.id, key });
    }
    return out;
  }
  /** The views that extensions give now, with the name of their group. */
  views() {
    const out = [];
    for (const x of this.extensions.values()) {
      if (!x.manifest.main || x.state === 'failed') continue;
      const c = x.manifest.contributes ?? {};
      const boxes = new Map(Object.values(c.viewsContainers ?? {}).flat().filter((b) => b?.id).map((b) => [b.id, b.title]));
      for (const [container, list] of Object.entries(c.views ?? {}))
        for (const v of [].concat(list))
          if (v?.id && holds(v.when, (n) => this.value(n))) out.push({ id: v.id, name: clean(v.name ?? '') || x.name, container, group: boxes.get(container) || x.name, web: v.type === 'webview', ext: x.id });
    }
    return out;
  }
  /** What the menu of an editor or of a file offers for a place. */
  menu(place) {
    const out = [];
    for (const x of this.extensions.values()) {
      if (x.state === 'failed' || !x.manifest.main) continue;
      const c = x.manifest.contributes ?? {};
      const titles = new Map([].concat(c.commands ?? []).map((k) => [k.command, k]));
      for (const m of [].concat(c.menus?.[place] ?? [])) {
        const k = titles.get(m.command);
        if (k?.title && holds(m.when, (n) => this.value(n)) && holds(k.enablement, (n) => this.value(n))) out.push({ id: m.command, title: clean(typeof k.title === 'string' ? k.title : (k.title.value ?? '')), ext: x.id, group: m.group ?? '', name: x.name });
      }
    }
    return out.sort((a, b) => a.group.localeCompare(b.group));
  }
  /** The keys of extensions: the one whose condition holds runs. */
  async press(key) {
    for (const x of this.extensions.values())
      for (const k of [].concat(x.manifest.contributes?.keybindings ?? [])) {
        if (keyName(k) === key && k.command && holds(k.when, (n) => this.value(n))) {
          await this.execute(k.command, k.args === undefined ? [] : [k.args]);
          return true;
        }
      }
    return false;
  }
  async execute(id, args = []) {
    if (!this.commands.has(id)) await this.wake(`onCommand:${id}`);
    const c = this.commands.get(id);
    if (c) return c.run(...args);
    const own = this.builtIn.get(id);
    if (own) return own(...args);
    // Each view of an extension has a command that shows it.
    const view = /^(.+)\.(focus|open|resetViewLocation|removeView|toggleVisibility)$/.exec(id);
    if (view && [...this.extensions.values()].some((x) => x.events.has(`onView:${view[1]}`))) return view[2] === 'focus' || view[2] === 'open' ? this.ask('view', { view: view[1] }) : undefined;
    const box = /^workbench\.view\.extension\.(.+)$/.exec(id);
    if (box) return this.ask('view', { container: box[1] });
    const r = await this.ask('do', { command: id, args: args.map((a) => (Uri.isUri(a) ? a.toString() : a)).filter((a) => a === undefined || ['string', 'number', 'boolean'].includes(typeof a) || a === null) });
    if (!r?.known) throw new Error(`command '${id}' not found`);
    return r.value;
  }
  ownCommands() {
    const doc = (uri) => this.documents.load(uri);
    const at = async (kind, name, uri, p, ...rest) => {
      const d = await doc(uri);
      const token = new CancellationTokenSource().token;
      return (await this.features.ask(kind, d, (x) => x[name]?.(d, ...(p ? [p] : []), ...rest, token), token)).flatMap((x) => x.r);
    };
    return new Map(
      Object.entries({
        setContext: async (key, value) => {
          if (this.contexts.get(key) === value) return;
          this.contexts.set(key, value);
          // A condition changed: other commands and views can fit now.
          this.soon('contexts', () => this.send('moss/commands', {}), 300);
        },
        'vscode.open': async (uri, options) => {
          const u = Uri.isUri(uri) ? uri : Uri.parse(String(uri));
          if (u.scheme === 'http' || u.scheme === 'https' || u.scheme === 'mailto') return this.ask('external', { url: u.toString() });
          const line = /^L?(\d+)(?:,(\d+))?/.exec(u.fragment);
          await this.window.open(u.with({ fragment: '' }), { ...(options && typeof options === 'object' ? options : {}), ...(line ? { selection: new Range(line[1] - 1, (line[2] ?? 1) - 1, line[1] - 1, (line[2] ?? 1) - 1) } : {}) });
        },
        'vscode.diff': async (left, right, title) => {
          const [a, b] = await Promise.all([doc(left), doc(right)]);
          return this.ask('diff', { title, left: a.getText(), right: b.getText(), language: b.languageId });
        },
        'workbench.action.reloadWindow': () => this.ask('restart', {}),
        'workbench.action.output.toggleOutput': async () => {},
        'editor.action.triggerSuggest': () => this.ask('do', { command: 'editor.action.triggerSuggest', args: [] }),
        'vscode.executeHoverProvider': (uri, p) => at('Hover', 'provideHover', uri, p),
        'vscode.executeDefinitionProvider': (uri, p) => at('Definition', 'provideDefinition', uri, p),
        'vscode.executeImplementationProvider': (uri, p) => at('Implementation', 'provideImplementation', uri, p),
        'vscode.executeTypeDefinitionProvider': (uri, p) => at('TypeDefinition', 'provideTypeDefinition', uri, p),
        'vscode.executeReferenceProvider': (uri, p) => at('References', 'provideReferences', uri, p, { includeDeclaration: true }),
        'vscode.executeDocumentHighlights': (uri, p) => at('Highlight', 'provideDocumentHighlights', uri, p),
        'vscode.executeDocumentSymbolProvider': (uri) => at('Symbols', 'provideDocumentSymbols', uri),
        'vscode.executeCodeLensProvider': (uri) => at('CodeLens', 'provideCodeLenses', uri),
        'vscode.executeCodeActionProvider': (uri, range, kind) => at('CodeActions', 'provideCodeActions', uri, null, range, { diagnostics: this.diagnosticsIn(uri, range), only: kind ? new T.CodeActionKind(kind) : undefined, triggerKind: 1 }),
        'vscode.executeFormatDocumentProvider': async (uri, options) => {
          const d = await doc(uri);
          const f = this.features.formatterOf('Format', d);
          return f?.provider.provideDocumentFormattingEdits(d, options ?? { tabSize: 2, insertSpaces: true }, new CancellationTokenSource().token);
        },
        'vscode.executeCompletionItemProvider': async (uri, p, triggerCharacter) => new T.CompletionList((await at('Completion', 'provideCompletionItems', uri, p)).flatMap((x) => x.items ?? x), false, triggerCharacter),
        'vscode.executeWorkspaceSymbolProvider': async (query) => {
          const token = new CancellationTokenSource().token;
          return (await this.features.ask('WorkspaceSymbols', { languageId: '', uri: Uri.file('/') }, (x) => x.provideWorkspaceSymbols(query, token), token)).flatMap((x) => x.r);
        },
      }),
    );
  }
  runTask(task, ext) {
    const x = task.execution;
    if (!x || (!x.commandLine && !x.command && !x.process)) throw new Error('Moss cannot run this kind of task yet');
    const word = (a) => (typeof a === 'string' ? a : a.value);
    const line = x.commandLine ?? [x.process ?? word(x.command), ...(x.args ?? []).map(word)].map(quote).join(' ');
    const t = this.window.terminal({ name: task.name, cwd: x.options?.cwd ?? this.root ?? undefined, env: x.options?.env }, undefined, undefined, ext);
    const execution = { task, terminate: () => t.dispose() };
    t.show(true);
    t.sendText(line);
    this.tasks.start.fire({ execution });
    const d = this.window.on.terminalClose.event((closed) => {
      if (closed !== t) return;
      d.dispose();
      this.tasks.endProcess.fire({ execution, exitCode: t.exitStatus?.code });
      this.tasks.end.fire({ execution });
    });
    return Promise.resolve(execution);
  }

  // ---- Problems ----

  collection(name, ext) {
    const map = new Map();
    const host = this;
    const own = { name: name ?? '', ext, map };
    this.collections.add(own);
    const touch = (uris) => {
      for (const u of uris) host.dirtyUris.add(u);
      host.soon('problems', () => host.publish(), 25);
    };
    const put = (uri, list) => {
      const key = uri.toString();
      if (list?.length) map.set(key, [uri, Object.freeze([...list])]);
      else map.delete(key);
      return key;
    };
    return {
      name: own.name,
      set(a, b) {
        if (!a) return this.clear();
        if (Uri.isUri(a)) return touch([put(a, b)]);
        // The same address twice in one list adds up.
        const sum = new Map();
        for (const [uri, list] of a) {
          const k = uri.toString();
          sum.set(k, [uri, list ? [...(sum.get(k)?.[1] ?? []), ...list] : []]);
        }
        touch([...sum.values()].map(([uri, list]) => put(uri, list)));
      },
      delete(uri) {
        if (map.delete(uri.toString())) touch([uri.toString()]);
      },
      clear() {
        const keys = [...map.keys()];
        map.clear();
        touch(keys);
      },
      forEach(fn, self) {
        for (const [uri, list] of map.values()) fn.call(self, uri, list, this);
      },
      get: (uri) => map.get(uri.toString())?.[1] ?? [],
      has: (uri) => map.has(uri.toString()),
      dispose() {
        this.clear();
        host.collections.delete(own);
      },
      [Symbol.iterator]: () => map.values(),
    };
  }
  publish() {
    const uris = [...this.dirtyUris];
    this.dirtyUris.clear();
    for (const key of uris) {
      const list = [...this.collections].flatMap((c) => (c.map.get(key)?.[1] ?? []).map((d) => ({ ...diagnostic(d), source: d.source ?? (c.name || c.ext?.name) })));
      this.send('textDocument/publishDiagnostics', { uri: key, diagnostics: list.slice(0, 1000) });
    }
    if (uris.length) this.diagnosed.fire({ uris: uris.map((u) => Uri.parse(u)) });
  }
  diagnosticsIn(uri, range) {
    const key = uri.toString();
    const all = [...[...this.collections].flatMap((c) => c.map.get(key)?.[1] ?? []), ...(this.outer.get(key)?.[1] ?? [])];
    return range ? all.filter((d) => d.range.intersection(range)) : all;
  }
  allDiagnostics() {
    const uris = new Map();
    for (const c of this.collections) for (const [k, [u]] of c.map) uris.set(k, u);
    for (const [k, [u]] of this.outer) uris.set(k, u);
    return [...uris.values()].map((u) => [u, this.diagnosticsIn(u)]);
  }

  // ---- Changes to texts ----

  async applyEdit(w) {
    const books = (w?._all ?? []).filter((e) => e.kind === 'notebook');
    if (books.length && !(await this.notebooks.edit(books))) return false;
    const full = workspaceEdit(w);
    const own = [];
    full.documentChanges = full.documentChanges.filter((c) => {
      const uri = c.textDocument && Uri.parse(c.textDocument.uri);
      if (!uri || uri.scheme !== 'untitled') return true;
      own.push([uri, c.edits]);
      return false;
    });
    for (const [uri, edits] of own) {
      const doc = this.documents.get(uri);
      if (doc) this.documents.change(uri, applied(doc, edits));
    }
    if (!full.documentChanges.length) return true;
    const ok = Boolean(await this.ask('applyEdit', { edit: full }));
    if (ok) for (const c of full.documentChanges) if (c.textDocument) await this.fresh(Uri.parse(c.textDocument.uri));
    return ok;
  }
  /** A text that no editor shows follows the disk. */
  async fresh(uri) {
    const doc = this.documents.get(uri);
    if (!doc || doc._shown || uri.scheme !== 'file') return;
    const text = await fs.promises.readFile(uri.fsPath, 'utf8').catch(() => null);
    if (text !== null) this.documents.change(uri, text, false);
  }
  async save(doc) {
    if (doc.uri.scheme !== 'file') return false;
    return doc._shown ? Boolean(await this.ask('save', { uri: doc.uri.toString() })) : true;
  }
  async beforeSave(doc, reason) {
    const edits = [];
    const waits = [];
    for (const fn of [...this.willSave.all])
      try {
        fn({ document: doc, reason, waitUntil: (p) => waits.push(p) });
      } catch (error) {
        this.failed(null, error, 'before saving');
      }
    const slow = new Promise((r) => setTimeout(r, 2000));
    await Promise.all(waits.map((p) => Promise.race([Promise.resolve(p).then((r) => Array.isArray(r) && edits.push(...r.filter((e) => e?.range)), (e) => this.failed(null, e, 'before saving')), slow])));
    return edits.map(edit);
  }

  // ---- What Moss says ----

  async request(method, p, token) {
    switch (method) {
      case 'moss/can':
        return this.window && this.can(p.uri);
      case 'moss/listCommands':
        return this.listCommands();
      case 'moss/views':
        return this.views();
      case 'moss/menu':
        return this.menu(p.place);
      case 'moss/key':
        return this.press(p.key);
      case 'moss/run': {
        const args = (p.args ?? []).map((a) => (a && typeof a === 'object' && typeof a.uri === 'string' ? Uri.parse(a.uri) : a));
        await this.execute(p.command, args);
        return true;
      }
      case 'moss/accept': {
        const kept = this.features.kept.get(p.key);
        const c = kept?.item?.command ?? kept?.action?.command;
        if (c?.command) await this.execute(c.command, c.arguments ?? []);
        return true;
      }
      case 'moss/runStatus': {
        const c = this.window.status.get(p.key)?.data.command;
        if (c) await this.execute(typeof c === 'string' ? c : c.command, typeof c === 'string' ? [] : (c.arguments ?? []));
        return true;
      }
      case 'moss/willSave': {
        const doc = this.documents.get(Uri.parse(p.uri));
        return doc ? this.beforeSave(doc, p.reason ?? 1) : [];
      }
      case 'moss/branch':
        await this.wake(`onView:${p.view}`);
        return this.window.branch(p.view, p.key);
      case 'moss/debugOpen':
        return this.debug.open(p);
      case 'moss/debugFirst':
        return this.debug.first(p.type);
      case 'moss/webview':
        await this.wake(`onView:${p.view}`);
        return this.webs.view(p.view);
      case 'moss/custom': {
        await this.wake(`onCustomEditor:${p.type}`);
        return this.webs.custom(p.type, await this.documents.load(Uri.parse(p.uri)));
      }
      case 'moss/notebookRead':
        return this.notebooks.read(p);
      case 'moss/notebookWrite':
        return this.notebooks.write(p);
      case 'moss/notebookRun':
        return this.notebooks.run(p);
      case 'moss/notebookStop':
        return this.notebooks.stop(p);
      case 'moss/notebookDraw':
        return this.notebooks.draw(p);
      case 'moss/runBranch': {
        const one = this.window.trees.get(p.view);
        const i = one?.items.get(p.key);
        if (!i) return false;
        one.out.selection = [i.element];
        one.on.selection.fire({ selection: [i.element] });
        const c = p.command ? { command: p.command, arguments: [i.element] } : i.item.command;
        if (c) await this.execute(c.command, c.arguments ?? []);
        return true;
      }
      default: {
        const uri = p.textDocument?.uri;
        const doc = uri ? this.documents.get(Uri.parse(uri)) : (this.window.active?.document ?? this.documents.list()[0]);
        if (!doc) return null;
        return this.features.request(method, doc, p, token);
      }
    }
  }
  can(uri) {
    const doc = this.documents.get(Uri.parse(uri));
    return doc ? { ...this.features.can(doc), onSave: this.onSave(doc) } : {};
  }
  heard(method, p) {
    const uri = p?.textDocument?.uri && Uri.parse(p.textDocument.uri);
    switch (method) {
      case 'textDocument/didOpen':
        this.documents.open(uri, p.textDocument.text)._given = p.textDocument.version;
        return;
      case 'textDocument/didChange': {
        // Moss counts its texts itself: places that go back name the text that they are for.
        const doc = this.documents.get(uri);
        if (doc) doc._given = p.textDocument.version;
        return this.documents.change(uri, p.contentChanges.at(-1).text);
      }
      case 'textDocument/didClose':
        return this.documents.close(uri);
      case 'textDocument/didSave': {
        const doc = this.documents.get(uri);
        if (!doc) return;
        if (p.text !== undefined) this.documents.change(uri, p.text, false);
        doc.isDirty = false;
        return this.documents.onSave.fire(doc);
      }
      case 'moss/editors':
        this.window.show(p);
        return this.window.tellStatus();
      case 'moss/answer': {
        const done = this.asked.get(p.id);
        this.asked.delete(p.id);
        return done?.(p.value ?? undefined);
      }
      case 'moss/quickEvent':
        return this.window.quicks.get(p.id)?._on(p);
      case 'moss/stop':
        return this.stoppable.get(p.id)?.cancel();
      case 'moss/settings': {
        const keys = [...new Set([...Object.keys(this.settings.user), ...Object.keys(p.settings)])].filter((k) => JSON.stringify(this.settings.user[k]) !== JSON.stringify(p.settings[k]));
        this.settings.user = p.settings;
        return keys.length ? this.settings.changed(keys) : undefined;
      }
      case 'moss/debugSend':
        return this.debug.tell(p.session, p.message);
      case 'moss/debugClose':
        return this.debug.ended(p.session);
      case 'moss/notebook':
        return this.notebooks.take(p);
      case 'moss/notebookClose':
        return this.notebooks.close(p);
      case 'moss/notebookFront':
        return this.notebooks.front(p);
      case 'moss/webEvent':
        return this.webs.heard(p);
      case 'moss/theme':
        this.webs.paint(p);
        this.window.theme = { kind: p.theme === 'light' ? 1 : 2 };
        return this.window.on.theme.fire(this.window.theme);
      case 'moss/focus':
        this.window.focused = p.focused;
        return this.window.on.state.fire({ focused: p.focused, active: p.focused });
      case 'moss/problems': {
        const u = Uri.parse(p.uri);
        const key = u.toString();
        const list = (p.diagnostics ?? []).map((d) => Object.assign(new T.Diagnostic(toRange(d.range), d.message, (d.severity ?? 1) - 1), { source: d.source, code: d.code, tags: d.tags }));
        if (!list.length && !this.outer.has(key)) return;
        if (list.length) this.outer.set(key, [u, list]);
        else this.outer.delete(key);
        return this.diagnosed.fire({ uris: [u] });
      }
      case 'moss/terminalEnded':
        return this.window.terminalEnded(p.id, p.code);
      case 'moss/filed':
        if (p.kind === 'rename') return this.filed.rename.fire({ files: p.files.map((f) => ({ oldUri: Uri.parse(f.from.uri), newUri: Uri.parse(f.to.uri) })) });
        return this.filed[p.kind]?.fire({ files: p.files.map((f) => Uri.parse(f.uri)) });
      case 'moss/again':
        return this.again();
    }
  }
}

/** The text of a document after some changes of it. */
function applied(doc, edits) {
  let text = doc.getText();
  const list = edits.map((e) => ({ from: doc.offsetAt(new Position(e.range.start.line, e.range.start.character)), to: doc.offsetAt(new Position(e.range.end.line, e.range.end.character)), text: e.newText }));
  for (const e of list.map((x, i) => ({ ...x, i })).sort((a, b) => b.from - a.from || b.i - a.i)) text = text.slice(0, e.from) + e.text + text.slice(e.to);
  return text;
}

// ---- The frames ---------------------------------------------------------------------------------------------

/** The way to Enigma. */
class Line extends Wire {
  write(message) {
    super.write({ jsonrpc: '2.0', ...message });
  }
}

// ---- The module "vscode" ------------------------------------------------------------------------------------------

/** Who asks for "vscode" is known by the folder of the file that asks. */
function offer(host) {
  const apis = new Map();
  const list = [...host.extensions.values()];
  const owner = (file) => list.find((x) => file && (file === x.dir || file.startsWith(`${x.dir}${path.sep}`)));
  const apiOf = (x) => {
    if (!apis.has(x.id)) apis.set(x.id, createApi(host, x));
    return apis.get(x.id);
  };
  const before = Module._load;
  Module._load = function (request, parent, ...rest) {
    if (request === 'vscode') return apiOf(owner(parent?.filename) ?? list[0]);
    if (request === 'original-fs') return fs;
    return before.call(this, request, parent, ...rest);
  };
  globalThis[Symbol.for('moss.vscode')] = (id) => apiOf(host.extensions.get(id));
  Module.registerHooks({
    resolve(specifier, context, next) {
      if (specifier !== 'vscode') return next(specifier, context);
      const x = owner(context.parentURL?.startsWith('file:') ? fileURLToPath(context.parentURL) : '') ?? list[0];
      return { url: `moss-vscode:${encodeURIComponent(x.id.toLowerCase())}`, format: 'module', shortCircuit: true };
    },
    load(url, context, next) {
      if (!url.startsWith('moss-vscode:')) return next(url, context);
      const id = decodeURIComponent(url.slice(12));
      const names = Object.keys(apiOf(host.extensions.get(id))).filter((n) => /^[A-Za-z_$][\w$]*$/.test(n));
      return { format: 'module', shortCircuit: true, source: `const api = globalThis[Symbol.for('moss.vscode')](${JSON.stringify(id)});\nexport default api;\n${names.map((n) => `export const ${n} = api.${n};`).join('\n')}\n` };
    },
  });
}

// ---- Start -----------------------------------------------------------------------------------------------------------

function start(socket) {
  process.env.VSCODE_NLS_CONFIG ??= '{"locale":"en","osLocale":"en","availableLanguages":{}}';
  process.env.VSCODE_CWD ??= process.cwd();
  process.title = 'Moss extensions';
  older();
  let host = null;
  const running = new Map();
  const exit = process.exit.bind(process);
  // An extension ends itself with deactivate, not with the process of all of them.
  process.exit = (code) => {
    console.error(`An extension asked to end the process (${code}). Moss goes on.`);
  };
  const end = async () => {
    await host?.close();
    exit(0);
  };
  const wrong = (error) => {
    const stack = String(error?.stack ?? error);
    const x = host && [...host.extensions.values()].find((e) => stack.includes(e.dir));
    if (host) host.failed(x ?? null, error);
    else console.error(stack);
  };
  process.on('uncaughtException', wrong);
  process.on('unhandledRejection', wrong);
  setOnError(wrong);
  const wire = new Line(socket, socket, async ({ id, method, params }) => {
    if (method === '$/cancelRequest') return running.get(params.id)?.cancel();
    if (id === undefined) {
      if (method === 'exit') return end();
      try {
        host?.heard(method, params);
      } catch (error) {
        wrong(error);
      }
      return;
    }
    const source = new CancellationTokenSource();
    running.set(id, source);
    try {
      let result;
      if (method === 'initialize') {
        host = new Host(wire, params);
        offer(host);
        result = { version: API, node: process.version, extensions: [...host.extensions.values()].filter((x) => x.id !== 'vscode.languages').map((x) => ({ id: x.id, name: x.name, state: x.state })) };
        setImmediate(() => host.begin().catch(wrong));
      } else if (method === 'shutdown') result = null;
      else result = await host.request(method, params ?? {}, source.token);
      wire.write({ id, result: result ?? null });
    } catch (error) {
      if (!source.token.isCancellationRequested) wrong(error);
      wire.write({ id, error: { code: source.token.isCancellationRequested ? -32800 : -32603, message: String(error?.message ?? error).slice(0, 2000) } });
    } finally {
      running.delete(id);
    }
  });
  socket.on('end', end);
  socket.on('close', end);
  socket.on('error', end);
}

module.exports = { Host, start, applied, named, readJsonc };
if (require.main === module) {
  // The way to Moss is file 0. Some extensions look at the standard input: they get an empty one.
  Object.defineProperty(process, 'stdin', { value: Readable.from([]), configurable: true, enumerable: true, writable: true });
  start(new net.Socket({ fd: 0, readable: true, writable: true }));
}
