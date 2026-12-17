// The window, as extensions see it: the editors, what they ask and tell you, their status items, logs,
// decorations, terminals and trees. Moss draws all of it: here are only the objects, and what goes out.
'use strict';

const { CancellationTokenSource, Disposable, EventEmitter, Position, Range, Selection, Uri } = require('./base.cjs');
const E = require('./enums.cjs');
const T = require('./types.cjs');
const { clean, span } = require('./features.cjs');

const flat = (r) => [r.start.line, r.start.character, r.end.line, r.end.character];
const drawn = (uri) => {
  const all = uri.path + (uri.query ? `?${uri.query}` : '') + (uri.fragment ? `#${uri.fragment}` : '');
  const [, kind, body] = /^(image\/[^,]{1,60}),(.*)$/s.exec(all) ?? [];
  return kind && body.length < 128 * 1024 ? { data: `data:${kind},${/;base64$/.test(kind) ? body : encodeURIComponent(body)}` } : undefined;
};
const icon = (x, ext) => {
  if (!x) return undefined;
  if (x instanceof T.ThemeIcon || (x.id && !x.scheme)) return { id: x.id, color: x.color?.id };
  const one = typeof x === 'string' || Uri.isUri(x) ? x : (x.dark ?? x.light);
  // A picture that the extension drew itself: its bytes are in the address.
  if (one?.scheme === 'data') return drawn(one);
  const file = typeof one === 'string' ? one : one?.scheme === 'file' ? one.fsPath : undefined;
  return file ? { file, ext: ext?.id } : undefined;
};

// ---- Editors --------------------------------------------------------------------------------------------

class TextEditor {
  constructor(win, doc) {
    this._win = win;
    this.document = doc;
    this._selections = [new Selection(0, 0, 0, 0)];
    this.visibleRanges = [new Range(0, 0, Math.min(doc.lineCount - 1, 60), 0)];
    this.viewColumn = 1;
    const given = { cursorStyle: 1, lineNumbers: 1 };
    const s = (k) => win.host.settings.get(k, doc.languageId);
    this._options = new Proxy(given, {
      get: (o, k) => (k in o ? o[k] : k === 'tabSize' || k === 'indentSize' ? s('editor.tabSize') : k === 'insertSpaces' ? s('editor.insertSpaces') : undefined),
      set: (o, k, v) => {
        if (o[k] === v) return true;
        o[k] = v;
        if (k === 'tabSize' || k === 'insertSpaces' || k === 'indentSize') win.host.send('moss/editorOptions', { uri: doc.uri.toString(), tabSize: o.tabSize === 'auto' ? undefined : o.tabSize, insertSpaces: o.insertSpaces === 'auto' ? undefined : o.insertSpaces });
        return true;
      },
    });
  }
  get options() {
    return this._options;
  }
  set options(o) {
    for (const [k, v] of Object.entries(o ?? {})) this._options[k] = v;
  }
  get selections() {
    return this._selections;
  }
  set selections(list) {
    this._selections = [...list];
    this._win.host.send('moss/select', { uri: this.document.uri.toString(), selections: list.map((s) => ({ anchor: s.anchor, active: s.active })) });
  }
  get selection() {
    return this._selections[0];
  }
  set selection(s) {
    this.selections = [s];
  }
  async edit(fill) {
    const edits = [];
    fill({
      replace: (at, text) => edits.push(new T.TextEdit(at.start ? at : new Range(at, at), text)),
      insert: (at, text) => edits.push(new T.TextEdit(new Range(at, at), text)),
      delete: (r) => edits.push(new T.TextEdit(r, '')),
      setEndOfLine() {},
    });
    if (!edits.length) return true;
    const w = new T.WorkspaceEdit();
    w.set(this.document.uri, edits);
    return this._win.host.applyEdit(w);
  }
  insertSnippet(snippet, at) {
    const places = at === undefined ? this._selections : [].concat(at);
    return this._win.host.ask('snippet', { uri: this.document.uri.toString(), snippet: snippet.value, ranges: places.map((p) => span(p.start ? p : new Range(p, p))) }).then(Boolean);
  }
  setDecorations(type, list) {
    this._win.decorate(this, type, list);
  }
  revealRange(range, how = 0) {
    this._win.host.send('moss/reveal', { uri: this.document.uri.toString(), range: span(range), how });
  }
  show() {
    this._win.host.send('moss/show', { uri: this.document.uri.toString() });
  }
  hide() {}
}

// ---- What an extension asks --------------------------------------------------------------------------------------

/** A list or a field to choose from, that stays in touch with its extension while it is open. */
class Quick {
  constructor(win, kind, ext) {
    const events = { hide: new EventEmitter(), value: new EventEmitter(), accept: new EventEmitter(), button: new EventEmitter(), itemButton: new EventEmitter(), active: new EventEmitter(), selection: new EventEmitter() };
    const self = {
      kind, ext, win, events, id: 0, open: false, timer: null, sent: new Map(), next: 1,
      data: { title: undefined, step: undefined, totalSteps: undefined, enabled: true, busy: false, ignoreFocusOut: false, placeholder: undefined, prompt: undefined, value: '', buttons: [], items: [], canSelectMany: false, matchOnDescription: false, matchOnDetail: false, keepScrollPosition: false, sortByLabel: true, activeItems: [], selectedItems: [], password: false, valueSelection: undefined, validationMessage: undefined },
    };
    Object.defineProperty(this, '_', { value: self });
    for (const k of Object.keys(self.data))
      Object.defineProperty(this, k, {
        enumerable: true,
        get: () => self.data[k],
        set: (v) => {
          self.data[k] = v;
          this._update();
        },
      });
    this.onDidHide = events.hide.event;
    this.onDidChangeValue = events.value.event;
    this.onDidAccept = events.accept.event;
    this.onDidTriggerButton = events.button.event;
    if (kind === 'pick') {
      this.onDidTriggerItemButton = events.itemButton.event;
      this.onDidChangeActive = events.active.event;
      this.onDidChangeSelection = events.selection.event;
    }
  }
  _shape() {
    const s = this._;
    const d = s.data;
    const button = (b) => ({ tooltip: b.tooltip, icon: icon(b.iconPath, s.ext) });
    s.sent = new Map();
    const items = d.items.slice(0, 5000).map((raw) => {
      const i = typeof raw === 'string' ? { label: raw } : raw;
      const key = s.next++;
      s.sent.set(key, raw);
      return { key, label: clean(i.label ?? ''), description: i.description && clean(i.description), detail: i.detail && clean(i.detail), picked: d.canSelectMany ? d.selectedItems.includes(raw) || i.picked === true : d.activeItems.includes(raw), separator: i.kind === -1, always: i.alwaysShow, icon: icon(i.iconPath, s.ext), buttons: i.buttons?.map(button) };
    });
    const note = d.validationMessage;
    return {
      id: s.id, kind: s.kind, ext: s.ext?.name, title: d.title, step: d.step, steps: d.totalSteps, enabled: d.enabled, busy: d.busy, stay: d.ignoreFocusOut, placeholder: d.placeholder, prompt: d.prompt && clean(d.prompt), value: d.value, buttons: d.buttons.map(button),
      ...(s.kind === 'pick' ? { items, many: d.canSelectMany, inDescription: d.matchOnDescription, inDetail: d.matchOnDetail } : { password: d.password, selection: d.valueSelection, note: !note ? undefined : typeof note === 'string' ? { text: note, level: 'error' } : { text: note.message, level: ['', 'info', 'warning', 'error'][note.severity] ?? 'error' } }),
    };
  }
  _update() {
    const s = this._;
    if (!s.open || s.timer) return;
    s.timer = setTimeout(() => {
      s.timer = null;
      if (s.open) s.win.host.send('moss/quick', this._shape());
    }, 10);
  }
  show() {
    const s = this._;
    if (s.open) return;
    s.open = true;
    s.id = s.win.host.nextId++;
    s.win.quicks.set(s.id, this);
    s.win.host.send('moss/quick', this._shape());
  }
  hide() {
    const s = this._;
    if (!s.open) return;
    s.open = false;
    s.win.quicks.delete(s.id);
    s.win.host.send('moss/quick', { id: s.id, gone: true });
    s.events.hide.fire({ reason: 3 });
  }
  dispose() {
    this.hide();
    for (const e of Object.values(this._.events)) e.dispose();
  }
  /** What happened in the window. */
  _on({ event, value, keys, button, key }) {
    const s = this._;
    const of = (list) => (list ?? []).map((k) => s.sent.get(k)).filter((x) => x !== undefined);
    if (event === 'value') {
      s.data.value = value;
      s.events.value.fire(value);
    } else if (event === 'active') {
      s.data.activeItems = of(keys);
      s.events.active.fire(s.data.activeItems);
    } else if (event === 'selection' || event === 'accept') {
      if (value !== undefined) s.data.value = value;
      if (s.kind === 'pick' && keys) {
        s.data.selectedItems = of(keys);
        if (!s.data.canSelectMany) s.data.activeItems = s.data.selectedItems;
        s.events.selection.fire(s.data.selectedItems);
      }
      if (event === 'accept') s.events.accept.fire({ inBackground: false });
    } else if (event === 'button') {
      if (key !== undefined) s.events.itemButton.fire({ item: s.sent.get(key), button: s.sent.get(key)?.buttons?.[button] });
      else s.events.button.fire(s.data.buttons[button]);
    } else if (event === 'hide') this.hide();
  }
}

// ---- The window ------------------------------------------------------------------------------------------------

class Window {
  constructor(host) {
    this.host = host;
    this.editors = new Map();
    this.active = undefined;
    this.theme = { kind: host.theme === 'light' ? 1 : 2 };
    this.focused = true;
    this.quicks = new Map();
    this.status = new Map();
    this.terminals = [];
    this.trees = new Map();
    this.decorationTypes = new Map();
    /** What is drawn now, by text and kind. */
    this.painted = new Map();
    this.on = Object.fromEntries(['active', 'visible', 'selection', 'ranges', 'options', 'column', 'theme', 'state', 'terminalOpen', 'terminalClose', 'terminalActive', 'terminalState', 'tabs', 'tabGroups'].map((k) => [k, new EventEmitter()]));
    host.documents.onClose.event((doc) => {
      const e = this.editors.get(doc.uri.toString());
      if (!e || !doc.isClosed) return;
      this.editors.delete(doc.uri.toString());
      for (const k of this.painted.keys()) if (k.startsWith(`${doc.uri.toString()}#`)) this.painted.delete(k);
      if (this.active === e) {
        this.active = undefined;
        this.on.active.fire(undefined);
      }
      this.on.visible.fire([...this.editors.values()]);
    });
  }

  // -- Editors --

  /** Moss tells which editors are on the screen, which one is in use, and what is selected there. */
  again() {
    for (const { tell } of this.decorationTypes.values()) tell();
    for (const p of this.painted.values()) this.host.send('moss/decorate', p);
    for (const view of this.trees.keys()) this.host.send('moss/tree', { view, ready: true });
    for (const q of this.quicks.values()) this.host.send('moss/quick', q._shape());
    this.tellStatus();
  }
  show({ active, editors }) {
    const before = new Set(this.editors.keys());
    const now = new Map();
    const moved = [];
    for (const e of editors) {
      const doc = this.host.documents.get(Uri.parse(e.uri));
      if (!doc) continue;
      const key = doc.uri.toString();
      const editor = this.editors.get(key) ?? new TextEditor(this, doc);
      now.set(key, editor);
      const list = e.selections?.map((s) => new Selection(s.anchor.line, s.anchor.character, s.active.line, s.active.character));
      if (list?.length && (list.length !== editor._selections.length || list.some((s, i) => !s.anchor.isEqual(editor._selections[i].anchor) || !s.active.isEqual(editor._selections[i].active)))) {
        editor._selections = list;
        moved.push({ textEditor: editor, selections: list, kind: e.by === 'mouse' ? 2 : e.by === 'command' ? 3 : 1 });
      }
      if (e.visible) {
        const r = new Range(e.visible[0], 0, e.visible[1], 0);
        if (!editor.visibleRanges[0].isEqual(r)) {
          editor.visibleRanges = [r];
          this.on.ranges.fire({ textEditor: editor, visibleRanges: editor.visibleRanges });
        }
      }
    }
    this.editors = now;
    const next = active?.uri ? now.get(Uri.parse(active.uri).toString()) : undefined;
    const other = next !== this.active;
    this.active = next;
    const changed = now.size !== before.size || [...now.keys()].some((k) => !before.has(k));
    if (changed) this.on.visible.fire([...now.values()]);
    if (other) this.on.active.fire(next);
    if (changed || other) this.on.tabs.fire({ opened: [], closed: [], changed: this.tabs() });
    for (const m of moved) this.on.selection.fire(m);
  }
  tabs() {
    return this.group().tabs;
  }
  group() {
    const group = { isActive: true, viewColumn: 1, activeTab: undefined, tabs: [] };
    group.tabs = [...this.host.documents.all.values()]
      .filter((d) => d._shown)
      .map((d) => ({ label: d.fileName.split('/').pop(), group, input: new T.TabInputText(d.uri), isActive: this.active?.document === d, isDirty: d.isDirty, isPinned: false, isPreview: false }));
    for (const n of this.host.notebooks.list())
      if (n._own.shown) group.tabs.push({ label: n.uri.path.split('/').pop(), group, input: new T.TabInputNotebook(n.uri, n.notebookType), isActive: this.host.notebooks.active?.notebook === n, isDirty: n.isDirty, isPinned: false, isPreview: false });
    group.activeTab = group.tabs.find((t) => t.isActive);
    return group;
  }
  async open(target, a, b) {
    const o = a && typeof a === 'object' ? a : { viewColumn: a, preserveFocus: b };
    const uri = Uri.isUri(target) ? target : target.uri;
    const doc = Uri.isUri(target) ? await this.host.documents.load(uri) : target;
    const ok = await this.host.ask('open', { uri: uri.toString(), text: this.host.inside(uri) ? undefined : doc.getText(), language: doc.languageId, selection: o.selection && span(o.selection), beside: o.viewColumn === -2 || o.viewColumn > 1, keepFocus: Boolean(o.preserveFocus) });
    if (!ok) throw new Error(`Moss could not open ${uri.path}`);
    const key = uri.toString();
    if (!this.editors.has(key)) {
      doc._shown = true;
      this.editors.set(key, new TextEditor(this, doc));
      if (!o.preserveFocus) this.active = this.editors.get(key);
      this.on.visible.fire([...this.editors.values()]);
      if (!o.preserveFocus) this.on.active.fire(this.active);
    }
    return this.editors.get(key);
  }

  // -- Decorations --

  decorationType(options, ext) {
    const key = `d${this.host.nextId++}`;
    const color = (c) => (c && typeof c === 'object' ? `var(--vscode-${String(c.id).replace(/\./g, '-')})` : c);
    const look = (o) => {
      if (!o) return undefined;
      const out = {};
      for (const [k, v] of Object.entries(o)) {
        if (v === undefined || v === null || k === 'light' || k === 'dark') continue;
        if (k === 'before' || k === 'after') out[k] = look(v);
        else if (k === 'gutterIconPath' || k === 'contentIconPath') out[k] = icon(v, ext);
        else out[k] = color(v);
      }
      return out;
    };
    const tell = () => this.host.send('moss/decoration', { key, ext: ext?.id, base: look(options), light: look(options.light), dark: look(options.dark) });
    this.decorationTypes.set(key, { look, tell });
    tell();
    const win = this;
    return {
      key,
      dispose() {
        if (!win.decorationTypes.delete(key)) return;
        for (const k of win.painted.keys()) if (k.endsWith(`#${key}`)) win.painted.delete(k);
        win.host.send('moss/decoration', { key, gone: true });
      },
    };
  }
  decorate(editor, type, list) {
    const look = this.decorationTypes.get(type?.key)?.look;
    if (!look) return;
    const items = (list ?? []).slice(0, 20000).map((x) => {
      if (!x.range) return { r: flat(x) };
      const o = x.renderOptions;
      return { r: flat(x.range), hover: x.hoverMessage ? clean(x.hoverMessage) : undefined, look: o ? { base: look(o), light: look(o.light), dark: look(o.dark) } : undefined };
    });
    const uri = editor.document.uri.toString();
    const paint = { uri, version: editor.document._given, key: type.key, items };
    const at = `${uri}#${type.key}`;
    if (!items.length && !this.painted.has(at)) return;
    if (items.length) this.painted.set(at, paint);
    else this.painted.delete(at);
    this.host.send('moss/decorate', paint);
  }

  // -- Messages and questions --

  async message(level, text, rest, ext) {
    let options = {};
    let items = rest;
    if (rest[0] && typeof rest[0] === 'object' && !('title' in rest[0])) [options, ...items] = rest;
    items = items.flat().filter((x) => x !== undefined && x !== null);
    const n = await this.host.ask('message', { level, ext: ext?.name, text: String(text ?? ''), detail: options.detail, modal: Boolean(options.modal), buttons: items.map((i) => (typeof i === 'string' ? i : i.title)) });
    return typeof n === 'number' ? items[n] : undefined;
  }
  pick(list, options = {}, token, ext) {
    const q = new Quick(this, 'pick', ext);
    const { canPickMany } = options;
    Object.assign(q, { title: options.title, placeholder: options.placeHolder, ignoreFocusOut: options.ignoreFocusOut ?? false, matchOnDescription: options.matchOnDescription ?? false, matchOnDetail: options.matchOnDetail ?? false, canSelectMany: canPickMany ?? false, prompt: options.prompt, busy: true });
    return new Promise((resolve, reject) => {
      let done = false;
      const end = (v) => {
        if (done) return;
        done = true;
        resolve(v);
        q.dispose();
      };
      q.onDidHide(() => end(undefined));
      q.onDidAccept(() => end(canPickMany ? [...q.selectedItems] : q.selectedItems[0]));
      if (options.onDidSelectItem) q.onDidChangeActive((x) => x[0] !== undefined && options.onDidSelectItem(x[0]));
      token?.onCancellationRequested?.(() => end(undefined));
      q.show();
      Promise.resolve(list).then(
        (items) => {
          if (done) return;
          q.items = items ?? [];
          if (canPickMany) q.selectedItems = q.items.filter((i) => i.picked);
          q.busy = false;
        },
        (error) => {
          if (!done) reject(error);
          done = true;
          q.dispose();
        },
      );
    });
  }
  input(options = {}, token, ext) {
    const q = new Quick(this, 'input', ext);
    Object.assign(q, { title: options.title, value: options.value ?? '', valueSelection: options.valueSelection, prompt: options.prompt, placeholder: options.placeHolder, password: options.password ?? false, ignoreFocusOut: options.ignoreFocusOut ?? false });
    return new Promise((resolve) => {
      let done = false;
      const end = (v) => {
        if (done) return;
        done = true;
        resolve(v);
        q.dispose();
      };
      const check = async () => {
        const v = q.value;
        const note = await options.validateInput?.(v);
        if (q.value === v) q.validationMessage = note || undefined;
        return !note || (typeof note === 'object' && note.severity < 3);
      };
      q.onDidChangeValue(check);
      q.onDidHide(() => end(undefined));
      q.onDidAccept(async () => {
        if (await check()) end(q.value);
      });
      token?.onCancellationRequested?.(() => end(undefined));
      q.show();
    });
  }
  quick(kind, ext) {
    return new Quick(this, kind, ext);
  }
  async files(kind, options = {}) {
    const got = await this.host.ask(kind, { title: options.title, button: options.openLabel ?? options.saveLabel, folders: Boolean(options.canSelectFolders), files: options.canSelectFiles ?? !options.canSelectFolders, many: Boolean(options.canSelectMany), filters: options.filters });
    return got?.length ? (kind === 'chooseSave' ? Uri.file(got[0]) : got.map((f) => Uri.file(f))) : undefined;
  }
  async progress(options, task, ext) {
    const id = this.host.nextId++;
    const source = new CancellationTokenSource();
    const loud = options.location === 15 || options.location?.viewId;
    let percent = 0;
    const tell = (x) => this.host.send('moss/progress', { id, ext: ext?.name, title: options.title, loud: loud === true, stop: Boolean(options.cancellable), ...x });
    const timer = setTimeout(() => tell({}), 150);
    this.host.stoppable.set(id, source);
    try {
      return await task(
        {
          report(x) {
            if (typeof x?.increment === 'number') percent = Math.min(100, percent + x.increment);
            tell({ message: x?.message, percent: typeof x?.increment === 'number' ? percent : undefined });
          },
        },
        source.token,
      );
    } finally {
      clearTimeout(timer);
      this.host.stoppable.delete(id);
      tell({ done: true });
    }
  }

  // -- Status --

  statusItem(id, alignment, priority, ext, selector) {
    const win = this;
    const key = `s${this.host.nextId++}`;
    const data = { name: undefined, text: '', tooltip: undefined, color: undefined, backgroundColor: undefined, command: undefined, accessibilityInformation: undefined, detail: undefined, severity: 0, busy: false, selector };
    let shown = Boolean(selector);
    const put = () => {
      if (shown) win.status.set(key, { key, ext, id, alignment, priority, data });
      else win.status.delete(key);
      win.tellStatus();
    };
    const item = { id, alignment, priority };
    for (const k of Object.keys(data))
      Object.defineProperty(item, k, {
        enumerable: true,
        get: () => data[k],
        set: (v) => {
          if (data[k] === v) return;
          data[k] = v;
          if (shown) put();
        },
      });
    item.show = () => {
      shown = true;
      put();
    };
    item.hide = item.dispose = () => {
      shown = false;
      put();
    };
    if (shown) put();
    return item;
  }
  tellStatus() {
    this.statusTimer ??= setTimeout(() => {
      this.statusTimer = null;
      const { score } = require('./features.cjs');
      const doc = this.active?.document;
      const items = [...this.status.values()]
        .filter((s) => s.data.text && (!s.data.selector || (doc && score(s.data.selector, doc, this.host.root))))
        .sort((a, b) => (a.alignment ?? 2) - (b.alignment ?? 2) || (b.priority ?? 0) - (a.priority ?? 0))
        .map(({ key, ext, data }) => ({
          key, ext: ext?.id, name: data.name ?? ext?.name, text: clean(data.text).trim(), icon: /\$\(([a-z0-9-]+)(?:~[a-z]+)?\)/.exec(data.text)?.[1], busy: data.busy || /~spin\)/.test(data.text), detail: data.detail && clean(data.detail), tooltip: data.tooltip ? clean(data.tooltip) : undefined,
          level: data.severity === 2 || /error/i.test(data.backgroundColor?.id ?? '') ? 'error' : data.severity === 1 || /warning/i.test(data.backgroundColor?.id ?? '') ? 'warning' : undefined, command: Boolean(data.command), label: data.command?.title,
        }));
      this.host.send('moss/status', { items });
    }, 40);
  }

  // -- Logs --

  output(name, options, ext) {
    const { host } = this;
    const log = (typeof options === 'object' && options?.log) || false;
    const write = (text) => host.log(ext, name, text);
    const channel = {
      name,
      append: (t) => write(String(t)),
      appendLine: (t) => write(`${t}\n`),
      replace(t) {
        this.clear();
        write(String(t));
      },
      clear: () => host.send('moss/log', { ext: ext?.id, channel: name, clear: true }),
      show: () => host.send('moss/log', { ext: ext?.id, channel: name, show: true }),
      hide() {},
      dispose() {},
    };
    if (!log) return channel;
    const { inspect } = require('node:util');
    const line = (level, args) => write(`[${level}] ${args.map((a) => (a instanceof Error ? (a.stack ?? a.message) : typeof a === 'string' ? a : inspect(a))).join(' ')}\n`);
    return Object.assign(channel, { logLevel: 3, onDidChangeLogLevel: new EventEmitter().event, trace() {}, debug() {}, info: (...a) => line('info', a), warn: (...a) => line('warning', a), error: (...a) => line('error', a) });
  }

  // -- Terminals --

  terminal(a, shellPath, shellArgs, ext) {
    const o = a && typeof a === 'object' ? a : { name: a, shellPath, shellArgs };
    if (o.pty) throw new Error('Moss does not show terminals that an extension draws itself yet');
    const { host } = this;
    const win = this;
    const id = `t${host.nextId++}`;
    const tell = (x) => host.send('moss/terminal', { id, ...x });
    const t = {
      _id: id, name: o.name ?? ext?.name ?? 'Terminal', processId: Promise.resolve(undefined), creationOptions: o, exitStatus: undefined, state: { isInteractedWith: false, shell: undefined }, shellIntegration: undefined,
      sendText: (text, run = true) => tell({ text: run ? `${text}\r` : text }),
      show: (keep) => tell({ show: true, keepFocus: Boolean(keep) }),
      hide() {},
      dispose() {
        if (this.exitStatus) return;
        tell({ close: true });
        win.terminalEnded(id, undefined);
      },
    };
    const env = Object.fromEntries(Object.entries(o.env ?? {}).filter(([, v]) => typeof v === 'string'));
    tell({ open: true, name: t.name, uri: o.cwd ? (typeof o.cwd === 'string' ? Uri.file(o.cwd) : o.cwd).toString() : undefined, env, shell: o.shellPath, args: typeof o.shellArgs === 'string' ? [o.shellArgs] : o.shellArgs, hidden: Boolean(o.hideFromUser) });
    this.terminals.push(t);
    this.on.terminalOpen.fire(t);
    return t;
  }
  terminalEnded(id, code) {
    const t = this.terminals.find((x) => x._id === id);
    if (!t) return;
    t.exitStatus = { code, reason: 1 };
    this.terminals = this.terminals.filter((x) => x !== t);
    this.on.terminalClose.fire(t);
  }

  // -- Trees --

  tree(view, provider, options, ext) {
    const one = { view, provider, ext, items: new Map(), keys: new Map(), next: 1 };
    this.trees.set(view, one);
    const tell = () => this.host.send('moss/tree', { view });
    const on = Object.fromEntries(['expand', 'collapse', 'selection', 'visible', 'check', 'active'].map((k) => [k, new EventEmitter()]));
    one.on = on;
    const sub = provider.onDidChangeTreeData?.(tell);
    this.host.send('moss/tree', { view, ready: true });
    const state = { title: undefined, message: undefined, description: undefined, badge: undefined };
    const out = {
      selection: [], visible: false, activeItem: undefined, onDidExpandElement: on.expand.event, onDidCollapseElement: on.collapse.event, onDidChangeSelection: on.selection.event, onDidChangeVisibility: on.visible.event, onDidChangeCheckboxState: on.check.event, onDidChangeActiveItem: on.active.event,
      reveal: async () => {},
      dispose: () => {
        sub?.dispose?.();
        if (this.trees.get(view) === one) this.trees.delete(view);
      },
    };
    for (const k of Object.keys(state))
      Object.defineProperty(out, k, {
        enumerable: true,
        get: () => state[k],
        set: (v) => {
          state[k] = v;
          tell();
        },
      });
    one.out = out;
    return out;
  }
  async branch(view, key) {
    const one = this.trees.get(view);
    if (!one) return null;
    if (!key) {
      one.items.clear();
    }
    const list = (await one.provider.getChildren(key ? one.items.get(key)?.element : undefined)) ?? [];
    return {
      message: typeof one.out.message === 'string' ? one.out.message : one.out.message?.value,
      items: await Promise.all(
        list.slice(0, 2000).map(async (element) => {
          const i = await one.provider.getTreeItem(element);
          const id = `${one.next++}`;
          one.items.set(id, { element, item: i });
          const label = typeof i.label === 'string' ? i.label : (i.label?.label ?? (i.resourceUri ? i.resourceUri.path.split('/').pop() : ''));
          return { key: id, id: i.id, label, description: i.description === true ? (i.resourceUri ? this.host.relative(i.resourceUri) : undefined) : i.description || undefined, tooltip: i.tooltip ? clean(i.tooltip) : undefined, open: i.collapsibleState ?? 0, icon: icon(i.iconPath, one.ext), uri: i.resourceUri?.toString(), command: Boolean(i.command), context: i.contextValue };
        }),
      ),
    };
  }
}

module.exports = { Window, TextEditor, icon, Position, Disposable, E };
