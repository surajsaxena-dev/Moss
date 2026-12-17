/**
 * The syntax of each kind of file in Moss. Each language loads when
 * the first file of its kind opens, so the editor starts small.
 *
 * A file gets its syntax by its exact name ("Dockerfile"), then by the start
 * of its name ("Dockerfile.dev", ".env.local"), then by its extension, in the
 * order of the language table of Rumi (langtable.ts). Each name and each
 * extension of that table has a syntax here; a test checks it.
 *
 * Most languages come from the packages of CodeMirror. A few have none, so
 * this file has a small stream parser for each: Terraform (HCL), Elixir, Zig,
 * GraphQL and the ignore files. A stream parser reads one line from left to
 * right, one token at a time. It must never throw, and each call must move
 * the stream forward. The test (test/syntax.test.ts) feeds them random text.
 *
 * A file that Moss has no syntax for can get one from an extension (extensions/grammars.ts).
 */
import { StreamLanguage, type StreamParser, type StringStream } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import { grammarOf } from './extensions/grammars.ts';

type Loader = () => Promise<Extension | null>;

/**
 * A syntax that loads on its first use and then stays. A load that fails (a
 * chunk that the network does not give) gives no colors and no error: the
 * file still opens, and the next file of this kind tries again.
 */
const lazy = (load: () => Promise<Extension>): Loader => {
  let loaded: Promise<Extension | null> | undefined;
  return () => {
    loaded ??= load().catch(() => {
      loaded = undefined;
      return null;
    });
    return loaded;
  };
};

/** A syntax from a stream parser: one of the legacy modes of CodeMirror, or one of this file. */
const streamed = <State>(load: () => Promise<StreamParser<State>>): Loader =>
  lazy(async () => StreamLanguage.define(await load()));

/** Match a regular expression (it starts with ^) at the stream. It eats the match, unless `eat` is false. */
const rx = (stream: StringStream, re: RegExp, eat = true): RegExpMatchArray | null =>
  stream.match(re, eat) as RegExpMatchArray | null;

/** A set of words, from a text with a space between the words. */
const words = (list: string): ReadonlySet<string> => new Set(list.split(' '));

/** True when the character before the word is a dot: the word is a member, as in user.name. */
const afterDot = (stream: StringStream): boolean => stream.string.charAt(stream.start - 1) === '.';

// ---------------------------------------------------------------------------
// Terraform and HCL

interface HclState {
  /**
   * What is open, from the outside to the inside: " a string, H a heredoc,
   * $ a ${ } or %{ }, and { a brace inside a $. Braces outside a $ are not
   * counted, so a file with a wrong brace cannot grow it.
   */
  open: string;
  /** The word that ends the open heredoc. */
  mark: string;
  /** Inside a block comment. */
  note: boolean;
}

const HCL_BLOCKS = words(
  'resource variable module output data locals provider terraform moved import check removed',
);
/** The first word of a reference: var.region, local.name, each.key. */
const HCL_ROOTS = words('var local module data path terraform each count self');
/** The words of a for expression and of a template directive. */
const HCL_WORDS = words('for in if else endif endfor');
/** The types of a variable: type = list(string). */
const HCL_TYPES = words('string number bool list set map object tuple any');
/** The text of a string or of a heredoc, up to the next ${ or %{. "$${" and "%%{" are text. */
const HCL_STRING = /^(?:[^"\\$%]|\\.|\$\$(?=\{)|%%(?=\{)|[$%](?!\{))+/;
const HCL_HEREDOC = /^(?:[^$%]|\$\$(?=\{)|%%(?=\{)|[$%](?!\{))+/;
/** After the type of a block: its labels, and then the brace. */
const HCL_HEAD = /^(?:\s+[A-Za-z_][\w-]*|\s*"[^"]*")*\s*\{/;

const hclPush = (s: HclState, c: string): void => {
  if (s.open.length < 40) s.open += c;
};
const hclPop = (s: HclState): void => {
  s.open = s.open.slice(0, -1);
};

function hclNote(stream: StringStream, s: HclState): string {
  if (rx(stream, /^.*?\*\//)) s.note = false;
  else stream.skipToEnd();
  return 'comment';
}

function hclText(stream: StringStream, s: HclState, quoted: boolean): string {
  if (rx(stream, quoted ? HCL_STRING : HCL_HEREDOC)) return 'string';
  if (rx(stream, /^[$%]\{/)) {
    hclPush(s, '$');
    return 'meta';
  }
  if (quoted && stream.eat('"')) hclPop(s);
  else stream.next(); // a backslash at the end of the line
  return 'string';
}

function hclWord(stream: StringStream, s: HclState): string {
  const word = stream.current();
  if (afterDot(stream)) return 'propertyName';
  // A name before "=" is an attribute or a key of an object, in a block or in a line.
  if (rx(stream, /^\s*=(?![=>])/, false)) return 'propertyName';
  // The first word of a line, with its labels and a brace, is the type of a block.
  if (s.open === '' && stream.column() === stream.indentation() && rx(stream, HCL_HEAD, false))
    return HCL_BLOCKS.has(word) ? 'keyword' : 'typeName';
  if (word === 'true' || word === 'false') return 'bool';
  if (word === 'null') return 'null';
  if (HCL_WORDS.has(word)) return 'keyword';
  if (HCL_TYPES.has(word)) return 'typeName';
  if (stream.match('(', false)) return 'variableName.function';
  return HCL_ROOTS.has(word) ? 'variableName.standard' : 'variableName';
}

const hcl: StreamParser<HclState> = {
  name: 'hcl',
  startState: () => ({ open: '', mark: '', note: false }),
  languageData: { commentTokens: { line: '#', block: { open: '/*', close: '*/' } } },
  token(stream, s) {
    if (s.note) return hclNote(stream, s);
    // A string does not go over the end of its line.
    if (stream.sol() && s.open.endsWith('"')) hclPop(s);
    const top = s.open.slice(-1);
    if (top === 'H') {
      if (stream.sol() && stream.string.trim() === s.mark) {
        stream.skipToEnd();
        hclPop(s);
        return 'meta';
      }
      return hclText(stream, s, false);
    }
    if (top === '"') return hclText(stream, s, true);
    if (stream.eatSpace()) return null;
    const c = stream.peek();
    if (c === '#' || stream.match('//', false)) {
      stream.skipToEnd();
      return 'comment';
    }
    if (stream.match('/*')) {
      s.note = true;
      return hclNote(stream, s);
    }
    if (c === '"') {
      stream.next();
      hclPush(s, '"');
      return 'string';
    }
    const heredoc = rx(stream, /^<<-?([A-Za-z_][\w-]*)\s*$/);
    if (heredoc) {
      s.mark = heredoc[1] ?? '';
      hclPush(s, 'H');
      return 'meta';
    }
    if (c === '{') {
      stream.next();
      if (s.open) hclPush(s, '{');
      return null;
    }
    if (c === '}') {
      stream.next();
      const closed = s.open.slice(-1);
      hclPop(s);
      return closed === '$' ? 'meta' : null;
    }
    if (rx(stream, /^(?:0x[\da-f]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?)/i)) return 'number';
    if (rx(stream, /^[A-Za-z_][\w-]*/)) return hclWord(stream, s);
    stream.next();
    return null;
  },
};

// ---------------------------------------------------------------------------
// Elixir

interface ExState {
  /**
   * What is open, from the outside to the inside. A text is its kind (the
   * keys of EX_TEXT) and its end, for example `q"` or `r/`. `i` is a #{ }
   * and `b` a brace inside it.
   */
  open: string[];
  /** The last word started a definition: f a function, m a module. */
  def: string;
}

/** The texts: [color, it has interpolation, it is a sigil (it has modifiers after its end)]. */
const EX_TEXT: Readonly<Record<string, readonly [string, boolean, boolean]>> = {
  q: ['string', true, false], // "…", '…' and the heredocs
  a: ['atom', true, false], // :"…"
  s: ['string.special', true, true], // ~s(…)
  S: ['string.special', false, true], // ~S(…)
  r: ['regexp', true, true], // ~r/…/
  R: ['regexp', false, true], // ~R/…/
};
const EX_CLOSE: Readonly<Record<string, string>> = { '(': ')', '[': ']', '{': '}', '<': '>' };
/** The words that start a definition with a name. */
const EX_DEFS = words('def defp defmacro defmacrop defguard defguardp defdelegate');
const EX_MODS = words('defmodule defprotocol defimpl');
const EX_DEFINERS = words('defstruct defexception defoverridable');
const EX_CONTROL = words(
  'if unless else case cond with for receive after try catch rescue raise throw',
);
const EX_MODULE = words('import alias require use');
const EX_OPERATORS = words('and or not in when');
const EX_KEYWORDS = words('do end fn quote unquote unquote_splicing');
const EX_SPECIAL = words('__MODULE__ __ENV__ __DIR__ __CALLER__ __STACKTRACE__');

const exPush = (s: ExState, entry: string): void => {
  if (s.open.length < 40) s.open.push(entry);
};

/** The rest of a text, up to its end, a #{ or the end of the line. */
function exText(
  stream: StringStream,
  s: ExState,
  top: string,
  [color, interpolation, sigil]: readonly [string, boolean, boolean],
): string {
  const end = top.slice(1);
  while (!stream.eol()) {
    if (stream.match(end, false)) {
      if (stream.pos > stream.start) return color; // the text first, and its end in the next token
      stream.match(end);
      s.open.pop();
      if (sigil) stream.eatWhile(/[A-Za-z]/); // the modifiers: ~r/x/i
      return color;
    }
    const ch = stream.next();
    if (ch === '\\') stream.next();
    else if (interpolation && ch === '#' && stream.peek() === '{') {
      stream.backUp(1);
      if (stream.pos > stream.start) return color;
      stream.match('#{');
      exPush(s, 'i');
      return 'meta';
    }
  }
  return color;
}

function exWord(stream: StringStream, s: ExState, def: string): string {
  const word = stream.current();
  // A member can have the name of a keyword: event.end, Kernel.if(a, b).
  if (afterDot(stream)) return stream.match('(', false) ? 'variableName.function' : 'propertyName';
  if (EX_DEFS.has(word)) {
    s.def = 'f';
    return 'definitionKeyword';
  }
  if (EX_MODS.has(word)) {
    s.def = 'm';
    return 'definitionKeyword';
  }
  if (EX_DEFINERS.has(word)) return 'definitionKeyword';
  if (EX_CONTROL.has(word)) return 'controlKeyword';
  if (EX_MODULE.has(word)) return 'moduleKeyword';
  if (EX_OPERATORS.has(word)) return 'operatorKeyword';
  if (EX_KEYWORDS.has(word)) return 'keyword';
  if (word === 'true' || word === 'false') return 'bool';
  if (word === 'nil') return 'null';
  if (EX_SPECIAL.has(word)) return 'self';
  if (def === 'f') return 'variableName.function.definition';
  return stream.match('(', false) ? 'variableName.function' : 'variableName';
}

const elixir: StreamParser<ExState> = {
  name: 'elixir',
  startState: () => ({ open: [], def: '' }),
  languageData: { commentTokens: { line: '#' } },
  token(stream, s) {
    const top = s.open[s.open.length - 1] ?? '';
    const text = EX_TEXT[top.charAt(0)];
    if (text) return exText(stream, s, top, text);
    if (stream.eatSpace()) return null;
    const def = s.def;
    s.def = '';
    const c = stream.peek();
    if (c === '#') {
      stream.skipToEnd();
      return 'comment';
    }
    if (c === '"' || c === "'") {
      const triple = c.repeat(3);
      const end = stream.match(triple) ? triple : c;
      if (end === c) stream.next();
      exPush(s, `q${end}`);
      return 'string';
    }
    if (c === '~') {
      const sigil = rx(stream, /^~([A-Za-z]+)(?=["'/|([{<])/);
      if (sigil) {
        const name = sigil[1] ?? '';
        const open = stream.next() as string;
        const end =
          (open === '"' || open === "'") && stream.match(open.repeat(2))
            ? open.repeat(3)
            : (EX_CLOSE[open] ?? open);
        const raw = name !== name.toLowerCase();
        const regexp = name.toLowerCase() === 'r';
        exPush(s, (regexp ? (raw ? 'R' : 'r') : raw ? 'S' : 's') + end);
        return regexp ? 'regexp' : 'string.special';
      }
    }
    if (c === ':') {
      const quoted = rx(stream, /^:(["'])/);
      if (quoted) {
        exPush(s, `a${quoted[1]}`);
        return 'atom';
      }
      if (stream.match('::')) return null;
      if (rx(stream, /^:(?:[A-Za-z_]\w*[?!]?|[<>=!+\-*/|&^~@%]+)/)) return 'atom';
    }
    if (c === '@' && rx(stream, /^@[A-Za-z_]\w*/)) return 'meta';
    if (c === '{') {
      stream.next();
      if (s.open.length) exPush(s, 'b');
      return null;
    }
    if (c === '}') {
      stream.next();
      return s.open.pop() === 'i' ? 'meta' : null;
    }
    if (
      rx(
        stream,
        /^(?:0[xX][\da-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)/,
      )
    )
      return 'number';
    if (c === '?' && rx(stream, /^\?(?:\\.|\S)/)) return 'string';
    // A key of a keyword list: [do: 1, else: 2], %{name: "x"}.
    if (rx(stream, /^[A-Za-z_]\w*[?!]?:(?!:)/)) return 'atom';
    if (rx(stream, /^[A-Z]\w*(?:\.[A-Z]\w*)*/)) {
      return def === 'm' ? 'className.definition' : 'typeName';
    }
    if (rx(stream, /^[a-z_]\w*[?!]?/)) return exWord(stream, s, def);
    stream.next();
    return null;
  },
};

// ---------------------------------------------------------------------------
// Zig

interface ZigState {
  /** The last word was fn: the next name is a function. */
  fn: boolean;
}

const ZIG_CONTROL = words(
  'if else switch while for break continue return try catch orelse defer errdefer suspend resume await async nosuspend unreachable',
);
const ZIG_KEYWORDS = words(
  'pub const var struct enum union error opaque comptime inline noinline extern export packed align allowzero anytype anyframe asm callconv addrspace linksection threadlocal volatile noalias test usingnamespace and or',
);
/** The types of the language: u8, i32, f64, usize, bool, void, type, c_int... */
const ZIG_TYPES =
  /^(?:[iu]\d+|f(?:16|32|64|80|128)|c_(?:u?short|u?int|u?long|ulonglong|longlong|char|longdouble)|isize|usize|bool|void|noreturn|type|anyerror|anyopaque|comptime_int|comptime_float)$/;

const zig: StreamParser<ZigState> = {
  name: 'zig',
  startState: () => ({ fn: false }),
  languageData: { commentTokens: { line: '//' } },
  token(stream, s) {
    if (stream.eatSpace()) return null;
    const afterFn = s.fn;
    s.fn = false;
    const c = stream.peek();
    if (stream.match('//')) {
      stream.skipToEnd();
      return 'comment';
    }
    // A line of a multiline string: \\ up to the end of the line.
    if (stream.match('\\\\')) {
      stream.skipToEnd();
      return 'string';
    }
    if (c === '"') {
      rx(stream, /^"(?:[^"\\]|\\.)*"?/);
      return 'string';
    }
    if (c === "'") {
      rx(stream, /^'(?:[^'\\]|\\.)*'?/);
      return 'string';
    }
    if (c === '@') {
      if (rx(stream, /^@"(?:[^"\\]|\\.)*"?/)) return 'variableName';
      if (rx(stream, /^@[A-Za-z_]\w*/)) return 'variableName.standard';
    }
    if (
      rx(
        stream,
        /^(?:0x[\da-fA-F_]+(?:\.[\da-fA-F_]+)?(?:[pP][+-]?\d+)?|0b[01_]+|0o[0-7_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)/,
      )
    )
      return 'number';
    if (rx(stream, /^[A-Za-z_]\w*/)) {
      const word = stream.current();
      if (word === 'fn') {
        s.fn = true;
        return 'keyword';
      }
      if (word === 'true' || word === 'false') return 'bool';
      if (word === 'null' || word === 'undefined') return 'null';
      if (ZIG_CONTROL.has(word)) return 'controlKeyword';
      if (ZIG_KEYWORDS.has(word)) return 'keyword';
      if (afterFn) return 'variableName.function.definition';
      if (ZIG_TYPES.test(word) || /^[A-Z]/.test(word)) return 'typeName';
      if (stream.match('(', false)) return 'variableName.function';
      return afterDot(stream) ? 'propertyName' : 'variableName';
    }
    stream.next();
    return null;
  },
};

// ---------------------------------------------------------------------------
// GraphQL

interface GqlState {
  /** Inside a block string: """ … """. */
  block: boolean;
  /** The depth of the braces. The words of a definition (type, query…) are keywords at depth 0 only. */
  depth: number;
  /** The last word started a definition: the next name is its name. */
  def: boolean;
}

const GQL_KEYWORDS = words(
  'query mutation subscription fragment schema scalar type interface union enum input extend directive implements repeatable',
);
/** The keywords that are followed by the name that they define. */
const GQL_NAMED = words(
  'query mutation subscription fragment scalar type interface union enum input',
);

function gqlBlock(stream: StringStream, s: GqlState): string {
  while (!stream.eol()) {
    if (stream.match('\\"""')) continue;
    if (stream.match('"""')) {
      s.block = false;
      break;
    }
    stream.next();
  }
  return 'string';
}

const graphql: StreamParser<GqlState> = {
  name: 'graphql',
  startState: () => ({ block: false, depth: 0, def: false }),
  languageData: { commentTokens: { line: '#' } },
  token(stream, s) {
    if (s.block) return gqlBlock(stream, s);
    // A comma is a space in GraphQL.
    if (stream.eatSpace() || stream.eat(',')) return null;
    const def = s.def;
    s.def = false;
    const c = stream.peek();
    if (c === '#') {
      stream.skipToEnd();
      return 'comment';
    }
    if (stream.match('"""')) {
      s.block = true;
      return gqlBlock(stream, s);
    }
    if (c === '"') {
      rx(stream, /^"(?:[^"\\]|\\.)*"?/);
      return 'string';
    }
    if (c === '{') {
      stream.next();
      s.depth++;
      return null;
    }
    if (c === '}') {
      stream.next();
      s.depth = Math.max(0, s.depth - 1);
      return null;
    }
    if (rx(stream, /^\$[A-Za-z_]\w*/)) return 'variableName.special';
    if (rx(stream, /^@[A-Za-z_]\w*/)) return 'meta';
    if (rx(stream, /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/)) return 'number';
    if (rx(stream, /^[A-Za-z_]\w*/)) {
      const word = stream.current();
      if (word === 'true' || word === 'false') return 'bool';
      if (word === 'null') return 'null';
      if (def) return 'className.definition';
      // A name before a colon is a field, an argument or an alias, even when it is a keyword.
      if (rx(stream, /^\s*:/, false)) return 'propertyName';
      if (s.depth === 0 && GQL_KEYWORDS.has(word)) {
        s.def = GQL_NAMED.has(word);
        return 'keyword';
      }
      // "on" of "... on User" and of "fragment F on User".
      if (word === 'on' && rx(stream, /^\s+[A-Za-z_]/, false)) return 'keyword';
      return /^[A-Z]/.test(word) ? 'typeName' : 'propertyName';
    }
    stream.next();
    return null;
  },
};

// ---------------------------------------------------------------------------
// Ignore files: .gitignore, .dockerignore

const ignore: StreamParser<unknown> = {
  name: 'ignore',
  languageData: { commentTokens: { line: '#' } },
  token(stream) {
    if (stream.sol()) {
      if (stream.peek() === '#') {
        stream.skipToEnd();
        return 'comment';
      }
      if (stream.eat('!')) return 'keyword'; // a pattern that takes a path back
    }
    if (rx(stream, /^[*?]+/)) return 'regexp';
    // A class like [a-c]. Its length is short, so a [ with no ] cannot make the parser slow.
    if (rx(stream, /^\[(?:[^\]\\]|\\.){0,100}\]/)) return 'regexp';
    if (stream.eat('\\')) {
      stream.next();
      return null;
    }
    if (!rx(stream, /^[^*?[\\]+/)) stream.next();
    return null;
  },
};

// ---------------------------------------------------------------------------
// The table

const BY_EXT = new Map<string, Loader>();
const BY_NAME = new Map<string, Loader>();
const BY_PREFIX: Array<readonly [string, Loader]> = [];

/** Give a syntax to extensions: lower case, with no dot, apart by a space. */
function ext(exts: string, load: Loader): Loader {
  for (const e of exts.split(' ')) BY_EXT.set(e, load);
  return load;
}

/** Give a syntax to file names: lower case, apart by a space. A name that ends with a dot is the start of names. */
function named(names: string, load: Loader): void {
  for (const n of names.split(' ')) {
    if (n.endsWith('.')) BY_PREFIX.push([n, load]);
    else BY_NAME.set(n, load);
  }
}

/** A syntax from a package of CodeMirror (@codemirror/lang-*). */
const pkg = (exts: string, load: () => Promise<Extension>): Loader => ext(exts, lazy(load));

/** A syntax from a mode of the legacy modes of CodeMirror: its module, and the name of its stream parser. */
const mode = <M extends Record<K, StreamParser<unknown>>, K extends string>(
  exts: string,
  load: () => Promise<M>,
  key: K,
): Loader => {
  const syntax = streamed(async () => (await load())[key]);
  return ext(exts, syntax);
};

/** A syntax from a stream parser of this file. */
const own = <State>(exts: string, parser: StreamParser<State>): Loader => {
  const syntax = streamed(async () => parser);
  return ext(exts, syntax);
};

const javascript = () => import('@codemirror/lang-javascript');
pkg('ts mts cts', async () => (await javascript()).javascript({ typescript: true }));
pkg('tsx', async () => (await javascript()).javascript({ typescript: true, jsx: true }));
pkg('js mjs cjs', async () => (await javascript()).javascript());
pkg('jsx', async () => (await javascript()).javascript({ jsx: true }));
pkg('json jsonc', async () => (await import('@codemirror/lang-json')).json());
pkg('md mdx markdown', async () => (await import('@codemirror/lang-markdown')).markdown());
// Vue, Svelte and Astro files are HTML with marks of their own: the HTML syntax colors them well.
pkg('html htm vue svelte astro', async () => (await import('@codemirror/lang-html')).html());
pkg('css', async () => (await import('@codemirror/lang-css')).css());
pkg('scss', async () => (await import('@codemirror/lang-sass')).sass());
pkg('sass', async () => (await import('@codemirror/lang-sass')).sass({ indented: true }));
pkg('less', async () => (await import('@codemirror/lang-less')).less());
pkg('py pyi', async () => (await import('@codemirror/lang-python')).python());
pkg('go', async () => (await import('@codemirror/lang-go')).go());
pkg('rs', async () => (await import('@codemirror/lang-rust')).rust());
pkg('java', async () => (await import('@codemirror/lang-java')).java());
pkg('c h cc cpp cxx c++ hh hpp hxx h++', async () => (await import('@codemirror/lang-cpp')).cpp());
pkg('php', async () => (await import('@codemirror/lang-php')).php());
pkg('sql', async () => (await import('@codemirror/lang-sql')).sql());
pkg('xml xsd xsl xslt svg plist', async () => (await import('@codemirror/lang-xml')).xml());
pkg('yml yaml', async () => (await import('@codemirror/lang-yaml')).yaml());

// The legacy modes of CodeMirror.
const clike = () => import('@codemirror/legacy-modes/mode/clike');
mode('kt kts', clike, 'kotlin');
mode('scala sc sbt', clike, 'scala');
mode('cs', clike, 'csharp');
mode('dart', clike, 'dart');
mode('m', clike, 'objectiveC');
mode('mm', clike, 'objectiveCpp');
const mllike = () => import('@codemirror/legacy-modes/mode/mllike');
mode('ml mli', mllike, 'oCaml');
mode('fs fsi fsx', mllike, 'fSharp');
mode('sml', mllike, 'sml');

const ruby = mode('rb rake gemspec', () => import('@codemirror/legacy-modes/mode/ruby'), 'ruby');
named('gemfile rakefile podfile fastfile', ruby);

const shell = mode('sh bash zsh mk', () => import('@codemirror/legacy-modes/mode/shell'), 'shell');
named('.bashrc .bash_profile .bash_login .bash_logout .bash_aliases .profile .envrc', shell);
named('.zshrc .zprofile .zshenv .zlogin .zlogout', shell);
// A makefile is close to a shell script: comments, variables and strings.
named('makefile gnumakefile makefile.', shell);

const docker = mode(
  'dockerfile',
  () => import('@codemirror/legacy-modes/mode/dockerfile'),
  'dockerFile',
);
named('dockerfile containerfile dockerfile. containerfile.', docker);

const props = mode(
  'properties ini env',
  () => import('@codemirror/legacy-modes/mode/properties'),
  'properties',
);
named('.env .env. .editorconfig .gitconfig .gitmodules', props);

const cmake = mode('cmake', () => import('@codemirror/legacy-modes/mode/cmake'), 'cmake');
named('cmakelists.txt', cmake);

const nginx = mode('nginx', () => import('@codemirror/legacy-modes/mode/nginx'), 'nginx');
named('nginx.conf', nginx);

mode('gradle groovy', () => import('@codemirror/legacy-modes/mode/groovy'), 'groovy');
mode('hs lhs', () => import('@codemirror/legacy-modes/mode/haskell'), 'haskell');
mode('swift', () => import('@codemirror/legacy-modes/mode/swift'), 'swift');
mode('r', () => import('@codemirror/legacy-modes/mode/r'), 'r');
mode('toml', () => import('@codemirror/legacy-modes/mode/toml'), 'toml');
mode('lua', () => import('@codemirror/legacy-modes/mode/lua'), 'lua');
mode('pl', () => import('@codemirror/legacy-modes/mode/perl'), 'perl');
mode('proto', () => import('@codemirror/legacy-modes/mode/protobuf'), 'protobuf');
mode('diff patch', () => import('@codemirror/legacy-modes/mode/diff'), 'diff');
mode('jl', () => import('@codemirror/legacy-modes/mode/julia'), 'julia');
mode('ps1', () => import('@codemirror/legacy-modes/mode/powershell'), 'powerShell');
mode('styl stylus', () => import('@codemirror/legacy-modes/mode/stylus'), 'stylus');
mode('clj cljs cljc edn', () => import('@codemirror/legacy-modes/mode/clojure'), 'clojure');
mode('erl hrl', () => import('@codemirror/legacy-modes/mode/erlang'), 'erlang');
mode('elm', () => import('@codemirror/legacy-modes/mode/elm'), 'elm');
mode('cr', () => import('@codemirror/legacy-modes/mode/crystal'), 'crystal');
mode('f for f77 f90 f95 f03 f08', () => import('@codemirror/legacy-modes/mode/fortran'), 'fortran');
mode('v vh sv svh', () => import('@codemirror/legacy-modes/mode/verilog'), 'verilog');
mode('vhd vhdl', () => import('@codemirror/legacy-modes/mode/vhdl'), 'vhdl');
mode('scm ss rkt', () => import('@codemirror/legacy-modes/mode/scheme'), 'scheme');
mode('lisp lsp el asd', () => import('@codemirror/legacy-modes/mode/commonlisp'), 'commonLisp');
mode('d di', () => import('@codemirror/legacy-modes/mode/d'), 'd');

// The stream parsers of this file.
own('tf tfvars hcl', hcl);
own('ex exs', elixir);
own('zig zon', zig);
own('graphql graphqls gql', graphql);
const ignored = streamed(async () => ignore);
named('.gitignore .dockerignore .npmignore .eslintignore .prettierignore', ignored);

/** The loader of a path, and its key: the file name, the start of the file name, or the extension. */
function find(path: string): { key: string; load: Loader } | null {
  const name = (path.split('/').pop() ?? '').toLowerCase();
  const byName = BY_NAME.get(name);
  if (byName) return { key: name, load: byName };
  for (const [prefix, load] of BY_PREFIX) if (name.startsWith(prefix)) return { key: prefix, load };
  const dot = name.lastIndexOf('.');
  const load = dot > 0 ? BY_EXT.get(name.slice(dot + 1)) : undefined;
  return load ? { key: name.slice(dot + 1), load } : null;
}

/**
 * The key of the syntax of a path: its file name, the start of its file name
 * ("dockerfile." for "Dockerfile.dev") or its extension. Null when Moss has no syntax for it.
 */
export function syntaxKey(path: string): string | null {
  return find(path)?.key ?? null;
}

/** The syntax of a path, from Moss or else from an extension; null when it has none (or when its load failed). */
export function languageOf(path: string): Promise<Extension | null> {
  return find(path)?.load() ?? grammarOf(path);
}
