// The open texts, as Moss has them, and the languages of files.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter, Position, Range, Uri, globToRegExp } = require('./base.cjs');

/** The languages that VS Code knows itself: their ids, the endings of their files, and whole names. */
const BUILT_IN = {
  bat: '.bat .cmd', c: '.c .i', clojure: '.clj .cljs .cljc .edn', cpp: '.cpp .cc .cxx .c++ .hpp .hh .hxx .h .ino', csharp: '.cs .csx .cake', css: '.css',
  dart: '.dart', diff: '.diff .patch', dockerfile: '.dockerfile .containerfile Dockerfile Containerfile', dotenv: '.env', fsharp: '.fs .fsi .fsx', go: '.go',
  groovy: '.groovy .gvy .gradle Jenkinsfile', handlebars: '.handlebars .hbs .hjs', html: '.html .htm .shtml .xhtml .xht .ejs', ignore: '.gitignore .npmignore .dockerignore',
  ini: '.ini .cfg', java: '.java .jav', javascript: '.js .es6 .mjs .cjs', javascriptreact: '.jsx', json: '.json .bowerrc .webmanifest .code-workspace composer.lock',
  jsonc: '.jsonc .code-snippets tsconfig.json jsconfig.json .eslintrc .eslintrc.json devcontainer.json', jsonl: '.jsonl .ndjson', julia: '.jl', kotlin: '.kt .kts', less: '.less',
  lua: '.lua', makefile: '.mk .mak Makefile makefile GNUmakefile', markdown: '.md .mkd .mdown .markdown .mdwn', 'objective-c': '.m', 'objective-cpp': '.mm', perl: '.pl .pm .pod .t',
  php: '.php .php4 .php5 .phtml', plaintext: '.txt', powershell: '.ps1 .psm1 .psd1', properties: '.properties .conf .editorconfig .gitconfig', python: '.py .pyw .pyi .rpy .ipy SConstruct',
  r: '.r .rhistory .rprofile .rt', restructuredtext: '.rst', ruby: '.rb .rbx .rjs .gemspec .rake .ru .erb Gemfile Rakefile Podfile', rust: '.rs', sass: '.sass', scss: '.scss',
  shellscript: '.sh .bash .bashrc .zsh .zshrc .profile .ksh .csh', sql: '.sql .dsql', swift: '.swift', toml: '.toml', typescript: '.ts .mts .cts', typescriptreact: '.tsx',
  vb: '.vb .bas .vbs', xml: '.xml .xsd .svg .rng .csproj .props .targets .plist .config .xaml', xsl: '.xsl .xslt', yaml: '.yaml .yml .eyaml .eyml .cff', vue: '.vue', svelte: '.svelte',
};

class Languages {
  constructor() {
    this.ids = new Set(Object.keys(BUILT_IN));
    /** [test of a file name, id], the later ones first. */
    this.rules = [];
    for (const [id, names] of Object.entries(BUILT_IN))
      for (const n of names.split(' ')) this.add(id, n.startsWith('.') && n.indexOf('.', 1) === -1 && !/rc$|ignore$/.test(n) ? { extension: n } : { name: n });
  }
  add(id, { extension, name, pattern }) {
    this.ids.add(id);
    const end = extension?.toLowerCase();
    const whole = name?.toLowerCase();
    const re = pattern ? globToRegExp(pattern.includes('/') ? pattern : `**/${pattern}`) : null;
    const weight = whole ? 3 : re ? 2 : 1;
    this.rules.unshift({ id, weight, length: end?.length ?? 0, test: (base, file) => (whole ? base === whole : re ? re.test(file) : base.endsWith(end)) });
  }
  contribute(list) {
    for (const l of Array.isArray(list) ? list : []) {
      if (typeof l?.id !== 'string') continue;
      this.ids.add(l.id);
      for (const e of l.extensions ?? []) this.add(l.id, { extension: e });
      for (const n of l.filenames ?? []) this.add(l.id, { name: n });
      for (const p of l.filenamePatterns ?? []) this.add(l.id, { pattern: p });
    }
  }
  of(file, associations = {}) {
    const base = path.basename(file).toLowerCase();
    for (const [glob, id] of Object.entries(associations)) if (globToRegExp(glob.includes('/') ? glob : `**/${glob}`).test(file)) return id;
    let best = null;
    for (const r of this.rules) if (r.test(base, file) && (!best || r.weight > best.weight || (r.weight === best.weight && r.length > best.length))) best = r;
    return best?.id ?? 'plaintext';
  }
}

const WORD = /(-?\d*\.\d\w*)|([^`~!@#%^&*()\-=+[{\]}\\|;:'",.<>/?\s]+)/g;

class TextDocument {
  constructor(store, uri, languageId, version, text) {
    this._store = store;
    this.uri = uri;
    this.languageId = languageId;
    this.version = version;
    this.isDirty = false;
    this.isClosed = false;
    this.encoding = 'utf8';
    this._set(text);
  }
  _set(text) {
    this._text = text;
    this._starts = null;
    this.eol = text.includes('\r\n') ? 2 : 1;
  }
  get _lines() {
    if (!this._starts) {
      const s = [0];
      for (let i = this._text.indexOf('\n'); i !== -1; i = this._text.indexOf('\n', i + 1)) s.push(i + 1);
      this._starts = s;
    }
    return this._starts;
  }
  get fileName() {
    return this.uri.fsPath;
  }
  get isUntitled() {
    return this.uri.scheme === 'untitled';
  }
  get lineCount() {
    return this._lines.length;
  }
  save() {
    return this._store.save(this);
  }
  _lineText(n) {
    const s = this._lines;
    const end = n + 1 < s.length ? s[n + 1] - 1 : this._text.length;
    const t = this._text.slice(s[n], end);
    return t.endsWith('\r') ? t.slice(0, -1) : t;
  }
  lineAt(at) {
    const n = typeof at === 'number' ? at : at.line;
    if (n < 0 || n >= this.lineCount || Math.floor(n) !== n) throw new Error('Illegal value for `line`');
    const text = this._lineText(n);
    const range = new Range(n, 0, n, text.length);
    const last = n + 1 >= this.lineCount;
    const first = text.search(/\S/);
    return { lineNumber: n, text, range, rangeIncludingLineBreak: last ? range : new Range(n, 0, n + 1, 0), firstNonWhitespaceCharacterIndex: first === -1 ? text.length : first, isEmptyOrWhitespace: first === -1 };
  }
  offsetAt(p) {
    const v = this.validatePosition(p);
    return this._lines[v.line] + v.character;
  }
  positionAt(offset) {
    const at = Math.max(0, Math.min(Math.floor(offset), this._text.length));
    const s = this._lines;
    let [lo, hi] = [0, s.length - 1];
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (s[mid] <= at) lo = mid;
      else hi = mid - 1;
    }
    return new Position(lo, Math.min(at - s[lo], this._lineText(lo).length));
  }
  getText(range) {
    if (!range) return this._text;
    const r = this.validateRange(range);
    return this._text.slice(this.offsetAt(r.start), this.offsetAt(r.end));
  }
  validatePosition(p) {
    if (p.line < 0) return new Position(0, 0);
    if (p.line >= this.lineCount) return new Position(this.lineCount - 1, this._lineText(this.lineCount - 1).length);
    const max = this._lineText(p.line).length;
    const c = Math.max(0, Math.min(p.character, max));
    return c === p.character && p instanceof Position ? p : new Position(p.line, c);
  }
  validateRange(r) {
    return new Range(this.validatePosition(r.start), this.validatePosition(r.end));
  }
  getWordRangeAtPosition(p, regex) {
    const at = this.validatePosition(p);
    const re = regex ? new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`) : new RegExp(WORD.source, 'g');
    for (const m of this._lineText(at.line).matchAll(re)) {
      if (!m[0]) continue;
      if (m.index > at.character) break;
      if (m.index + m[0].length >= at.character) return new Range(at.line, m.index, at.line, m.index + m[0].length);
    }
    return undefined;
  }
}

/** The one change that makes `b` from `a`: what is equal at the start and at the end stays. */
function changeOf(doc, b) {
  const a = doc._text;
  let start = 0;
  const max = Math.min(a.length, b.length);
  while (start < max && a.charCodeAt(start) === b.charCodeAt(start)) start++;
  let end = 0;
  while (end < max - start && a.charCodeAt(a.length - 1 - end) === b.charCodeAt(b.length - 1 - end)) end++;
  // A line end of two letters stays whole.
  if (start > 0 && a[start - 1] === '\r') start--;
  return { range: new Range(doc.positionAt(start), doc.positionAt(a.length - end)), rangeOffset: start, rangeLength: a.length - end - start, text: b.slice(start, b.length - end) };
}

class Documents {
  constructor({ languages, associations, save }) {
    this.languages = languages;
    this.associations = associations;
    this.save = save;
    this.all = new Map();
    this.onOpen = new EventEmitter();
    this.onClose = new EventEmitter();
    this.onChange = new EventEmitter();
    this.onSave = new EventEmitter();
    /** Texts of a scheme that an extension gives (git:, output:). */
    this.contents = new Map();
  }
  get(uri) {
    return this.all.get(uri.toString());
  }
  list() {
    return [...this.all.values()];
  }
  /** `notebook`: the text is a cell of it. */
  open(uri, text, languageId, shown = true, notebook = undefined) {
    const key = uri.toString();
    const before = this.all.get(key);
    if (before) {
      before._shown ||= shown;
      this.change(uri, text, before.isDirty);
      return before;
    }
    const doc = new TextDocument(this, uri, languageId ?? this.languages.of(uri.fsPath, this.associations()), 1, text);
    doc._shown = shown;
    if (notebook) doc.notebook = notebook;
    this.all.set(key, doc);
    this.onOpen.fire(doc);
    return doc;
  }
  change(uri, text, dirty = true) {
    const doc = this.get(uri);
    if (!doc) return;
    const was = doc.isDirty;
    doc.isDirty = dirty;
    if (doc._text === text) {
      if (was !== dirty) this.onChange.fire({ document: doc, contentChanges: [], reason: undefined });
      return;
    }
    const change = changeOf(doc, text);
    doc._set(text);
    doc.version++;
    this.onChange.fire({ document: doc, contentChanges: [change], reason: undefined });
  }
  close(uri) {
    const doc = this.get(uri);
    if (!doc) return;
    doc.isClosed = true;
    this.all.delete(uri.toString());
    this.onClose.fire(doc);
  }
  setLanguage(doc, id) {
    if (doc.languageId === id) return doc;
    this.onClose.fire(doc);
    doc.languageId = id;
    this.onOpen.fire(doc);
    return doc;
  }
  /** A text that no editor shows: from the disk, or from the extension that owns its scheme. */
  async load(uri) {
    const open = this.get(uri);
    if (open) return open;
    if (uri.scheme === 'file') return this.open(uri, await fs.promises.readFile(uri.fsPath, 'utf8'), undefined, false);
    if (uri.scheme === 'untitled') return this.open(uri, '', undefined, false);
    const give = this.contents.get(uri.scheme);
    if (!give) throw new Error(`cannot open ${uri}. Moss has no reader for "${uri.scheme}"`);
    return this.open(uri, (await give(uri)) ?? '', undefined, false);
  }
}

module.exports = { Documents, Languages, TextDocument, Uri };
