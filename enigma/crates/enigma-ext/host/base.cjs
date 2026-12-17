// The base of the API: events, disposables, cancellation, addresses, positions and ranges.
'use strict';

const path = require('node:path');

class Disposable {
  static from(...all) {
    return new Disposable(() => {
      for (const d of all) d?.dispose?.();
    });
  }
  constructor(run) {
    this._run = run;
  }
  dispose() {
    const run = this._run;
    this._run = undefined;
    run?.call(this);
  }
}
if (Symbol.dispose) Disposable.prototype[Symbol.dispose] = Disposable.prototype.dispose;

/** What goes wrong in a listener stays with that listener. The host gives a place to write it. */
let onError = (error) => console.error(error);
const setOnError = (fn) => {
  onError = fn;
};

class EventEmitter {
  constructor() {
    this._all = new Set();
    this.event = (listener, self, disposables) => {
      const one = { listener, self };
      this._all?.add(one);
      const d = new Disposable(() => this._all?.delete(one));
      if (Array.isArray(disposables)) disposables.push(d);
      else disposables?.add?.(d);
      return d;
    };
  }
  fire(value) {
    for (const { listener, self } of [...(this._all ?? [])])
      try {
        const r = listener.call(self, value);
        if (r && typeof r.then === 'function') r.then(undefined, onError);
      } catch (error) {
        onError(error);
      }
  }
  dispose() {
    this._all = null;
  }
}

class CancellationError extends Error {
  constructor() {
    super('Canceled');
    this.name = 'Canceled';
  }
}

class CancellationTokenSource {
  constructor(parent) {
    this._emitter = new EventEmitter();
    const self = this;
    this._cancelled = false;
    this.token = {
      get isCancellationRequested() {
        return self._cancelled;
      },
      onCancellationRequested: (fn, that, all) => {
        if (!self._cancelled) return self._emitter.event(fn, that, all);
        const t = setTimeout(() => fn.call(that), 0);
        return new Disposable(() => clearTimeout(t));
      },
    };
    parent?.onCancellationRequested?.(() => this.cancel());
  }
  cancel() {
    if (this._cancelled) return;
    this._cancelled = true;
    this._emitter.fire(undefined);
  }
  dispose(cancel = false) {
    if (cancel) this.cancel();
    this._emitter.dispose();
  }
}
const NO_CANCEL = new CancellationTokenSource().token;

// ---- Addresses -----------------------------------------------------------------------------------------

const KEEP = /[A-Za-z0-9\-._~/]/;
const encodePart = (text, slash) => {
  let out = '';
  for (const c of text)
    out += KEEP.test(c) && (slash || c !== '/') ? c : encodeURIComponent(c).replace(/[!'()*]/g, (x) => `%${x.charCodeAt(0).toString(16).toUpperCase()}`);
  return out;
};
const decodePart = (text) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text.replace(/(%[0-9A-Za-z]{2})+/g, (m) => {
      try {
        return decodeURIComponent(m);
      } catch {
        return m;
      }
    });
  }
};
const SHAPE = /^(([^:/?#]+?):)?(\/\/([^/?#]*))?([^?#]*)(\?([^#]*))?(#(.*))?/;

class Uri {
  static parse(value, strict) {
    const m = SHAPE.exec(String(value));
    if (!m) return new Uri('', '', '', '', '');
    if (strict && !m[2]) throw new Error(`Scheme is missing: ${value}`);
    return new Uri(m[2] || 'file', decodePart(m[4] ?? ''), decodePart(m[5] ?? ''), decodePart(m[7] ?? ''), decodePart(m[9] ?? ''));
  }
  static file(p) {
    let authority = '';
    let file = String(p);
    if (file.startsWith('//')) {
      const end = file.indexOf('/', 2);
      authority = end === -1 ? file.slice(2) : file.slice(2, end);
      file = end === -1 ? '/' : file.slice(end) || '/';
    }
    return new Uri('file', authority, file, '', '');
  }
  static from(c) {
    return new Uri(c.scheme, c.authority, c.path, c.query, c.fragment);
  }
  static joinPath(base, ...parts) {
    if (!base.path) throw new Error('cannot call joinPath on URI without path');
    return base.with({ path: path.posix.join(base.path, ...parts) });
  }
  static isUri(x) {
    return x instanceof Uri || (!!x && typeof x === 'object' && typeof x.scheme === 'string' && typeof x.path === 'string' && typeof x.with === 'function');
  }
  static revive(x) {
    return !x || x instanceof Uri ? x : Uri.from(x);
  }
  constructor(scheme, authority = '', p = '', query = '', fragment = '') {
    // GitLens makes its own kind of address with the parts in one object, as the inner class of VS Code takes them.
    if (scheme && typeof scheme === 'object') [scheme, authority, p, query, fragment] = [scheme.scheme, scheme.authority, scheme.path, scheme.query, scheme.fragment];
    this.scheme = scheme || 'file';
    this.authority = authority ?? '';
    const file = p ?? '';
    this.path = ['file', 'http', 'https'].includes(this.scheme) && !file.startsWith('/') ? `/${file}` : file;
    this.query = query ?? '';
    this.fragment = fragment ?? '';
  }
  get fsPath() {
    return this.authority && this.path.length > 1 && this.scheme === 'file' ? `//${this.authority}${this.path}` : this.path;
  }
  with(change) {
    const pick = (k) => (change[k] === undefined ? this[k] : (change[k] ?? ''));
    return new Uri(pick('scheme'), pick('authority'), pick('path'), pick('query'), pick('fragment'));
  }
  toString(raw = false) {
    const part = raw ? (t) => t.replace(/[?#]/g, (c) => (c === '#' ? '%23' : '%3F')) : encodePart;
    let out = this.scheme ? `${this.scheme}:` : '';
    if (this.authority || this.scheme === 'file') out += '//';
    if (this.authority) {
      const at = this.authority.lastIndexOf('@');
      const host = this.authority.slice(at + 1).toLowerCase();
      const colon = host.lastIndexOf(':');
      if (at !== -1) out += `${part(this.authority.slice(0, at), false)}@`;
      out += colon === -1 ? part(host, false) : `${part(host.slice(0, colon), false)}${host.slice(colon)}`;
    }
    out += part(this.path, true);
    if (this.query) out += `?${part(this.query, false)}`;
    if (this.fragment) out += `#${raw ? this.fragment : encodePart(this.fragment, false)}`;
    return out;
  }
  toJSON() {
    return { $mid: 1, fsPath: this.fsPath, external: this.toString(), path: this.path, scheme: this.scheme, ...(this.authority ? { authority: this.authority } : {}), ...(this.query ? { query: this.query } : {}), ...(this.fragment ? { fragment: this.fragment } : {}) };
  }
}

// ---- Places in a text --------------------------------------------------------------------------------------

class Position {
  constructor(line, character) {
    if (line < 0) throw new Error('illegal argument: line must be non-negative');
    if (character < 0) throw new Error('illegal argument: character must be non-negative');
    this.line = line;
    this.character = character;
  }
  compareTo(o) {
    return this.line - o.line || this.character - o.character;
  }
  isBefore(o) {
    return this.compareTo(o) < 0;
  }
  isBeforeOrEqual(o) {
    return this.compareTo(o) <= 0;
  }
  isAfter(o) {
    return this.compareTo(o) > 0;
  }
  isAfterOrEqual(o) {
    return this.compareTo(o) >= 0;
  }
  isEqual(o) {
    return this.compareTo(o) === 0;
  }
  translate(a, b = 0) {
    const d = a && typeof a === 'object' ? a : { lineDelta: a ?? 0, characterDelta: b };
    return new Position(this.line + (d.lineDelta ?? 0), this.character + (d.characterDelta ?? 0));
  }
  with(a, b = this.character) {
    const d = a && typeof a === 'object' ? a : { line: a, character: b };
    return new Position(d.line ?? this.line, d.character ?? this.character);
  }
  static isPosition(o) {
    return o instanceof Position || (!!o && typeof o.line === 'number' && typeof o.character === 'number');
  }
}
const pos = (o) => (o instanceof Position ? o : new Position(o.line, o.character));

class Range {
  constructor(a, b, c, d) {
    const [x, y] = typeof a === 'number' ? [new Position(a, b), new Position(c, d)] : [pos(a), pos(b)];
    [this.start, this.end] = x.isAfter(y) ? [y, x] : [x, y];
  }
  get isEmpty() {
    return this.start.isEqual(this.end);
  }
  get isSingleLine() {
    return this.start.line === this.end.line;
  }
  contains(o) {
    if (o.start) return this.contains(o.start) && this.contains(o.end);
    return this.start.isBeforeOrEqual(o) && this.end.isAfterOrEqual(o);
  }
  isEqual(o) {
    return this.start.isEqual(o.start) && this.end.isEqual(o.end);
  }
  intersection(o) {
    const start = this.start.isAfter(o.start) ? this.start : pos(o.start);
    const end = this.end.isBefore(o.end) ? this.end : pos(o.end);
    return start.isAfter(end) ? undefined : new Range(start, end);
  }
  union(o) {
    return new Range(this.start.isBefore(o.start) ? this.start : pos(o.start), this.end.isAfter(o.end) ? this.end : pos(o.end));
  }
  with(a, b = this.end) {
    const d = a && (a.start || a.end) && !(a instanceof Position) ? a : { start: a, end: b };
    return new Range(d.start ?? this.start, d.end ?? this.end);
  }
  toJSON() {
    return [this.start, this.end];
  }
}

class Selection extends Range {
  constructor(a, b, c, d) {
    const [anchor, active] = typeof a === 'number' ? [new Position(a, b), new Position(c, d)] : [pos(a), pos(b)];
    super(anchor, active);
    this.anchor = anchor;
    this.active = active;
  }
  get isReversed() {
    return this.anchor.isAfter(this.active);
  }
  toJSON() {
    return { start: this.start, end: this.end, active: this.active, anchor: this.anchor };
  }
}

// ---- Globs -----------------------------------------------------------------------------------------------------

const globs = new Map();
/** A glob of VS Code as a regular expression over a path with "/". */
function globToRegExp(glob) {
  let re = globs.get(glob);
  if (re) return re;
  let out = '';
  let depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        while (glob[i + 1] === '*') i++;
        if (glob[i + 1] === '/') {
          i++;
          out += '(?:.*/)?';
        } else out += '.*';
      } else out += '[^/]*';
    } else if (c === '?') out += '[^/]';
    else if (c === '{') {
      depth++;
      out += '(?:';
    } else if (c === '}' && depth) {
      depth--;
      out += ')';
    } else if (c === ',' && depth) out += '|';
    else if (c === '[') {
      const end = glob.indexOf(']', i + 2);
      if (end === -1) out += '\\[';
      else {
        out += `[${glob.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`;
        i = end;
      }
    } else out += c.replace(/[.+^$()|\\\]}/]/g, '\\$&');
  }
  try {
    re = new RegExp(`^${out}${')'.repeat(depth)}$`);
  } catch {
    re = /^(?!)/;
  }
  if (globs.size > 2000) globs.clear();
  globs.set(glob, re);
  return re;
}

class RelativePattern {
  constructor(base, pattern) {
    const uri = typeof base === 'string' ? Uri.file(base) : (base.uri ?? base);
    this.baseUri = uri;
    this.base = uri.fsPath;
    this.pattern = pattern;
  }
}

/** True when a file path fits a glob (a text, or a RelativePattern). */
function globFits(glob, file, root) {
  if (typeof glob === 'object') {
    const base = glob.baseUri?.fsPath ?? glob.base;
    const rel = path.relative(base, file);
    return !rel.startsWith('..') && globToRegExp(glob.pattern).test(rel);
  }
  const re = globToRegExp(glob);
  if (re.test(file)) return true;
  const rel = root ? path.relative(root, file) : file;
  return (!rel.startsWith('..') && re.test(rel)) || (!glob.includes('/') && re.test(path.basename(file)));
}

module.exports = { Disposable, EventEmitter, setOnError, CancellationError, CancellationTokenSource, NO_CANCEL, Uri, Position, Range, Selection, RelativePattern, globToRegExp, globFits };
