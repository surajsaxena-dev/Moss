// The files of the project for extensions: reading and writing, searching by name, and what changes.
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Disposable, EventEmitter, Uri, globFits, globToRegExp } = require('./base.cjs');
const { FileSystemError } = require('./types.cjs');

const type = (s) => (s.isSymbolicLink() ? 64 : 0) | (s.isFile() ? 1 : s.isDirectory() ? 2 : 0);

function failure(error, uri) {
  const make = { ENOENT: 'FileNotFound', EEXIST: 'FileExists', ENOTDIR: 'FileNotADirectory', EISDIR: 'FileIsADirectory', EACCES: 'NoPermissions', EPERM: 'NoPermissions' }[error?.code];
  return make ? FileSystemError[make](uri) : error;
}

class FileSystem {
  constructor() {
    /** File systems that extensions bring, by scheme. */
    this.other = new Map();
  }
  async _do(uri, name, args, run) {
    if (uri.scheme !== 'file') {
      const p = this.other.get(uri.scheme);
      if (!p) throw FileSystemError.Unavailable(uri);
      return p[name](uri, ...args);
    }
    try {
      return await run(uri.fsPath);
    } catch (error) {
      throw failure(error, uri);
    }
  }
  stat(uri) {
    return this._do(uri, 'stat', [], async (f) => {
      const link = await fs.promises.lstat(f);
      const s = link.isSymbolicLink() ? await fs.promises.stat(f).catch(() => link) : link;
      return { type: type(s) | (link.isSymbolicLink() ? 64 : 0), ctime: s.birthtimeMs, mtime: s.mtimeMs, size: s.size };
    });
  }
  readDirectory(uri) {
    return this._do(uri, 'readDirectory', [], async (f) =>
      Promise.all((await fs.promises.readdir(f, { withFileTypes: true })).map(async (d) => [d.name, d.isSymbolicLink() ? 64 | (await fs.promises.stat(path.join(f, d.name)).then(type, () => 0)) : type(d)])),
    );
  }
  createDirectory(uri) {
    return this._do(uri, 'createDirectory', [], async (f) => void (await fs.promises.mkdir(f, { recursive: true })));
  }
  readFile(uri) {
    return this._do(uri, 'readFile', [], (f) => fs.promises.readFile(f));
  }
  writeFile(uri, content) {
    return this._do(uri, 'writeFile', [content, { create: true, overwrite: true }], async (f) => {
      await fs.promises.mkdir(path.dirname(f), { recursive: true });
      await fs.promises.writeFile(f, content);
    });
  }
  delete(uri, options = {}) {
    return this._do(uri, 'delete', [{ recursive: false, ...options }], async (f) => {
      if (options.useTrash) {
        const base = path.basename(f);
        const bin = path.join(os.homedir(), '.Trash');
        const to = fs.existsSync(path.join(bin, base)) ? `${base} ${Date.now()}` : base;
        return fs.promises.rename(f, path.join(bin, to));
      }
      const s = await fs.promises.lstat(f);
      if (s.isDirectory() && !options.recursive) return fs.promises.rmdir(f);
      await fs.promises.rm(f, { recursive: Boolean(options.recursive) });
    });
  }
  rename(from, to, options = {}) {
    return this._do(from, 'rename', [to, { overwrite: false, ...options }], async (f) => {
      if (!options.overwrite && fs.existsSync(to.fsPath)) throw FileSystemError.FileExists(to);
      await fs.promises.mkdir(path.dirname(to.fsPath), { recursive: true });
      await fs.promises.rename(f, to.fsPath);
    });
  }
  copy(from, to, options = {}) {
    return this._do(from, 'copy', [to, { overwrite: false, ...options }], async (f) => {
      await fs.promises.mkdir(path.dirname(to.fsPath), { recursive: true });
      await fs.promises.cp(f, to.fsPath, { recursive: true, force: Boolean(options.overwrite), errorOnExist: !options.overwrite });
    });
  }
  isWritableFileSystem(scheme) {
    return scheme === 'file' || this.other.has(scheme) || undefined;
  }
}

/** Every file below a folder that fits `include`. Folders that fit an `exclude` are not opened. */
async function find(root, include, excludes, max, token) {
  const base = typeof include === 'object' ? (include.baseUri?.fsPath ?? include.base) : root;
  if (!base) return [];
  const pattern = typeof include === 'object' ? include.pattern : include;
  const fits = globToRegExp(pattern);
  const out = [];
  const tests = excludes.map((e) => (typeof e === 'object' ? e.pattern : e)).filter(Boolean).map((e) => globToRegExp(e.replace(/^\//, '')));
  const not = (rel) => tests.some((t) => t.test(rel) || t.test(`${rel}/`));
  // A pattern without a star for folders needs no deeper walk than its own parts.
  const depth = pattern.includes('**') ? 60 : pattern.replace(/\{[^}]*\}/g, (g) => (g.includes('/') ? '**' : 'x')).includes('**') ? 60 : pattern.split('/').length;
  let level = [''];
  for (let d = 0; d < depth && level.length; d++) {
    const next = [];
    for (let i = 0; i < level.length; i += 32) {
      if (token?.isCancellationRequested || out.length >= max) return out.slice(0, max);
      const lists = await Promise.all(level.slice(i, i + 32).map(async (rel) => [rel, await fs.promises.readdir(path.join(base, rel), { withFileTypes: true }).catch(() => [])]));
      for (const [rel, list] of lists)
        for (const e of list) {
          const at = rel ? `${rel}/${e.name}` : e.name;
          if (e.name === '.git' || not(at)) continue;
          if (e.isDirectory()) next.push(at);
          else if ((e.isFile() || e.isSymbolicLink()) && fits.test(at)) out.push(path.join(base, at));
        }
    }
    level = next;
  }
  return out.slice(0, max);
}

/** One watch for each folder, shared by everything that looks at it. */
class Watches {
  constructor(root, log) {
    this.root = root;
    this.log = log;
    this.bases = new Map();
    this.any = new EventEmitter();
  }
  _base(dir) {
    let b = this.bases.get(dir);
    if (b) return b;
    b = { event: new EventEmitter(), seen: new Set(), waiting: new Map(), timer: null, watch: null };
    this.bases.set(dir, b);
    const flush = () => {
      b.timer = null;
      const list = [...b.waiting.keys()];
      b.waiting.clear();
      for (const file of list)
        fs.lstat(file, (error, s) => {
          const kind = error ? 'delete' : !b.seen.has(file) && Date.now() - s.birthtimeMs < 3000 ? 'create' : 'change';
          if (error) b.seen.delete(file);
          else {
            if (b.seen.size > 50000) b.seen.clear();
            b.seen.add(file);
          }
          if (kind === 'change' && s.isDirectory()) return;
          b.event.fire({ kind, uri: Uri.file(file) });
        });
    };
    try {
      b.watch = fs.watch(dir, { recursive: true, persistent: false }, (_, name) => {
        if (!name || /(^|\/)\.git\/(objects|lfs)\/|(^|\/)node_modules\/[^/]+\//.test(name)) return;
        b.waiting.set(path.join(dir, name), true);
        b.timer ??= setTimeout(flush, 60);
      });
      b.watch.on('error', () => {});
    } catch (error) {
      this.log(`Cannot watch ${dir}: ${error.message}`);
    }
    return b;
  }
  create(glob, ignoreCreate = false, ignoreChange = false, ignoreDelete = false) {
    const own = typeof glob === 'object' ? (glob.baseUri?.fsPath ?? glob.base) : path.isAbsolute(glob) ? path.dirname(glob.split(/[*?{[]/)[0] + 'x') : this.root;
    const on = { create: new EventEmitter(), change: new EventEmitter(), delete: new EventEmitter() };
    const inside = own && this.root && !path.relative(this.root, own).startsWith('..');
    const dir = inside ? this.root : own;
    const d = dir
      ? this._base(dir).event.event(({ kind, uri }) => {
          if ((kind === 'create' && ignoreCreate) || (kind === 'change' && ignoreChange) || (kind === 'delete' && ignoreDelete)) return;
          if (globFits(glob, uri.fsPath, this.root)) on[kind].fire(uri);
        })
      : null;
    return {
      ignoreCreateEvents: ignoreCreate, ignoreChangeEvents: ignoreChange, ignoreDeleteEvents: ignoreDelete, onDidCreate: on.create.event, onDidChange: on.change.event, onDidDelete: on.delete.event,
      dispose() {
        d?.dispose();
        for (const e of Object.values(on)) e.dispose();
      },
    };
  }
  close() {
    for (const b of this.bases.values()) b.watch?.close();
    this.bases.clear();
  }
}

module.exports = { FileSystem, Watches, find, Disposable };
