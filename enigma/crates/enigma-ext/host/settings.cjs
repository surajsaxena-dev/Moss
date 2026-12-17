// The settings that an extension reads: the first values of VS Code and of the extensions, then yours
// in Moss, then the .vscode/settings.json of the project.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('./base.cjs');

/** The settings of VS Code itself that extensions ask for. */
const FIRST = {
  'editor.tabSize': 2, 'editor.insertSpaces': true, 'editor.detectIndentation': true, 'editor.formatOnSave': false, 'editor.formatOnType': false, 'editor.formatOnPaste': false,
  'editor.defaultFormatter': null, 'editor.fontSize': 12, 'editor.fontFamily': 'Menlo, Monaco, monospace', 'editor.lineHeight': 0, 'editor.wordWrap': 'off', 'editor.rulers': [], 'editor.codeLens': true,
  'editor.codeActionsOnSave': {}, 'editor.quickSuggestions': { other: 'on', comments: 'off', strings: 'off' }, 'editor.suggest.snippetsPreventQuickSuggestions': false, 'editor.inlayHints.enabled': 'on',
  'editor.semanticHighlighting.enabled': 'configuredByTheme', 'editor.linkedEditing': false, 'editor.autoClosingBrackets': 'languageDefined', 'editor.autoClosingQuotes': 'languageDefined',
  'editor.hover.enabled': true, 'editor.parameterHints.enabled': true, 'editor.minimap.enabled': false, 'editor.renderWhitespace': 'selection', 'editor.cursorStyle': 'line', 'editor.lineNumbers': 'on',
  'files.eol': 'auto', 'files.encoding': 'utf8', 'files.associations': {}, 'files.autoSave': 'off', 'files.insertFinalNewline': false, 'files.trimTrailingWhitespace': false, 'files.trimFinalNewlines': false,
  'files.exclude': { '**/.git': true, '**/.svn': true, '**/.hg': true, '**/.DS_Store': true, '**/Thumbs.db': true }, 'files.watcherExclude': { '**/.git/objects/**': true, '**/node_modules/*/**': true },
  'search.exclude': { '**/node_modules': true, '**/bower_components': true, '**/*.code-search': true }, 'search.useIgnoreFiles': true,
  'workbench.colorTheme': 'Moss', 'workbench.iconTheme': null, 'workbench.editor.enablePreview': true, 'workbench.colorCustomizations': {}, 'telemetry.telemetryLevel': 'off', 'http.proxy': '', 'http.proxyStrictSSL': true,
  'html.format.enable': true, 'css.validate': true, 'scss.validate': true, 'less.validate': true, 'javascript.validate.enable': true, 'typescript.validate.enable': true, 'typescript.tsdk': null, 'typescript.preferences.importModuleSpecifier': 'shortest',
  'emmet.includeLanguages': {}, 'emmet.excludeLanguages': [], 'git.enabled': true, 'git.path': null, 'terminal.integrated.shell.osx': null, 'terminal.integrated.env.osx': {}, 'debug.inlineValues': 'auto', 'security.workspace.trust.enabled': true,
};

/** JSON with comments and with a comma after the last item. */
function readJsonc(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      const from = i++;
      while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
      out += text.slice(from, i + 1);
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2) + 1;
      if (i === 0) break;
    } else if (c === ',' && /^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*[}\]]/.test(text.slice(i + 1, i + 4000))) continue;
    else out += c;
  }
  return JSON.parse(out);
}

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => (Array.isArray(v) ? v.map(clone) : isPlain(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)])) : v);
const BAD = new Set(['__proto__', 'constructor', 'prototype']);

function put(tree, key, value) {
  const parts = key.split('.');
  if (parts.some((p) => BAD.has(p))) return;
  let at = tree;
  for (const p of parts.slice(0, -1)) at = isPlain(at[p]) ? at[p] : (at[p] = {});
  const last = parts.at(-1);
  at[last] = isPlain(at[last]) && isPlain(value) ? merge(at[last], value) : clone(value);
}
function merge(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) if (!BAD.has(k)) out[k] = isPlain(out[k]) && isPlain(v) ? merge(out[k], v) : clone(v);
  return out;
}
/** A flat list of settings as a tree. "[python]" and "[a][b]" keep the settings of a language. */
function treeOf(flat) {
  const tree = {};
  const byLanguage = {};
  for (const [k, v] of Object.entries(flat ?? {})) {
    if (k.startsWith('[') && isPlain(v)) for (const m of k.matchAll(/\[([^\]]+)\]/g)) byLanguage[m[1]] = merge(byLanguage[m[1]] ?? {}, treeOf(v).tree);
    else put(tree, k, v);
  }
  return { tree, byLanguage };
}
const at = (tree, key) => (key ? key.split('.').reduce((o, p) => (o !== null && typeof o === 'object' && Object.hasOwn(o, p) ? o[p] : undefined), tree) : tree);

class Settings {
  constructor({ root, user, write, log }) {
    this.file = root ? path.join(root, '.vscode', 'settings.json') : null;
    this.user = user ?? {};
    this.write = write;
    this.log = log;
    this.first = { ...FIRST };
    this.given = [];
    this.onChange = new EventEmitter();
    this.project = {};
    this.readProject();
    this.build();
  }
  readProject() {
    this.project = {};
    if (!this.file) return;
    try {
      this.project = readJsonc(fs.readFileSync(this.file, 'utf8')) ?? {};
    } catch (error) {
      if (error.code !== 'ENOENT') this.log(`.vscode/settings.json: ${error.message}`);
    }
  }
  /** The settings that an extension declares, with their first values. */
  contribute(manifest) {
    const c = manifest.contributes ?? {};
    for (const part of [].concat(c.configuration ?? []))
      for (const [k, s] of Object.entries(part?.properties ?? {})) this.first[k] = 'default' in s ? s.default : { string: '', boolean: false, number: 0, integer: 0, array: [], object: {} }[[].concat(s.type)[0]] ?? null;
    if (isPlain(c.configurationDefaults)) this.given.push(c.configurationDefaults);
  }
  build() {
    const defaults = treeOf(this.first);
    for (const g of this.given) {
      const t = treeOf(g);
      defaults.tree = merge(defaults.tree, t.tree);
      for (const [l, v] of Object.entries(t.byLanguage)) defaults.byLanguage[l] = merge(defaults.byLanguage[l] ?? {}, v);
    }
    this.layers = { defaults, user: treeOf(this.user), project: treeOf(this.project) };
    this.cache = new Map();
  }
  tree(language) {
    let t = this.cache.get(language);
    if (!t) {
      const { defaults, user, project } = this.layers;
      t = merge(merge(defaults.tree, user.tree), project.tree);
      if (language) for (const l of [defaults, user, project]) if (l.byLanguage[language]) t = merge(t, l.byLanguage[language]);
      this.cache.set(language, t);
    }
    return t;
  }
  /** The settings for one language as a flat list: getConfiguration().get('[python]'). */
  language(id) {
    const out = {};
    const { defaults, user, project } = this.layers;
    const walk = (o, before) => {
      for (const [k, v] of Object.entries(o)) {
        if (isPlain(v) && !(`${before}${k}` in this.first)) walk(v, `${before}${k}.`);
        else out[`${before}${k}`] = clone(v);
      }
    };
    for (const l of [defaults, user, project]) if (l.byLanguage[id]) walk(l.byLanguage[id], '');
    return out;
  }
  get(key, language) {
    const own = /^\[([^\]]+)\]$/.exec(key ?? '');
    return own ? this.language(own[1]) : at(this.tree(language), key);
  }
  /** Something changed: tell the extensions which settings. */
  changed(keys) {
    this.build();
    const hit = (section) => keys.some((k) => k === section || k.startsWith(`${section}.`) || section.startsWith(`${k}.`) || (k.startsWith('[') && section));
    this.onChange.fire({ affectsConfiguration: (section) => !section || hit(section) });
  }
  reload() {
    const before = JSON.stringify(this.project);
    const old = this.project;
    this.readProject();
    if (JSON.stringify(this.project) !== before) this.changed([...new Set([...Object.keys(old), ...Object.keys(this.project)])]);
  }
  /** The object that getConfiguration gives. */
  view(section, language) {
    const root = clone(at(this.tree(language), section) ?? {});
    const full = (key) => [section, key].filter(Boolean).join('.');
    const self = this;
    const methods = {
      get(key, fallback) {
        const v = key ? self.get(full(key), language) : root;
        return v === undefined ? fallback : clone(v);
      },
      has: (key) => self.get(full(key), language) !== undefined,
      inspect(key) {
        const k = full(key);
        const of = (l) => clone(at(l.tree, k));
        const lang = (l) => (language ? clone(at(l.byLanguage[language], k)) : undefined);
        const { defaults, user, project } = self.layers;
        return { key: k, defaultValue: of(defaults), globalValue: of(user), workspaceValue: of(project), workspaceFolderValue: undefined, defaultLanguageValue: lang(defaults), globalLanguageValue: lang(user), workspaceLanguageValue: lang(project), workspaceFolderLanguageValue: undefined, languageIds: [] };
      },
      async update(key, value) {
        const k = full(key);
        if (value === undefined) delete self.user[k];
        else self.user[k] = clone(value);
        self.changed([k]);
        await self.write(k, value);
      },
    };
    const out = isPlain(root) ? { ...root } : {};
    for (const [k, v] of Object.entries(methods)) Object.defineProperty(out, k, { value: v, enumerable: false, writable: true, configurable: true });
    return out;
  }
}

module.exports = { Settings, readJsonc };
