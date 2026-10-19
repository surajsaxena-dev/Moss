/**
 * The syntax of the files of Moss (moss/languages.ts):
 *
 * - each name and each extension of the language table of Rumi has colors,
 *   and so has each text file that the app opens (rumi.app.json);
 * - each extension of that table is in the "opens" list of the app;
 * - the small parsers of this app (Terraform and HCL, Elixir, Zig, GraphQL and
 *   the ignore files) read what they should, and never stop on any text.
 */
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the samples of Terraform have "${" in their strings
import { readFileSync } from 'node:fs';
import { ensureSyntaxTree, type Language, language as languageFacet } from '@codemirror/language';
import { EditorState, type Extension } from '@codemirror/state';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LANGUAGE_ROWS } from '../src/moss/langtable.ts';
import { languageOf, syntaxKey } from '../src/moss/languages.ts';

const manifest = JSON.parse(readFileSync(new URL('../rumi.app.json', import.meta.url), 'utf8')) as {
  opens: string[];
};

/** The files that have a viewer of their own: Moss has no colors for them. */
const OWN_VIEWER = new Set(['.ipynb', '.txt', '.http']);

/** The language that an extension of the editor installs, or null. */
function installed(ext: Extension | null): Language | null {
  return ext ? EditorState.create({ extensions: [ext] }).facet(languageFacet) : null;
}

async function languageAt(path: string): Promise<Language> {
  const lang = installed(await languageOf(path));
  if (!lang) throw new Error(`${path} has no syntax`);
  return lang;
}

type Token = [name: string, text: string];
type Tree = ReturnType<Language['parser']['parse']>;

/** The colored tokens of a text, line by line. A text with no color gives no token. */
async function tokens(path: string, text: string): Promise<Token[][]> {
  const tree = (await languageAt(path)).parser.parse(text);
  const flat: Array<{ from: number; to: number; name: string }> = [];
  tree.iterate({
    enter(node) {
      if (!node.type.isTop && node.from < node.to)
        flat.push({ from: node.from, to: node.to, name: node.name });
    },
  });
  const lines: Token[][] = [];
  let at = 0;
  for (const line of text.split('\n')) {
    const end = at + line.length;
    lines.push(
      flat
        .filter((t) => t.from >= at && t.from < end)
        .map((t) => [t.name, text.slice(t.from, t.to)]),
    );
    at = end + 1;
  }
  return lines;
}

/** The tokens of a text of one line. */
async function line(path: string, text: string): Promise<Token[]> {
  return (await tokens(path, text))[0] ?? [];
}

/** The parts of a text that the parser of a language could not read. */
async function errors(path: string, text: string): Promise<string[]> {
  const out: string[] = [];
  (await languageAt(path)).parser.parse(text).iterate({
    enter(node) {
      if (node.type.isError) out.push(text.slice(node.from, node.to));
    },
  });
  return out;
}

describe('the syntax of a file', () => {
  it('has colors for each extension and each name of the table of languages', async () => {
    const paths: string[] = [];
    for (const row of LANGUAGE_ROWS) {
      for (const ext of Object.keys(row.files))
        paths.push(`src/main${ext}`, `SRC/MAIN${ext.toUpperCase()}`);
      for (const name of Object.keys(row.names ?? {})) {
        // A name that ends with a dot is the start of names: "dockerfile." for "Dockerfile.dev".
        const file = name.endsWith('.') ? `${name}dev` : name;
        paths.push(file, `deploy/${file.toUpperCase()}`);
      }
    }
    expect(paths.length).toBeGreaterThan(100);
    for (const path of paths) {
      expect(syntaxKey(path), path).not.toBeNull();
      expect(installed(await languageOf(path)), path).not.toBeNull();
    }
  });

  it('finds a file by its name, then by the start of its name, then by its extension', () => {
    const keys: Array<[string, string]> = [
      ['Dockerfile', 'dockerfile'],
      ['docker/Dockerfile.dev', 'dockerfile.'],
      ['DOCKERFILE.PROD', 'dockerfile.'],
      ['api.dockerfile', 'dockerfile'],
      ['Containerfile', 'containerfile'],
      ['Containerfile.build', 'containerfile.'],
      ['Makefile', 'makefile'],
      ['GNUmakefile', 'gnumakefile'],
      ['Makefile.am', 'makefile.'],
      ['rules.mk', 'mk'],
      ['.env', '.env'],
      ['app/.env.local', '.env.'],
      ['.env.production', '.env.'],
      ['prod.env', 'env'],
      ['.gitignore', '.gitignore'],
      ['.dockerignore', '.dockerignore'],
      ['.bashrc', '.bashrc'],
      ['.zshrc', '.zshrc'],
      ['.profile', '.profile'],
      ['CMakeLists.txt', 'cmakelists.txt'],
      ['Gemfile', 'gemfile'],
      ['Rakefile', 'rakefile'],
      ['Fastfile', 'fastfile'],
      ['src/App.TSX', 'tsx'],
      ['a.b.c.ts', 'ts'],
      ['ios/Package.swift', 'swift'],
      ['main.tf', 'tf'],
      ['prod.tfvars', 'tfvars'],
      ['schema.graphql', 'graphql'],
      ['lib/app.ex', 'ex'],
      ['src/main.zig', 'zig'],
    ];
    for (const [path, key] of keys) expect(syntaxKey(path), path).toBe(key);
    // A name wins over a prefix and a prefix wins over an extension, as in the table of Rumi.
    expect(syntaxKey('Dockerfile.json')).toBe('dockerfile.');
    expect(syntaxKey('.env.json')).toBe('.env.');
  });

  it('has no syntax for what it does not know', async () => {
    const unknown = [
      '',
      'dir/',
      'README',
      'LICENSE',
      '.hidden',
      'a.',
      'notes.unknownext',
      // Names of the prototype of an object are not names of syntaxes.
      'constructor',
      'a.constructor',
      '__proto__',
      'a.__proto__',
      'toString',
      'a.toString',
      'hasOwnProperty',
    ];
    for (const path of unknown) {
      expect(syntaxKey(path), path).toBeNull();
      expect(await languageOf(path), path).toBeNull();
    }
  });

  it('gives the same language to each file of a kind, and loads it once', async () => {
    const a = await languageOf('src/a.ts');
    expect(a).not.toBeNull();
    expect(await languageOf('src/b.ts')).toBe(a);
    expect(await languageOf('src/c.mts')).toBe(a);
    expect(await languageOf('main.tf')).toBe(await languageOf('vars.tfvars'));
    expect(await languageOf('Dockerfile')).toBe(await languageOf('Dockerfile.dev'));
  });

  it('gives no colors, and tries again later, when a language does not load', async () => {
    vi.resetModules();
    let broken = true;
    vi.doMock('@codemirror/lang-go', () => {
      if (broken) throw new Error('the chunk did not load');
      return { go: () => [] };
    });
    try {
      const fresh = await import('../src/moss/languages.ts');
      expect(await fresh.languageOf('main.go')).toBeNull();
      broken = false;
      expect(await fresh.languageOf('main.go')).toEqual([]);
    } finally {
      vi.doUnmock('@codemirror/lang-go');
      vi.resetModules();
    }
  });
});

describe('the files that the app opens', () => {
  it('lists each extension of the table of languages', () => {
    for (const row of LANGUAGE_ROWS)
      for (const ext of Object.keys(row.files))
        expect(manifest.opens, `${ext} of ${row.id}`).toContain(ext);
  });

  it('has colors for each text file that it lists', async () => {
    const texts = manifest.opens.filter((end) => !OWN_VIEWER.has(end));
    expect(texts.length).toBeGreaterThan(80);
    for (const end of texts) {
      expect(syntaxKey(`file${end}`), end).not.toBeNull();
      expect(installed(await languageOf(`file${end}`)), end).not.toBeNull();
    }
    for (const end of OWN_VIEWER) expect(manifest.opens, end).toContain(end);
  });
});

describe('the languages of the packages and of the legacy modes', () => {
  it('gives each extension its language', async () => {
    const names: Array<[string, string]> = [
      ['a.cxx', 'cpp'],
      ['a.hxx', 'cpp'],
      ['a.hh', 'cpp'],
      ['a.c++', 'cpp'],
      ['a.h++', 'cpp'],
      ['a.less', 'less'],
      ['a.scss', 'sass'],
      ['a.sass', 'sass'],
      ['a.styl', 'stylus'],
      ['a.vue', 'html'],
      ['a.svelte', 'html'],
      ['a.astro', 'html'],
      ['a.htm', 'html'],
      ['a.markdown', 'markdown'],
      ['a.jsonc', 'json'],
      ['a.xsd', 'xml'],
      ['a.xsl', 'xml'],
      ['a.xslt', 'xml'],
      ['a.rake', 'ruby'],
      ['a.gemspec', 'ruby'],
      ['Rakefile', 'ruby'],
      ['Fastfile', 'ruby'],
      ['a.sc', 'scala'],
      ['a.sbt', 'scala'],
      ['a.kts', 'kotlin'],
      ['a.gradle', 'groovy'],
      ['a.lhs', 'haskell'],
      ['rules.mk', 'shell'],
      ['Makefile', 'shell'],
      ['Makefile.am', 'shell'],
      ['.zshrc', 'shell'],
      ['.env', 'properties'],
      ['.env.local', 'properties'],
      ['prod.env', 'properties'],
      ['.editorconfig', 'properties'],
      ['.gitignore', 'ignore'],
      ['.dockerignore', 'ignore'],
      ['a.cmake', 'cmake'],
      ['CMakeLists.txt', 'cmake'],
      ['a.clj', 'clojure'],
      ['a.cljs', 'clojure'],
      ['a.erl', 'erlang'],
      ['a.hrl', 'erlang'],
      ['nginx.conf', 'nginx'],
      ['a.elm', 'elm'],
      ['a.cr', 'crystal'],
      ['a.f90', 'fortran'],
      ['a.v', 'verilog'],
      ['a.sv', 'verilog'],
      ['a.vhd', 'vhdl'],
      ['a.scm', 'scheme'],
      ['a.lisp', 'commonlisp'],
      ['a.d', 'd'],
      ['a.tf', 'hcl'],
      ['a.tfvars', 'hcl'],
      ['a.hcl', 'hcl'],
      ['a.ex', 'elixir'],
      ['a.exs', 'elixir'],
      ['a.zig', 'zig'],
      ['a.graphql', 'graphql'],
      ['a.gql', 'graphql'],
    ];
    for (const [path, name] of names) expect((await languageAt(path)).name, path).toBe(name);
    // These legacy modes have no name of their own: a file of each still gets colors.
    for (const path of ['a.ml', 'a.mli', 'a.fs', 'a.fsx', 'a.sml', 'Dockerfile', 'Containerfile'])
      expect(installed(await languageOf(path)), path).not.toBeNull();
  });

  it('reads Less, SCSS and the indented Sass with their own rules', async () => {
    const less =
      '@color: #4D926F;\n.bordered(@w: 2px) { border: @w solid black; }\n#h { &:hover { .bordered(4px); } }\n// c\n';
    const scss =
      '$primary: #333;\n@mixin theme($t: dark) { color: $t; }\n.a { @include theme; &:hover { color: darken($primary, 10%); } }\n// c\n';
    const sass =
      '$primary: #333\n=theme($t: dark)\n  color: $t\n.a\n  +theme\n  &:hover\n    color: red\n// c\n';
    expect(await errors('theme.less', less)).toEqual([]);
    expect(await errors('theme.scss', scss)).toEqual([]);
    expect(await errors('theme.sass', sass)).toEqual([]);
    // The same text in the wrong syntax does not read well: the extension picks the right one.
    expect(await errors('theme.css', scss)).not.toEqual([]);
    expect(await errors('theme.scss', sass)).not.toEqual([]);
  });

  it('reads Vue, Svelte and Astro files as HTML with a script and a style', async () => {
    const svelte =
      '<script>\n  let n = 0;\n</script>\n<button>{n}</button>\n<style>\n  button { color: red; }\n</style>\n';
    // The tags are HTML, the script is JavaScript and the style is CSS.
    const names = (await tokens('App.svelte', svelte)).flat().map(([name]) => name);
    expect(names).toEqual(expect.arrayContaining(['TagName', 'VariableDeclaration', 'RuleSet']));
    expect(await errors('App.svelte', svelte)).toEqual([]);
    expect(await errors('page.astro', '---\nconst a = 1;\n---\n<h1>Hello</h1>\n')).toEqual([]);
    expect(await errors('App.vue', '<template><p>{{ msg }}</p></template>\n')).toEqual([]);
  });

  it('colors a line of C++ with its other extensions', async () => {
    const cpp = 'class A : public B { int x = 0; };';
    for (const path of ['a.cxx', 'a.hxx', 'a.hh', 'a.c++', 'a.h++', 'a.cpp'])
      expect(await errors(path, cpp), path).toEqual([]);
  });
});

describe('the parsers of Moss', () => {
  // A tag that CodeMirror does not know makes it print a warning: no parser may give one.
  const warnings: unknown[][] = [];
  beforeEach(() => {
    warnings.length = 0;
    vi.spyOn(console, 'warn').mockImplementation((...args) => {
      warnings.push(args);
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    expect(warnings).toEqual([]);
  });

  describe('Terraform and HCL', () => {
    it('reads a block, its labels and its attributes', async () => {
      expect(await line('main.tf', 'resource "aws_instance" "web" {')).toEqual([
        ['keyword', 'resource'],
        ['string', '"aws_instance"'],
        ['string', '"web"'],
      ]);
      expect(await line('main.tf', 'data "aws_ami" "ubuntu" {}')).toEqual([
        ['keyword', 'data'],
        ['string', '"aws_ami"'],
        ['string', '"ubuntu"'],
      ]);
      for (const word of ['variable', 'module', 'output', 'locals', 'provider', 'terraform']) {
        expect(await line('main.tf', `${word} {`), word).toEqual([['keyword', word]]);
      }
      expect(await line('main.tf', '  ami = "ami-123"')).toEqual([
        ['propertyName', 'ami'],
        ['string', '"ami-123"'],
      ]);
      expect(await line('main.tf', '  lifecycle { create_before_destroy = true }')).toEqual([
        ['typeName', 'lifecycle'],
        ['propertyName', 'create_before_destroy'],
        ['bool', 'true'],
      ]);
      expect(await line('vars.tfvars', 'region = "eu-west-1"')).toEqual([
        ['propertyName', 'region'],
        ['string', '"eu-west-1"'],
      ]);
    });

    it('reads references, functions, numbers, booleans and types', async () => {
      expect(await line('main.tf', '  count = var.enabled ? 1 : 0')).toEqual([
        ['propertyName', 'count'],
        ['variableName.standard', 'var'],
        ['propertyName', 'enabled'],
        ['number', '1'],
        ['number', '0'],
      ]);
      expect(await line('main.tf', '  x = merge(var.a, null)')).toEqual([
        ['propertyName', 'x'],
        ['variableName.function', 'merge'],
        ['variableName.standard', 'var'],
        ['propertyName', 'a'],
        ['null', 'null'],
      ]);
      expect(await line('main.tf', '  y = aws_instance.web.public_ip')).toEqual([
        ['propertyName', 'y'],
        ['variableName', 'aws_instance'],
        ['propertyName', 'web'],
        ['propertyName', 'public_ip'],
      ]);
      expect(await line('main.tf', '  n = 0x1F + 2.5e3 + false')).toEqual([
        ['propertyName', 'n'],
        ['number', '0x1F'],
        ['number', '2.5e3'],
        ['bool', 'false'],
      ]);
      expect(await line('main.tf', 'variable "x" { type = list(string) }')).toEqual([
        ['keyword', 'variable'],
        ['string', '"x"'],
        ['propertyName', 'type'],
        ['typeName', 'list'],
        ['typeName', 'string'],
      ]);
      expect(await line('main.tf', '  a = [for s in var.list : upper(s) if s != ""]')).toEqual([
        ['propertyName', 'a'],
        ['keyword', 'for'],
        ['variableName', 's'],
        ['keyword', 'in'],
        ['variableName.standard', 'var'],
        ['propertyName', 'list'],
        ['variableName.function', 'upper'],
        ['variableName', 's'],
        ['keyword', 'if'],
        ['variableName', 's'],
        ['string', '""'],
      ]);
    });

    it('reads the interpolation in a string, and the strings inside it', async () => {
      expect(await line('main.tf', '  name = "web-${var.env}-${count.index + 1}"')).toEqual([
        ['propertyName', 'name'],
        ['string', '"web-'],
        ['meta', '${'],
        ['variableName.standard', 'var'],
        ['propertyName', 'env'],
        ['meta', '}'],
        ['string', '-'],
        ['meta', '${'],
        ['variableName.standard', 'count'],
        ['propertyName', 'index'],
        ['number', '1'],
        ['meta', '}'],
        ['string', '"'],
      ]);
      // A string inside an interpolation has its own quotes.
      expect(await line('main.tf', '  b = "${var.a == "x" ? "y" : "z"}"')).toEqual([
        ['propertyName', 'b'],
        ['string', '"'],
        ['meta', '${'],
        ['variableName.standard', 'var'],
        ['propertyName', 'a'],
        ['string', '"x"'],
        ['string', '"y"'],
        ['string', '"z"'],
        ['meta', '}'],
        ['string', '"'],
      ]);
      // A brace inside an interpolation does not end it.
      expect(await line('main.tf', '  c = "${merge({ a = 1 }, {})}!"')).toEqual([
        ['propertyName', 'c'],
        ['string', '"'],
        ['meta', '${'],
        ['variableName.function', 'merge'],
        ['propertyName', 'a'],
        ['number', '1'],
        ['meta', '}'],
        ['string', '!"'],
      ]);
      // $${ and %%{ are text, and so is a lone $ or %.
      expect(await line('main.tf', '  d = "$${literal} %%{ 100% $"')).toEqual([
        ['propertyName', 'd'],
        ['string', '"$${literal} %%{ 100% $"'],
      ]);
      // The escape of a quote.
      expect(await line('main.tf', String.raw`  e = "a\"b"`)).toEqual([
        ['propertyName', 'e'],
        ['string', String.raw`"a\"b"`],
      ]);
      expect(await line('main.tf', '  f = "%{ if x }yes%{ else }no%{ endif }"')).toEqual([
        ['propertyName', 'f'],
        ['string', '"'],
        ['meta', '%{'],
        ['keyword', 'if'],
        ['variableName', 'x'],
        ['meta', '}'],
        ['string', 'yes'],
        ['meta', '%{'],
        ['keyword', 'else'],
        ['meta', '}'],
        ['string', 'no'],
        ['meta', '%{'],
        ['keyword', 'endif'],
        ['meta', '}'],
        ['string', '"'],
      ]);
    });

    it('reads the three kinds of comments, and a block comment of many lines', async () => {
      expect(await line('main.tf', '# one')).toEqual([['comment', '# one']]);
      expect(await line('main.tf', '  // two')).toEqual([['comment', '// two']]);
      expect(await line('main.tf', 'a = 1 /* three */ + 2')).toEqual([
        ['propertyName', 'a'],
        ['number', '1'],
        ['comment', '/* three */'],
        ['number', '2'],
      ]);
      expect(await tokens('main.tf', '/* four\n   five */ b = 1\nc = 2')).toEqual([
        [['comment', '/* four']],
        [
          ['comment', '   five */'],
          ['propertyName', 'b'],
          ['number', '1'],
        ],
        [
          ['propertyName', 'c'],
          ['number', '2'],
        ],
      ]);
      // A comment mark in a string is text.
      expect(await line('main.tf', 'u = "http://x/*y*/#z"')).toEqual([
        ['propertyName', 'u'],
        ['string', '"http://x/*y*/#z"'],
      ]);
    });

    it('reads a heredoc up to its end, with its interpolation', async () => {
      const text = [
        'c = <<-EOT',
        '    hello ${var.name}',
        '    $${not} 100%',
        '  EOT',
        'd = 1',
      ].join('\n');
      expect(await tokens('main.tf', text)).toEqual([
        [
          ['propertyName', 'c'],
          ['meta', '<<-EOT'],
        ],
        [
          ['string', '    hello '],
          ['meta', '${'],
          ['variableName.standard', 'var'],
          ['propertyName', 'name'],
          ['meta', '}'],
        ],
        [['string', '    $${not} 100%']],
        [['meta', '  EOT']],
        [
          ['propertyName', 'd'],
          ['number', '1'],
        ],
      ]);
    });

    it('ends a string that has no end at the end of its line', async () => {
      expect(await tokens('main.tf', 'e = "oops\nf = 2')).toEqual([
        [
          ['propertyName', 'e'],
          ['string', '"oops'],
        ],
        [
          ['propertyName', 'f'],
          ['number', '2'],
        ],
      ]);
      // An interpolation can go over many lines.
      expect(await tokens('main.tf', 'g = "${\n  var.x\n}"\nh = 1')).toEqual([
        [
          ['propertyName', 'g'],
          ['string', '"'],
          ['meta', '${'],
        ],
        [
          ['variableName.standard', 'var'],
          ['propertyName', 'x'],
        ],
        [
          ['meta', '}'],
          ['string', '"'],
        ],
        [
          ['propertyName', 'h'],
          ['number', '1'],
        ],
      ]);
    });

    it('has the marks of its comments for the editor', async () => {
      const state = EditorState.create({
        extensions: [(await languageOf('main.tf')) as Extension],
      });
      expect(state.languageDataAt<{ line: string }>('commentTokens', 0)[0]?.line).toBe('#');
    });
  });

  describe('Elixir', () => {
    it('reads modules, functions and their keywords', async () => {
      expect(await line('a.ex', 'defmodule MyApp.Repo do')).toEqual([
        ['definitionKeyword', 'defmodule'],
        ['className.definition', 'MyApp.Repo'],
        ['keyword', 'do'],
      ]);
      expect(
        await line('a.ex', '  def handle_call(:ping, _from, state) when is_atom(state) do'),
      ).toEqual([
        ['definitionKeyword', 'def'],
        ['variableName.function.definition', 'handle_call'],
        ['atom', ':ping'],
        ['variableName', '_from'],
        ['variableName', 'state'],
        ['operatorKeyword', 'when'],
        ['variableName.function', 'is_atom'],
        ['variableName', 'state'],
        ['keyword', 'do'],
      ]);
      expect(await line('a.exs', String.raw`  defp helper!(a, b \\ 1), do: a <> b`)).toEqual([
        ['definitionKeyword', 'defp'],
        ['variableName.function.definition', 'helper!'],
        ['variableName', 'a'],
        ['variableName', 'b'],
        ['number', '1'],
        ['atom', 'do:'],
        ['variableName', 'a'],
        ['variableName', 'b'],
      ]);
      expect(await line('a.ex', '  use Ecto.Repo, otp_app: :my_app')).toEqual([
        ['moduleKeyword', 'use'],
        ['typeName', 'Ecto.Repo'],
        ['atom', 'otp_app:'],
        ['atom', ':my_app'],
      ]);
      expect(await line('a.ex', '    case result do')).toEqual([
        ['controlKeyword', 'case'],
        ['variableName', 'result'],
        ['keyword', 'do'],
      ]);
      expect(await line('a.ex', '    if x, do: 1, else: 2')).toEqual([
        ['controlKeyword', 'if'],
        ['variableName', 'x'],
        ['atom', 'do:'],
        ['number', '1'],
        ['atom', 'else:'],
        ['number', '2'],
      ]);
      expect(await line('a.ex', '  fn x -> x |> to_string() end')).toEqual([
        ['keyword', 'fn'],
        ['variableName', 'x'],
        ['variableName', 'x'],
        ['variableName.function', 'to_string'],
        ['keyword', 'end'],
      ]);
    });

    it('reads atoms, numbers, words and attributes', async () => {
      expect(await line('a.ex', '  x = :"quoted atom"')).toEqual([
        ['variableName', 'x'],
        ['atom', ':"quoted atom"'],
      ]);
      expect(await line('a.ex', '  z = 1_000 + 0xFF + 0b101 + 0o17 + 3.14e-2')).toEqual([
        ['variableName', 'z'],
        ['number', '1_000'],
        ['number', '0xFF'],
        ['number', '0b101'],
        ['number', '0o17'],
        ['number', '3.14e-2'],
      ]);
      expect(await line('a.ex', '  [true, false, nil, __MODULE__]')).toEqual([
        ['bool', 'true'],
        ['bool', 'false'],
        ['null', 'nil'],
        ['self', '__MODULE__'],
      ]);
      expect(await line('a.ex', String.raw`  [?a, ?\n]`)).toEqual([
        ['string', '?a'],
        ['string', String.raw`?\n`],
      ]);
      expect(await line('a.ex', '  @spec ping(atom) :: :ok | {:error, term}')).toEqual([
        ['meta', '@spec'],
        ['variableName.function', 'ping'],
        ['variableName', 'atom'],
        ['atom', ':ok'],
        ['atom', ':error'],
        ['variableName', 'term'],
      ]);
      expect(await line('a.ex', '  user.name |> Map.get(:id)')).toEqual([
        ['variableName', 'user'],
        ['propertyName', 'name'],
        ['typeName', 'Map'],
        ['variableName.function', 'get'],
        ['atom', ':id'],
      ]);
      // A member can have the name of a keyword.
      expect(await line('a.ex', '  event.end |> Kernel.if(a, b)')).toEqual([
        ['variableName', 'event'],
        ['propertyName', 'end'],
        ['typeName', 'Kernel'],
        ['variableName.function', 'if'],
        ['variableName', 'a'],
        ['variableName', 'b'],
      ]);
      expect(await line('a.ex', '  # a comment #{not}')).toEqual([
        ['comment', '# a comment #{not}'],
      ]);
    });

    it('reads strings with interpolation, and the strings inside it', async () => {
      expect(await line('a.ex', '  name = "Hello #{Map.get(user, "name")}!"')).toEqual([
        ['variableName', 'name'],
        ['string', '"Hello '],
        ['meta', '#{'],
        ['typeName', 'Map'],
        ['variableName.function', 'get'],
        ['variableName', 'user'],
        ['string', '"name"'],
        ['meta', '}'],
        ['string', '!"'],
      ]);
      expect(await line('a.ex', String.raw`  s = "a \" b \#{x}"`)).toEqual([
        ['variableName', 's'],
        ['string', String.raw`"a \" b \#{x}"`],
      ]);
      expect(await line('a.ex', "  c = 'char list'")).toEqual([
        ['variableName', 'c'],
        ['string', "'char list'"],
      ]);
      // A brace inside an interpolation does not end it.
      expect(await line('a.ex', '  m = "#{inspect(%{a: 1})}"')).toEqual([
        ['variableName', 'm'],
        ['string', '"'],
        ['meta', '#{'],
        ['variableName.function', 'inspect'],
        ['atom', 'a:'],
        ['number', '1'],
        ['meta', '}'],
        ['string', '"'],
      ]);
    });

    it('reads a heredoc of many lines', async () => {
      const text = ['  @moduledoc """', '  Docs #{1 + 1} here', '  """', '  def run, do: :ok'].join(
        '\n',
      );
      expect(await tokens('a.ex', text)).toEqual([
        [
          ['meta', '@moduledoc'],
          ['string', '"""'],
        ],
        [
          ['string', '  Docs '],
          ['meta', '#{'],
          ['number', '1'],
          ['number', '1'],
          ['meta', '}'],
          ['string', ' here'],
        ],
        [['string', '  """']],
        [
          ['definitionKeyword', 'def'],
          ['variableName.function.definition', 'run'],
          ['atom', 'do:'],
          ['atom', ':ok'],
        ],
      ]);
    });

    it('reads sigils with their modifiers, and a sigil with no interpolation', async () => {
      expect(await line('a.ex', String.raw`  re = ~r/\d+/i |> Regex.run(str)`)).toEqual([
        ['variableName', 're'],
        ['regexp', String.raw`~r/\d+/i`],
        ['typeName', 'Regex'],
        ['variableName.function', 'run'],
        ['variableName', 'str'],
      ]);
      expect(await line('a.ex', '  w = ~w(a b c)a')).toEqual([
        ['variableName', 'w'],
        ['string.special', '~w(a b c)a'],
      ]);
      expect(await line('a.ex', '  raw = ~S(no #{interp} here)')).toEqual([
        ['variableName', 'raw'],
        ['string.special', '~S(no #{interp} here)'],
      ]);
      expect(await line('a.ex', '  s = ~s[a #{b} c]')).toEqual([
        ['variableName', 's'],
        ['string.special', '~s[a '],
        ['meta', '#{'],
        ['variableName', 'b'],
        ['meta', '}'],
        ['string.special', ' c]'],
      ]);
      expect(await tokens('a.ex', '~H"""\n<p>#{@x}</p>\n"""\nok = 1')).toEqual([
        [['string.special', '~H"""']],
        [['string.special', '<p>#{@x}</p>']],
        [['string.special', '"""']],
        [
          ['variableName', 'ok'],
          ['number', '1'],
        ],
      ]);
      // A ~ with no sigil after it is an operator.
      expect(await line('a.ex', '  a =~ b')).toEqual([
        ['variableName', 'a'],
        ['variableName', 'b'],
      ]);
    });

    it('has the marks of its comments for the editor', async () => {
      const state = EditorState.create({ extensions: [(await languageOf('a.ex')) as Extension] });
      expect(state.languageDataAt<{ line: string }>('commentTokens', 0)[0]?.line).toBe('#');
    });
  });

  describe('Zig', () => {
    it('reads imports, builtins and functions', async () => {
      expect(await line('main.zig', 'const std = @import("std");')).toEqual([
        ['keyword', 'const'],
        ['variableName', 'std'],
        ['variableName.standard', '@import'],
        ['string', '"std"'],
      ]);
      expect(await line('main.zig', 'pub fn main() !void {')).toEqual([
        ['keyword', 'pub'],
        ['keyword', 'fn'],
        ['variableName.function.definition', 'main'],
        ['typeName', 'void'],
      ]);
      // A function that makes a type has a name in title case.
      expect(await line('main.zig', 'pub fn List(comptime T: type) type {')).toEqual([
        ['keyword', 'pub'],
        ['keyword', 'fn'],
        ['variableName.function.definition', 'List'],
        ['keyword', 'comptime'],
        ['typeName', 'T'],
        ['typeName', 'type'],
        ['typeName', 'type'],
      ]);
      // A function type has no name.
      expect(await line('main.zig', 'const f: fn (u8) void = undefined;')).toEqual([
        ['keyword', 'const'],
        ['variableName', 'f'],
        ['keyword', 'fn'],
        ['typeName', 'u8'],
        ['typeName', 'void'],
        ['null', 'undefined'],
      ]);
      expect(await line('main.zig', '    try list.append(@intCast(i));')).toEqual([
        ['controlKeyword', 'try'],
        ['variableName', 'list'],
        ['variableName.function', 'append'],
        ['variableName.standard', '@intCast'],
        ['variableName', 'i'],
      ]);
      expect(await line('main.zig', '    defer list.deinit();')).toEqual([
        ['controlKeyword', 'defer'],
        ['variableName', 'list'],
        ['variableName.function', 'deinit'],
      ]);
      expect(await line('main.zig', 'const e = error.OutOfMemory;')).toEqual([
        ['keyword', 'const'],
        ['variableName', 'e'],
        ['keyword', 'error'],
        ['typeName', 'OutOfMemory'],
      ]);
      expect(await line('main.zig', 'const p = Point{ .x = 1, .y = 2 };')).toEqual([
        ['keyword', 'const'],
        ['variableName', 'p'],
        ['typeName', 'Point'],
        ['propertyName', 'x'],
        ['number', '1'],
        ['propertyName', 'y'],
        ['number', '2'],
      ]);
      expect(await line('main.zig', 'const @"weird name" = true;')).toEqual([
        ['keyword', 'const'],
        ['variableName', '@"weird name"'],
        ['bool', 'true'],
      ]);
    });

    it('reads numbers, strings and characters', async () => {
      expect(await line('main.zig', '    const x: u32 = 0xFF_FF + 0b10 + 0o7 + 1_000;')).toEqual([
        ['keyword', 'const'],
        ['variableName', 'x'],
        ['typeName', 'u32'],
        ['number', '0xFF_FF'],
        ['number', '0b10'],
        ['number', '0o7'],
        ['number', '1_000'],
      ]);
      expect(await line('main.zig', 'const f: f64 = 1.5e3; // note')).toEqual([
        ['keyword', 'const'],
        ['variableName', 'f'],
        ['typeName', 'f64'],
        ['number', '1.5e3'],
        ['comment', '// note'],
      ]);
      expect(await line('main.zig', String.raw`const s = "a\"b\n\x41\u{1F600}";`)).toEqual([
        ['keyword', 'const'],
        ['variableName', 's'],
        ['string', String.raw`"a\"b\n\x41\u{1F600}"`],
      ]);
      expect(await line('main.zig', String.raw`const c = 'a'; const d = '\n';`)).toEqual([
        ['keyword', 'const'],
        ['variableName', 'c'],
        ['string', "'a'"],
        ['keyword', 'const'],
        ['variableName', 'd'],
        ['string', String.raw`'\n'`],
      ]);
      expect(await line('main.zig', 'for (0..10) |i| {')).toEqual([
        ['controlKeyword', 'for'],
        ['number', '0'],
        ['number', '10'],
        ['variableName', 'i'],
      ]);
    });

    it('reads comments and the lines of a multiline string', async () => {
      const text = [
        '/// doc',
        '// note',
        'const m =',
        String.raw`    \\line one`,
        String.raw`    \\line "two"`,
        ';',
      ].join('\n');
      expect(await tokens('main.zig', text)).toEqual([
        [['comment', '/// doc']],
        [['comment', '// note']],
        [
          ['keyword', 'const'],
          ['variableName', 'm'],
        ],
        [['string', String.raw`\\line one`]],
        [['string', String.raw`\\line "two"`]],
        [],
      ]);
    });

    it('reads the data files of Zig (.zon)', async () => {
      expect(await line('build.zig.zon', '.{ .name = "x", .version = "0.1.0" }')).toEqual([
        ['propertyName', 'name'],
        ['string', '"x"'],
        ['propertyName', 'version'],
        ['string', '"0.1.0"'],
      ]);
    });
  });

  describe('GraphQL', () => {
    it('reads an operation with its variables and its directives', async () => {
      expect(await line('q.graphql', 'query GetUser($id: ID!, $n: Int = 10) {')).toEqual([
        ['keyword', 'query'],
        ['className.definition', 'GetUser'],
        ['variableName.special', '$id'],
        ['typeName', 'ID'],
        ['variableName.special', '$n'],
        ['typeName', 'Int'],
        ['number', '10'],
      ]);
      expect(await line('q.gql', '  user(id: $id) @include(if: true) {')).toEqual([
        ['propertyName', 'user'],
        ['propertyName', 'id'],
        ['variableName.special', '$id'],
        ['meta', '@include'],
        ['propertyName', 'if'],
        ['bool', 'true'],
      ]);
      expect(await line('q.gql', '  smallPic: profilePic(size: -64.5e1, on: null)')).toEqual([
        ['propertyName', 'smallPic'],
        ['propertyName', 'profilePic'],
        ['propertyName', 'size'],
        ['number', '-64.5e1'],
        ['propertyName', 'on'],
        ['null', 'null'],
      ]);
      expect(await line('q.gql', '# a comment')).toEqual([['comment', '# a comment']]);
    });

    it('reads a fragment, and an inline fragment with "on"', async () => {
      expect(await line('q.gql', 'fragment UserFields on User { id name }')).toEqual([
        ['keyword', 'fragment'],
        ['className.definition', 'UserFields'],
        ['keyword', 'on'],
        ['typeName', 'User'],
        ['propertyName', 'id'],
        ['propertyName', 'name'],
      ]);
      expect(await line('q.gql', '    ... on Admin { level, type }')).toEqual([
        ['keyword', 'on'],
        ['typeName', 'Admin'],
        ['propertyName', 'level'],
        ['propertyName', 'type'],
      ]);
    });

    it('reads a schema: types, fields and directives', async () => {
      expect(
        await line('schema.graphql', 'type User implements Node & Entity @key(fields: "id") {'),
      ).toEqual([
        ['keyword', 'type'],
        ['className.definition', 'User'],
        ['keyword', 'implements'],
        ['typeName', 'Node'],
        ['typeName', 'Entity'],
        ['meta', '@key'],
        ['propertyName', 'fields'],
        ['string', '"id"'],
      ]);
      expect(await line('schema.graphql', 'union Result = User | Error')).toEqual([
        ['keyword', 'union'],
        ['className.definition', 'Result'],
        ['typeName', 'User'],
        ['typeName', 'Error'],
      ]);
      expect(
        await line('schema.graphql', 'directive @auth(requires: Role) on FIELD_DEFINITION'),
      ).toEqual([
        ['keyword', 'directive'],
        ['meta', '@auth'],
        ['propertyName', 'requires'],
        ['typeName', 'Role'],
        ['keyword', 'on'],
        ['typeName', 'FIELD_DEFINITION'],
      ]);
      // A field can have the name of a keyword.
      expect(
        await tokens('schema.graphql', 'type Q {\n  type: String\n  input\n}\nenum E { A, B }'),
      ).toEqual([
        [
          ['keyword', 'type'],
          ['className.definition', 'Q'],
        ],
        [
          ['propertyName', 'type'],
          ['typeName', 'String'],
        ],
        [['propertyName', 'input']],
        [],
        [
          ['keyword', 'enum'],
          ['className.definition', 'E'],
          ['typeName', 'A'],
          ['typeName', 'B'],
        ],
      ]);
    });

    it('reads a block string of many lines, and a string with an escape', async () => {
      const text = ['"""', 'A user. Escaped \\""" inside.', '"""', 'type A { a: String }'].join(
        '\n',
      );
      expect(await tokens('schema.graphql', text)).toEqual([
        [['string', '"""']],
        [['string', 'A user. Escaped \\""" inside.']],
        [['string', '"""']],
        [
          ['keyword', 'type'],
          ['className.definition', 'A'],
          ['propertyName', 'a'],
          ['typeName', 'String'],
        ],
      ]);
      expect(await line('q.gql', String.raw`{ a(s: "x\"y") }`)).toEqual([
        ['propertyName', 'a'],
        ['propertyName', 's'],
        ['string', String.raw`"x\"y"`],
      ]);
      expect(await line('q.gql', '{ a(s: """one line""") }')).toEqual([
        ['propertyName', 'a'],
        ['propertyName', 's'],
        ['string', '"""one line"""'],
      ]);
    });

    it('has the marks of its comments for the editor', async () => {
      const state = EditorState.create({ extensions: [(await languageOf('a.gql')) as Extension] });
      expect(state.languageDataAt<{ line: string }>('commentTokens', 0)[0]?.line).toBe('#');
    });
  });

  describe('ignore files', () => {
    it('reads comments, patterns, a path taken back and escapes', async () => {
      const text = [
        '# dependencies',
        'node_modules/',
        '*.log',
        '!keep.log',
        '/dist/**/cache',
        'src/[a-c]?.ts',
        String.raw`\#literal`,
        '  # not a comment',
        'broken[class',
      ].join('\n');
      expect(await tokens('.gitignore', text)).toEqual([
        [['comment', '# dependencies']],
        [],
        [['regexp', '*']],
        [['keyword', '!']],
        [['regexp', '**']],
        [['regexp', '[a-c]?']],
        [],
        [],
        [],
      ]);
      expect(await tokens('.dockerignore', '!/keep\n**/.git')).toEqual([
        [['keyword', '!']],
        [['regexp', '**']],
      ]);
    });
  });

  describe('on any text', () => {
    // Pieces of the syntax of the four languages, to join at random.
    const PIECES = [
      '"',
      "'",
      '"""',
      "'''",
      '\\',
      '\\\\',
      '#',
      '#{',
      '${',
      '%{',
      '$${',
      '{',
      '}',
      '(',
      ')',
      '[',
      ']',
      '<<-EOT',
      '<<EOT',
      'EOT',
      '/*',
      '*/',
      '//',
      '///',
      '~r/',
      '~w(',
      '~S"""',
      '~',
      ':',
      '::',
      ':"',
      '@',
      '$',
      '%',
      '?',
      '!',
      '=',
      '=>',
      '->',
      '|>',
      '...',
      '.',
      ',',
      ' ',
      '  ',
      '\t',
      '\n',
      '\n',
      '\n',
      'a',
      'Z',
      '_',
      '0',
      '9',
      '1.5e',
      '0x',
      'def ',
      'fn ',
      'do',
      'end',
      'resource ',
      'query ',
      'type ',
      'on ',
      'true',
      'nil',
      'é',
      '😀',
      '\u0000',
    ];
    const PATHS = ['main.tf', 'lib/a.ex', 'main.zig', 'q.graphql', '.gitignore'];

    // A small generator, so that a failure comes back with the same text.
    function generator(seed: number): () => number {
      let a = seed;
      return () => {
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }

    function randomText(next: () => number, pieces: number): string {
      let out = '';
      for (let i = 0; i < pieces; i++) out += PIECES[Math.floor(next() * PIECES.length)];
      return out;
    }

    it('never throws, never stops, and reads all of the text', async () => {
      for (const path of PATHS) {
        const lang = await languageAt(path);
        const next = generator(path.length * 7919);
        // Short texts, and long texts that the parser reads in many chunks.
        for (let i = 0; i < 400; i++) {
          const text = randomText(
            next,
            i < 300 ? 1 + Math.floor(next() * 40) : 400 + Math.floor(next() * 600),
          );
          expect(lang.parser.parse(text).length, `${path}: ${JSON.stringify(text)}`).toBe(
            text.length,
          );
        }
      }
    });

    it('reads a text again after a change as it reads it from the start', async () => {
      const spans = (tree: Tree | null): string[] => {
        const out: string[] = [];
        tree?.iterate({
          enter(node) {
            if (!node.type.isTop) out.push(`${node.name}:${node.from}-${node.to}`);
          },
        });
        return out;
      };
      for (const path of PATHS) {
        const lang = await languageAt(path);
        const next = generator(path.length * 104729);
        let state = EditorState.create({ doc: randomText(next, 300), extensions: [lang] });
        for (let i = 0; i < 40; i++) {
          const from = Math.floor(next() * (state.doc.length + 1));
          const to = Math.min(state.doc.length, from + Math.floor(next() * 12));
          const insert = randomText(next, Math.floor(next() * 4));
          state = state.update({ changes: { from, to, insert } }).state;
          const again = ensureSyntaxTree(state, state.doc.length, 10_000);
          const fresh = lang.parser.parse(state.doc.toString());
          expect(spans(again), `${path} change ${i}`).toEqual(spans(fresh));
        }
      }
    });

    it('reads a very long line and a very deep nesting', async () => {
      const shapes = [
        'a'.repeat(60_000),
        '"'.repeat(30_000),
        "'".repeat(30_000),
        '${'.repeat(20_000),
        '#{"'.repeat(10_000),
        '{'.repeat(30_000),
        '}'.repeat(30_000),
        '/*'.repeat(15_000),
        '""" ~r/ ~S( '.repeat(3_000),
        'a b '.repeat(15_000),
        `${'\n'.repeat(5_000)}x`,
        `${'"${\n'.repeat(3_000)}x`,
        `${'#{"\n'.repeat(3_000)}x`,
        // Marks that have no end: no parser may look for the end again and again.
        '[a-'.repeat(200_000),
        '<<-a '.repeat(100_000),
        `${'a '.repeat(250_000)}"`,
        '~r/ ~S( ~w[ '.repeat(50_000),
      ];
      const start = performance.now();
      for (const path of PATHS) {
        const lang = await languageAt(path);
        for (const text of shapes)
          expect(lang.parser.parse(text).length, `${path}: ${text.slice(0, 12)}`).toBe(text.length);
      }
      // About 100 ms on a computer of today; a parser that reads the line again at each mark takes seconds.
      expect(performance.now() - start).toBeLessThan(2000);
    });
  });
});
