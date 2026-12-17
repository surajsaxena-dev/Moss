// What extensions expect to find beside themselves in VS Code: the comment signs of the languages, a
// TypeScript, and ripgrep. Moss writes the first, and links to the others when this computer has them.
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const C = ['//', '/*', '*/'];
const X = [null, '<!--', '-->'];
const H = ['#'];
const COMMENTS = {
  c: C, cpp: C, csharp: C, dart: C, go: C, groovy: C, java: C, javascript: C, javascriptreact: C, jsonc: C, json: C, kotlin: C, less: C, 'objective-c': C, 'objective-cpp': C, php: C, rust: C, scss: C, sass: C, swift: C, typescript: C, typescriptreact: C,
  css: [null, '/*', '*/'], fsharp: ['//', '(*', '*)'], html: X, xml: X, xsl: X, markdown: X, vue: X, svelte: X, handlebars: [null, '{{!--', '--}}'],
  dockerfile: H, dotenv: H, ignore: H, julia: ['#', '#=', '=#'], makefile: H, perl: H, python: ['#', '"""', '"""'], r: H, ruby: ['#', '=begin', '=end'], shellscript: H, toml: H, yaml: H, powershell: ['#', '<#', '#>'], properties: H, ini: [';', ';', ' '],
  lua: ['--', '--[[', ']]'], sql: ['--', '/*', '*/'], clojure: [';;'], bat: ['@REM'], vb: ["'"], restructuredtext: ['..'],
};

const exists = (f) => {
  try {
    return fs.statSync(f).isFile();
  } catch {
    return false;
  }
};
function link(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    if (fs.readlinkSync(to) === from) return;
    fs.unlinkSync(to);
  } catch {}
  try {
    fs.symlinkSync(from, to);
  } catch {}
}

function prepare(home, { root, typescript, ripgrep }) {
  const dir = path.join(home, 'extensions', 'languages');
  fs.mkdirSync(dir, { recursive: true });
  const languages = Object.entries(COMMENTS).map(([id, [line, from, to]]) => {
    const file = path.join(dir, `${id}.json`);
    fs.writeFileSync(file, JSON.stringify({ comments: { ...(line ? { lineComment: line } : {}), ...(from ? { blockComment: [from, to] } : {}) }, brackets: [['{', '}'], ['[', ']'], ['(', ')']] }));
    return { id, configuration: `./${id}.json` };
  });
  const manifest = { name: 'languages', publisher: 'vscode', displayName: 'Languages', version: '1.0.0', engines: { vscode: '*' }, contributes: { languages } };
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest));
  const ts = [root && path.join(root, 'node_modules', 'typescript'), typescript].find((d) => d && exists(path.join(d, 'lib', 'typescript.js')));
  if (ts) link(ts, path.join(home, 'extensions', 'node_modules', 'typescript'));
  const rg = [ripgrep, ...(process.env.PATH ?? '').split(path.delimiter).map((d) => path.join(d, 'rg'))].find((f) => f && exists(f));
  if (rg) for (const p of ['@vscode/ripgrep', 'vscode-ripgrep']) link(rg, path.join(home, 'node_modules', p, 'bin', 'rg'));
  return { dir, manifest };
}

/** Parts of Node that the Node of VS Code has and a newer one lost. */
function older() {
  const buffer = require('node:buffer');
  if (!buffer.SlowBuffer) {
    const SlowBuffer = function SlowBuffer(size) {
      return Buffer.allocUnsafeSlow(size);
    };
    Object.setPrototypeOf(SlowBuffer, Uint8Array);
    SlowBuffer.prototype = Buffer.prototype;
    buffer.SlowBuffer = SlowBuffer;
  }
  const util = require('node:util');
  const is = { isArray: Array.isArray, isBoolean: (v) => typeof v === 'boolean', isNull: (v) => v === null, isNullOrUndefined: (v) => v === null || v === undefined, isNumber: (v) => typeof v === 'number', isString: (v) => typeof v === 'string', isSymbol: (v) => typeof v === 'symbol', isUndefined: (v) => v === undefined, isRegExp: util.types.isRegExp, isObject: (v) => v !== null && typeof v === 'object', isDate: util.types.isDate, isError: (v) => v instanceof Error, isFunction: (v) => typeof v === 'function', isPrimitive: (v) => v === null || (typeof v !== 'object' && typeof v !== 'function'), isBuffer: Buffer.isBuffer };
  for (const [k, f] of Object.entries(is)) util[k] ??= f;
  util._extend ??= Object.assign;
  for (const k of ['F_OK', 'R_OK', 'W_OK', 'X_OK']) fs[k] ??= fs.constants[k];
}

module.exports = { prepare, older };
